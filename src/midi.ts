import { readFile, mkdir, realpath, open, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname, basename, isAbsolute, extname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { parseMidi, writeMidi, type MidiData, type MidiEvent } from "midi-file";
import type { Args } from "./catalog.ts";
import type { Outcome } from "./engine.ts";

type Note = { pitch: number | string; start: number; duration: number; velocity?: number; channel?: number };
type Control = { beat: number; controller: number; value: number; channel?: number };
type PitchBend = { beat: number; value: number; channel?: number };
type Curve = {
  controller?: number;
  target?: number;
  start: number;
  end: number;
  from: number;
  to: number;
  steps?: number;
  channel?: number;
  shape?: "linear" | "smooth" | "hold";
};
type Part = {
  name: string;
  channel?: number;
  program?: number;
  notes?: Note[];
  cc?: Control[];
  bends?: PitchBend[];
  curves?: Curve[];
};
type Meter = { beat: number; numerator: number; denominator: number };
type Tempo = { beat: number; bpm: number };
type Marker = { beat: number; name: string };
type Song = {
  tracks: Part[];
  ppq?: number;
  bpm?: number;
  tempos?: Tempo[];
  meters?: Meter[];
  markers?: Marker[];
  length?: number;
  key?: number;
  minor?: boolean;
};
type Point = { time: number; e: MidiEvent; priority: number };
type Pair = { on: Point; off: Point; pitch: number; channel: number; velocity: number };
type MIDIArgs = Song & {
  action: string;
  path?: string;
  output?: string;
  trackIndex?: number;
  transpose?: number;
  velocityScale?: number;
  durationScale?: number;
  offsetBeats?: number;
  grid?: number;
  swing?: number;
  strength?: number;
  limit?: number;
  offset?: number;
};
const MAX_TICK = 0x0fff_ffff;
function requireValid(condition: unknown, msg: string): asserts condition {
  if (!condition) throw new Error(msg);
}
export function pitchNumber(pitch: number | string): number {
  let n: number;
  if (typeof pitch === "number") n = pitch;
  else {
    const m = /^([a-gA-G])([#b♯♭]?)(-?\d{1,2})$/.exec(pitch);
    requireValid(m, "Use MIDI 0–127 or scientific pitches such as C4, Eb3, F#5.");
    const pc: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
    n = (Number(m[3]) + 1) * 12 + pc[m[1].toUpperCase()] + (m[2] ? ("#♯".includes(m[2]) ? 1 : -1) : 0);
  }
  requireValid(Number.isInteger(n) && n >= 0 && n <= 127, "Pitch must stay in MIDI range 0–127.");
  return n;
}
const encoded = (s: string) => Buffer.from(s, "utf8").toString("latin1");
function decoded(s: string) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(s, "latin1"));
  } catch {
    return s;
  }
}
function tick(x: number, ppq: number) {
  const t = Math.round(x * ppq);
  requireValid(Number.isSafeInteger(t) && t >= 0 && t <= MAX_TICK, "Time is negative or too long.");
  return t;
}
function priority(e: MidiEvent) {
  if (e.type === "endOfTrack") return 99;
  if (e.type === "noteOff") return 2;
  if (e.type === "noteOn") return 3;
  return 1;
}
function events(points: Point[], end = 0): MidiEvent[] {
  points = points.filter((p) => p.e.type !== "endOfTrack");
  points.sort((a, b) => a.time - b.time || a.priority - b.priority);
  let position = 0;
  const out = points.map(({ time, e }) => {
    requireValid(
      Number.isInteger(time) && time >= position && time - position <= MAX_TICK,
      "Invalid timeline.",
    );
    const deltaTime = time - position;
    position = time;
    const copy = { ...e, deltaTime };
    if ("running" in copy) delete copy.running;
    return copy;
  });
  out.push({ type: "endOfTrack", deltaTime: Math.max(end - position, 0) });
  return out;
}
function absolute(track: MidiEvent[]): Point[] {
  let at = 0;
  return track.map((e) => ({ time: (at += e.deltaTime), e: { ...e }, priority: priority(e) }));
}
function pairNotes(points: Point[], strict = false) {
  const open = new Map<number, Point[]>();
  const notes: Pair[] = [];
  let unmatched = 0,
    overlaps = 0;
  const zeroLength: Args[] = [];
  for (const p of points) {
    const e = p.e;
    if (e.type !== "noteOn" && e.type !== "noteOff") continue;
    const k = e.channel * 128 + e.noteNumber,
      queue = open.get(k) ?? [];
    if (e.type === "noteOn" && e.velocity > 0) {
      if (queue.length) overlaps++;
      queue.push(p);
      open.set(k, queue);
    } else {
      const on = queue.shift();
      if (!on || on.e.type !== "noteOn" || p.time < on.time) {
        unmatched++;
        continue;
      }
      if (p.time === on.time) {
        zeroLength.push({ pitch: e.noteNumber, channel: e.channel + 1, tick: p.time, velocity: on.e.velocity });
        continue;
      }
      notes.push({ on, off: p, pitch: e.noteNumber, channel: e.channel + 1, velocity: on.e.velocity });
    }
  }
  for (const active of open.values()) unmatched += active.length;
  if (strict)
    requireValid(
      !unmatched && !overlaps && !zeroLength.length,
      "Unpaired, zero-length or overlapping notes of the same pitch/channel. Adjust note durations or split the parts.",
    );
  notes.sort((a, b) => a.on.time - b.on.time || a.pitch - b.pitch);
  return { notes, unmatched, overlaps, zeroLength };
}
export function compose(song: Song): MidiData {
  const ppq = song.ppq ?? 960;
  requireValid(song.tracks?.length > 0, "Supply one or more tracks.");
  const master: Point[] = [];
  let length = tick(song.length ?? 0, ppq),
    count = 0;
  const push = (list: Point[], time: number, e: MidiEvent) => {
    requireValid(++count <= 150000, "Limit a MIDI export to 150,000 events.");
    list.push({ time, e, priority: priority(e) });
    length = Math.max(length, time);
  };
  const tempos = new Map<number, number>([[0, song.bpm ?? 120]]);
  for (const e of song.tempos ?? []) tempos.set(tick(e.beat, ppq), e.bpm);
  for (const [t, bpm] of tempos)
    push(master, t, { type: "setTempo", deltaTime: 0, microsecondsPerBeat: Math.round(60_000_000 / bpm) });
  const meters = new Map<number, Meter>([[0, { beat: 0, numerator: 4, denominator: 4 }]]);
  for (const m of song.meters ?? []) meters.set(tick(m.beat, ppq), m);
  for (const [t, m] of meters)
    push(master, t, {
      type: "timeSignature",
      deltaTime: 0,
      numerator: m.numerator,
      denominator: m.denominator,
      metronome: 24,
      thirtyseconds: 8,
    });
  for (const m of song.markers ?? [])
    push(master, tick(m.beat, ppq), { type: "marker", text: encoded(m.name), deltaTime: 0 });
  if (song.key !== undefined)
    push(master, 0, { type: "keySignature", key: song.key, scale: song.minor ? 1 : 0, deltaTime: 0 });
  const parts = song.tracks.map((part, i) => {
    const list: Point[] = [];
    const ch = (part.channel ?? (i % 16) + 1) - 1;
    requireValid(!!part.name.trim(), "Every MIDI part needs a name.");
    push(list, 0, { type: "trackName", text: encoded(part.name), deltaTime: 0 });
    if (part.program != null)
      push(list, 0, { type: "programChange", programNumber: part.program, channel: ch, deltaTime: 0 });
    for (const n of part.notes ?? []) {
      const pitch = pitchNumber(n.pitch),
        channel = n.channel === undefined ? ch : n.channel - 1;
      const start = tick(n.start, ppq),
        end = tick(n.start + n.duration, ppq);
      requireValid(end > start, "Note shorter than a tick. Increase duration or PPQ.");
      push(list, start, {
        type: "noteOn",
        noteNumber: pitch,
        velocity: n.velocity ?? 80,
        channel,
        deltaTime: 0,
      });
      push(list, end, { type: "noteOff", noteNumber: pitch, velocity: 0, channel, deltaTime: 0 });
    }
    for (const e of part.cc ?? [])
      push(list, tick(e.beat, ppq), {
        type: "controller",
        channel: e.channel === undefined ? ch : e.channel - 1,
        controllerType: e.controller,
        value: e.value,
        deltaTime: 0,
      });
    for (const curve of part.curves ?? []) {
      requireValid(
        (curve.target === undefined) !== (curve.controller === undefined),
        "Each curve needs exactly one controller or Pilot target.",
      );
      const mapped = curve.target !== undefined;
      const channel = mapped ? 15 : curve.channel !== undefined ? curve.channel - 1 : ch;
      const controller = mapped ? 101 + curve.target! : curve.controller!;
      const max = mapped ? 1 : 127;
      requireValid(
        !mapped || curve.channel === undefined || curve.channel === 16,
        "Pilot targets use MIDI channel 16.",
      );
      requireValid(
        curve.end > curve.start && curve.from >= 0 && curve.from <= max && curve.to >= 0 && curve.to <= max,
        "Check curve timing and CC/target range.",
      );
      const ticks = tick(curve.end, ppq) - tick(curve.start, ppq);
      requireValid(ticks > 0, "Curve must span at least one MIDI tick.");
      const steps = Math.min(curve.steps ?? 32, ticks);
      let last = -1;
      for (let i = 0; i <= steps; i++) {
        const f = i / steps;
        const fraction =
          curve.shape === "hold" ? (i === steps ? 1 : 0) : curve.shape === "smooth" ? f * f * (3 - 2 * f) : f;
        const value = Math.round(((curve.from + (curve.to - curve.from) * fraction) * 127) / max);
        if (value === last && i !== steps) continue;
        last = value;
        push(list, tick(curve.start + (curve.end - curve.start) * f, ppq), {
          type: "controller",
          controllerType: controller,
          value,
          channel,
          deltaTime: 0,
        });
      }
    }
    for (const e of part.bends ?? [])
      push(list, tick(e.beat, ppq), {
        type: "pitchBend",
        channel: e.channel === undefined ? ch : e.channel - 1,
        value: e.value,
        deltaTime: 0,
      });
    requireValid(
      (part.notes?.length ?? 0) +
        (part.cc?.length ?? 0) +
        (part.bends?.length ?? 0) +
        (part.curves?.length ?? 0) >
        0,
      "Each MIDI part needs notes, CC or pitch bends.",
    );
    const result = events(list, Math.max(tick(song.length ?? 0, ppq), ...list.slice(-1).map((x) => x.time)));
    pairNotes(absolute(result), true);
    return result;
  });
  return {
    header: { format: 1, numTracks: parts.length + 1, ticksPerBeat: ppq },
    tracks: [events(master, length), ...parts],
  };
}

// Reject truncated chunks, malformed variable quantities and excessive event counts
// before decoding. No MIDI messages from a file are routed to hardware.
export function parseStrict(bytes: Buffer): MidiData {
  requireValid(
    bytes.length >= 14 &&
      bytes.length <= 16 * 1024 * 1024 &&
      bytes.toString("ascii", 0, 4) === "MThd" &&
      bytes.readUInt32BE(4) === 6,
    "Expected a standard MIDI file (up to 16 MiB).",
  );
  const format = bytes.readUInt16BE(8),
    tracks = bytes.readUInt16BE(10),
    division = bytes.readUInt16BE(12);
  requireValid(
    (format === 0 || format === 1) &&
      tracks > 0 &&
      tracks <= 512 &&
      (format !== 0 || tracks === 1) &&
      division > 0 &&
      division < 32768,
    "Use SMF 0/1 with a metrical timebase.",
  );
  let p = 14,
    events = 0;
  for (let i = 0; i < tracks; i++) {
    requireValid(
      p + 8 <= bytes.length && bytes.toString("ascii", p, p + 4) === "MTrk",
      "Missing MIDI track header.",
    );
    const end = p + 8 + bytes.readUInt32BE(p + 4);
    p += 8;
    requireValid(end <= bytes.length && p < end, "Truncated SMF track.");
    let running = 0,
      ended = false;
    function vlq() {
      let value = 0;
      for (let index = 0; index < 4 && p < end; index++) {
        const b = bytes[p++];
        value = value * 128 + (b & 127);
        if (b < 128) return value;
      }
      throw new Error("Invalid MIDI variable length.");
    }
    while (p < end) {
      requireValid(!ended && ++events <= 300000, "MIDI data after track end or excessive event count.");
      vlq();
      requireValid(p < end, "Incomplete event.");
      const status = bytes[p] >= 128 ? bytes[p++] : running;
      if (status === 255 || status === 240 || status === 247) {
        running = 0;
        const type = status === 255 ? bytes[p++] : -1;
        const size = vlq();
        requireValid(
          size >= 0 && p + size <= end && (!(type >= 1 && type <= 9) || size < 65536),
          "Invalid event length.",
        );
        if (type === 47) {
          requireValid(size === 0, "Invalid end of track.");
          ended = true;
        }
        p += size;
      } else {
        requireValid(status >= 128 && status < 240, "Invalid running status.");
        running = status;
        const n = status >= 192 && status < 224 ? 1 : 2;
        for (let j = 0; j < n; j++) requireValid(p < end && bytes[p++] < 128, "Malformed MIDI data byte.");
      }
    }
    requireValid(ended, "MIDI track lacks end-of-track.");
  }
  requireValid(p === bytes.length, "Unexpected data after MIDI tracks.");
  return parseMidi(bytes);
}

export function transform(data: MidiData, opts: Partial<MIDIArgs>): MidiData {
  const ppq = data.header.ticksPerBeat!;
  const grid = opts.grid === undefined ? 0 : Math.round(opts.grid * ppq);
  if (opts.grid !== undefined) requireValid(grid >= 1, "Grid must be at least one tick.");
  if (opts.trackIndex !== undefined)
    requireValid(opts.trackIndex >= 1 && opts.trackIndex <= data.tracks.length, "Track index not found.");
  let touched = 0;
  const tracks = data.tracks.map((track, i) => {
    if (opts.trackIndex !== undefined && opts.trackIndex !== i + 1) return track;
    const points = absolute(track);
    const { notes } = pairNotes(points, true);
    for (const pair of notes) {
      const { on, off } = pair;
      const oldLength = off.time - on.time;
      let x = on.time;
      if (grid) {
        const step = Math.round(x / grid);
        const quantized = step * grid + (step % 2 === 1 ? Math.round(grid * (opts.swing ?? 0)) : 0);
        x = Math.round(x + (quantized - x) * (opts.strength ?? 1));
      }
      const pitch = pitchNumber(pair.pitch + (opts.transpose ?? 0));
      const v = Math.max(1, Math.min(127, Math.round(pair.velocity * (opts.velocityScale ?? 1))));
      on.time = x + Math.round((opts.offsetBeats ?? 0) * ppq);
      off.time = on.time + Math.max(1, Math.round(oldLength * (opts.durationScale ?? 1)));
      if (on.e.type === "noteOn" && off.e.type === "noteOff") {
        on.e.noteNumber = off.e.noteNumber = pitch;
        on.e.velocity = v;
        touched++;
      }
    }
    if (notes.length === 0) return track;
    const out = events(points, points.at(-1)?.time ?? 0);
    pairNotes(absolute(out), true);
    return out;
  });
  requireValid(
    touched > 0,
    "No notes on the selected track. In format 1 the first track may contain only the conductor map.",
  );
  return { header: data.header, tracks };
}
export function summarize(data: MidiData, opts: Partial<MIDIArgs> = {}): Args {
  const ppq = data.header.ticksPerBeat!;
  const notes: Args[] = [],
    metadata: Args[] = [],
    channelEvents: Args[] = [];
  const beat = (t: number) => Math.round((t / ppq) * 1e8) / 1e8;
  const tracks = data.tracks.map((track, i) => {
    const points = absolute(track);
    const pairs = pairNotes(points);
    let name = "";
    for (const p of points) {
      const e = p.e;
      const common = { trackIndex: i + 1, beat: beat(p.time) };
      if (e.type === "trackName") name = decoded(e.text);
      if (e.type === "marker" || e.type === "cuePoint" || e.type === "lyrics" || e.type === "text") {
        metadata.push({ ...common, type: e.type, text: decoded(e.text).slice(0, 400) });
      } else if (e.type === "setTempo" || e.type === "timeSignature" || e.type === "keySignature") {
        const { deltaTime, meta, ...rest } = e;
        metadata.push({
          ...common,
          ...rest,
          ...(e.type === "setTempo"
            ? { bpm: Math.round((60_000_000 / e.microsecondsPerBeat) * 1e5) / 1e5 }
            : {}),
        });
      } else if (
        (e.type === "controller" ||
          e.type === "pitchBend" ||
          e.type === "programChange" ||
          e.type === "noteAftertouch" ||
          e.type === "channelAftertouch") &&
        (!opts.trackIndex || opts.trackIndex === i + 1)
      ) {
        const { deltaTime, running, ...rest } = e;
        channelEvents.push({ ...common, ...rest, channel: e.channel + 1 });
      }
    }
    if (!opts.trackIndex || opts.trackIndex === i + 1)
      for (const n of pairs.notes)
        notes.push({
          trackIndex: i + 1,
          pitch: n.pitch,
          start: beat(n.on.time),
          duration: beat(n.off.time - n.on.time),
          startTick: n.on.time,
          durationTicks: n.off.time - n.on.time,
          velocity: n.velocity,
          channel: n.channel,
        });
    return {
      trackIndex: i + 1,
      name: name.slice(0, 300),
      notes: pairs.notes.length,
      unpaired: pairs.unmatched,
      overlaps: pairs.overlaps,
      zeroLength: pairs.zeroLength.length,
      zeroLengthExamples: pairs.zeroLength.slice(0, 8),
      events: points.length,
      length: beat(points.at(-1)?.time ?? 0),
    };
  });
  const i = opts.offset ?? 0,
    j = i + (opts.limit ?? 80);
  return {
    format: data.header.format,
    ppq,
    units: "Zero-based quarter-note beats, MIDI C4=60, channels 1–16, SMF tracks 1-based including conductor.",
    tracks,
    totalNotes: tracks.reduce((a, v) => a + v.notes, 0),
    matchedNotes: notes.length,
    notes: notes.slice(i, j),
    metadataCount: metadata.length,
    metadata: metadata.slice(i, j),
    channelEventCount: channelEvents.length,
    channelEvents: channelEvents.slice(i, j),
    offset: i,
  };
}
export async function readSource(input?: string) {
  requireValid(
    input && isAbsolute(input) && [".mid", ".midi"].includes(extname(input).toLowerCase()),
    "Supply an absolute local .mid/.midi path.",
  );
  const path = await realpath(input),
    info = await stat(path);
  requireValid(
    info.isFile() && info.size <= 16 * 1024 * 1024 && [".mid", ".midi"].includes(extname(path).toLowerCase()),
    "Expected a regular MIDI file of at most 16 MiB.",
  );
  return parseStrict(await readFile(path));
}
async function exportData(data: MidiData, output?: string) {
  const bytes = Buffer.from(writeMidi(data, { running: false }));
  const check = parseStrict(bytes);
  const expected = summarize(data, { limit: 0 }),
    actual = summarize(check, { limit: 0 });
  requireValid(
    expected.totalNotes === actual.totalNotes && data.tracks.length === check.tracks.length,
    "MIDI round trip differed.",
  );
  let dst = output;
  if (!dst) {
    const dir = join(homedir(), "Music", "Logic Pilot", "MIDI");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    dst = join(dir, "Pilot-" + randomUUID() + ".mid");
  }
  requireValid(
    isAbsolute(dst) && /\.midi?$/i.test(dst) && !/[\0\r\n]/.test(dst),
    "Use an absolute .mid or .midi output path.",
  );
  const parent = await realpath(dirname(dst));
  requireValid(!/\.logicx(?:\/|$)/i.test(parent), "Write MIDI outside the .logicx package.");
  const path = join(parent, basename(dst));
  const f = await open(path, "wx", 0o600);
  try {
    await f.writeFile(bytes);
    await f.sync();
  } catch (err) {
    await unlink(path).catch(() => {});
    throw err;
  } finally {
    await f.close();
  }
  const saved = await readFile(path);
  requireValid(saved.equals(bytes), "Saved file differs from the verified bytes.");
  return {
    path,
    bytes: saved.length,
    sha256: createHash("sha256").update(saved).digest("hex"),
    ...summarize(check, { limit: 8 }),
  };
}
export async function midi(input: Args): Promise<Outcome> {
  const a = input as MIDIArgs;
  try {
    if (a.action === "read")
      return { status: "observed", path: a.path, ...summarize(await readSource(a.path), a) };
    const data = a.action === "compose" ? compose(a) : transform(await readSource(a.path), a);
    return {
      status: "verified",
      evidence:
        "New Standard MIDI file written exclusively, re-read and parsed. This does not import it into Logic.",
      ...(await exportData(data, a.output)),
    };
  } catch (e) {
    return { status: "refused", code: "midi_file", message: String(e).slice(0, 400) };
  }
}

// Turn a window of one explicit SMF track into notes for the isolated AU.
// Tempo events from every track contribute to a single piecewise-linear clock.
// No original SysEx, CC, preset/program or other messages are forwarded.
export function vitalPhrase(data: MidiData, args: Args) {
  const ppq = data.header.ticksPerBeat!,
    trackIndex = Number(args.trackIndex);
  requireValid(
    Number.isInteger(trackIndex) && trackIndex >= 1 && trackIndex <= data.tracks.length,
    "Choose the 1-based instrument track from logic_midi read. The conductor, when present, counts.",
  );
  const explicit = args.toBeat !== undefined;
  const start = tick(Number(args.fromBeat ?? 0), ppq);
  const end = explicit ? tick(Number(args.toBeat), ppq) : Infinity;
  requireValid(start < end, "The end beat must be later than the start beat.");
  const tempos = new Map<number, number>();
  for (const track of data.tracks) {
    let at = 0;
    for (const event of track) {
      at += event.deltaTime;
      if (event.type !== "setTempo") continue;
      const us = event.microsecondsPerBeat;
      requireValid(us > 0 && Number.isSafeInteger(us), "Invalid SMF tempo.");
      requireValid(!tempos.has(at) || tempos.get(at) === us, "Conflicting MIDI tempo values at the same tick.");
      tempos.set(at, us);
    }
  }
  if (!tempos.has(0)) tempos.set(0, 500000);
  const sections = [...tempos].sort((x, y) => x[0] - y[0]);
  const times = [0];
  for (let i = 1; i < sections.length; i++)
    times.push(times[i - 1] + ((sections[i][0] - sections[i - 1][0]) * sections[i - 1][1]) / ppq);
  const position = (at: number) => {
    let lo = 0,
      hi = sections.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (sections[mid][0] <= at) lo = mid;
      else hi = mid;
    }
    return times[lo] + ((at - sections[lo][0]) * sections[lo][1]) / ppq;
  };
  const origin = position(start);
  const ms = (at: number) => Math.round((position(at) - origin) / 1000);
  const points = absolute(data.tracks[trackIndex - 1]);
  const channel = args.midiChannel === undefined ? undefined : Number(args.midiChannel);
  const filtered = points.filter((p) => !channel || !("channel" in p.e) || p.e.channel + 1 === channel);
  const notes: { pitch: number; velocity: number; startMs: number; durationMs: number }[] = [];
  let trimmed = 0,
    last = 0;
  for (const pair of pairNotes(filtered, true).notes) {
    if (pair.on.time >= end || pair.off.time <= start) continue;
    const from = Math.max(start, pair.on.time),
      to = Math.min(end, pair.off.time);
    if (from !== pair.on.time || to !== pair.off.time) trimmed++;
    const attack = ms(from),
      release = ms(to);
    requireValid(
      release > attack,
      "This segment contains a note shorter than the offline millisecond resolution.",
    );
    requireValid(
      release <= 11999 && notes.length < 128,
      "Select a shorter beat window (128 notes, up to 12 seconds with release).",
    );
    notes.push({ pitch: pair.pitch, startMs: attack, durationMs: release - attack, velocity: pair.velocity });
    last = Math.max(last, release);
  }
  requireValid(
    notes.length > 0,
    "No notes in this track and beat window. Check the conductor track and MIDI channel.",
  );
  const tailMs = Number(args.tailMs ?? Math.min(12000 - last, (args.style ?? "pad") === "pad" ? 3400 : 1600));
  requireValid(tailMs >= 1 && last + tailMs <= 12000, "Release tail and notes exceed 12 seconds.");
  const ignored = filtered.filter(
    (p) =>
      ("channel" in p.e && p.e.type !== "noteOn" && p.e.type !== "noteOff") ||
      p.e.type === "sysEx" ||
      p.e.type === "endSysEx",
  ).length;
  return {
    notes,
    tailMs,
    sourceMidi: {
      trackIndex,
      ppq,
      fromBeat: start / ppq,
      ...(explicit ? { toBeat: end / ppq } : {}),
      ...(channel ? { midiChannel: channel } : {}),
      notes: notes.length,
      tempoSegments: sections.length,
      trimmed,
      ignoredMessages: ignored,
      scope:
        "One track. Only pitches, velocities and note timing. Time starts at the selected beat. Boundary notes are trimmed. The exported performance uses a fixed tempo with the same millisecond timing.",
    },
  };
}
