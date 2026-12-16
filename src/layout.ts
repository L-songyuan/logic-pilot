import { writeMidi } from "midi-file";
import type { Args } from "./catalog.ts";
import { compose, parseStrict, summarize } from "./midi.ts";
import type { Project } from "./sync.ts";
import { insist, nameOf } from "./local.ts";

export type Clip = { id: string; track: number; at: number; source: number; frames: number };
export type Point = { frame: number; value: number };
export type Lane = { track: number; parameter: "volume" | "pan" | "macro"; slot?: number; points: Point[] };
export type Layout = { bpm: number; clips: Clip[]; lanes: Lane[]; sourceMidi?: string; previous?: string };
const ident = (id: string) => /^[A-Za-z][\w-]{0,23}$/.test(id);
function validTrack(n: number, p: Project) {
  return Number.isInteger(n) && n >= 1 && n <= p.tracks.length;
}
const end = (clip: Clip) => clip.at + clip.frames;
export function baseLayout(p: Project, bpm: number): Layout {
  return {
    bpm,
    clips: p.tracks.map((t, i) => ({ track: i + 1, id: "c" + (i + 1), source: 0, at: 0, frames: t.frames })),
    lanes: [],
  };
}
function bpmOK(tempo: number) {
  return Number.isFinite(tempo) && tempo >= 20 && tempo <= 320;
}
export function frameAt(beat: unknown, rate: number, bpm: number) {
  insist(
    typeof beat === "number" && Number.isFinite(beat) && beat >= 0 && beat <= 1_000_000 && bpmOK(bpm),
    "Choose a nonnegative beat and fixed 20–320 BPM.",
  );
  return Math.round((beat * 60 * rate) / bpm);
}
export function valueAt(points: Point[], at: number) {
  insist(points.length > 0, "Empty automation lane.");
  if (at <= points[0].frame) return points[0].value;
  let i = 1;
  while (i < points.length && points[i].frame < at) i++;
  if (i === points.length) return points.at(-1)!.value;
  const a = points[i - 1],
    b = points[i];
  return a.value + ((b.value - a.value) * (at - a.frame)) / (b.frame - a.frame);
}
export function validateLayout(p: Project, l: Layout) {
  insist(
    bpmOK(l.bpm) &&
      Array.isArray(l.clips) &&
      l.clips.length > 0 &&
      l.clips.length <= 240 &&
      Array.isArray(l.lanes) &&
      l.lanes.length <= 160,
    "Use a fixed tempo with 1–240 clips and at most 160 automation lanes.",
  );
  const ids = new Set<string>(),
    keys = new Set<string>();
  if (l.sourceMidi !== undefined) insist(/^[a-f0-9]{64}$/.test(l.sourceMidi), "Invalid MIDI fingerprint.");
  const last = new Map<number, number>();
  for (const c of [...l.clips].sort((a, b) => a.at - b.at)) {
    insist(
      typeof c.id === "string" && ident(c.id) && !ids.has(c.id) && validTrack(c.track, p),
      "Invalid clip name or target track.",
    );
    ids.add(c.id);
    insist(
      [c.at, c.source, c.frames].every((n) => Number.isSafeInteger(n) && n >= 0) &&
        c.frames > 0 &&
        end(c) <= p.rate * 86400 &&
        c.source + c.frames <= p.tracks[c.track - 1].frames,
      "Clip outside the recorded audio or 24 h timeline.",
    );
    insist(c.at >= (last.get(c.track) ?? 0), "Clips overlap on the same lane. Move or trim a clip.");
    last.set(c.track, end(c));
  }
  insist(last.size === p.tracks.length, "Retain at least one clip on each source lane.");
  for (const lane of l.lanes) {
    insist(["volume", "pan", "macro"].includes(lane.parameter) && validTrack(lane.track, p), "Unknown lane.");
    const macro = lane.parameter === "macro";
    insist(
      macro ? Number.isInteger(lane.slot) && lane.slot! >= 1 && lane.slot! <= 8 : lane.slot === undefined,
      "Only macro lanes take a slot from 1 to 8.",
    );
    const k = [lane.track, lane.parameter, lane.slot].join("/");
    insist(
      !keys.has(k) && Array.isArray(lane.points) && lane.points.length >= 1 && lane.points.length <= 256,
      "Automation lanes need unique keys and 1–256 points.",
    );
    keys.add(k);
    let prior = -1;
    const [lo, hi] = macro ? [0, 1] : lane.parameter === "pan" ? [-1, 1] : [-96, 6];
    for (const pt of lane.points) {
      insist(
        Number.isSafeInteger(pt.frame) &&
          pt.frame >= 0 &&
          pt.frame <= last.get(lane.track)! &&
          pt.frame > prior &&
          Number.isFinite(pt.value) &&
          pt.value >= lo &&
          pt.value <= hi,
        "Automation must be ordered, in range and inside its lane.",
      );
      prior = pt.frame;
    }
  }
}
export function editLayout(p: Project, a: Args): Layout {
  const bpm = Number(a.bpm ?? p.layout?.bpm ?? 120);
  insist(!p.layout || p.layout.bpm === bpm, "Do not reinterpret an existing arrangement at a different tempo.");
  const l = p.layout ? structuredClone(p.layout) : baseLayout(p, bpm);
  const frames = (b: unknown) => frameAt(b, p.rate, bpm);
  const ops = (a.edits ?? []) as Args[],
    curves = (a.curves ?? []) as Args[];
  insist(ops.length > 0 || curves.length > 0, "Supply at least one edit or automation lane.");
  for (const e of ops) {
    let clip = l.clips.find((x) => x.id === e.clip);
    if (["split", "insert", "duplicate"].includes(String(e.op))) {
      insist(
        typeof e.newId === "string" && ident(e.newId) && !l.clips.some((c) => c.id === e.newId),
        "Provide a new, unique clip ID.",
      );
    }
    if (e.op === "insert") {
      l.clips.push({
        id: String(e.newId),
        track: Number(e.track),
        source: frames(e.sourceBeat),
        at: frames(e.atBeat),
        frames: frames(e.durationBeats),
      });
      continue;
    }
    insist(clip, "Choose a clip from the latest inspect or preview.");
    switch (e.op) {
      case "split": {
        const split = frames(e.atBeat),
          delta = split - clip.at;
        insist(delta > 0 && delta < clip.frames, "Split strictly inside the clip.");
        l.clips.push({
          ...clip,
          id: String(e.newId),
          at: split,
          source: clip.source + delta,
          frames: clip.frames - delta,
        });
        clip.frames = delta;
        break;
      }
      case "duplicate":
        l.clips.push({ ...clip, id: String(e.newId), at: frames(e.atBeat) });
        break;
      case "move":
        clip.at = frames(e.atBeat);
        break;
      case "trim": {
        const left = frames(e.trimStartBeats ?? 0),
          right = frames(e.trimEndBeats ?? 0);
        insist(
          left + right > 0 && left + right < clip.frames,
          "Trim a nonempty boundary and retain part of the clip.",
        );
        clip.source += left;
        clip.at += left;
        clip.frames -= left + right;
        break;
      }
      case "remove":
        l.clips = l.clips.filter((x) => x !== clip);
        break;
      case "renameTrack":
        p.tracks[clip.track - 1].name = nameOf(e.name);
        break;
      default:
        throw Error("Unknown clip edit.");
    }
  }
  const seen = new Set<string>();
  for (const c of curves) {
    const key = [c.track, c.parameter, c.slot].join("/");
    insist(!seen.has(key), "Provide each automation lane only once.");
    seen.add(key);
    l.lanes = l.lanes.filter((x) => [x.track, x.parameter, x.slot].join("/") !== key);
    if (c.remove === true) {
      insist(c.points === undefined, "Removal takes no points.");
      continue;
    }
    insist(Array.isArray(c.points), "Provide automation points.");
    l.lanes.push({
      track: Number(c.track),
      parameter: c.parameter as Lane["parameter"],
      ...(c.slot !== undefined ? { slot: Number(c.slot) } : {}),
      points: (c.points as Args[]).map((v) => ({ frame: frames(v.beat), value: Number(v.value) })),
    });
  }
  l.clips.sort((a, b) => a.track - b.track || a.at - b.at);
  validateLayout(p, l);
  return l;
}

export function describeLayout(layout: Layout, rate: number) {
  const beat = (frames: number) => +((frames * layout.bpm) / (60 * rate)).toFixed(8);
  return {
    bpm: layout.bpm,
    clips: layout.clips.map((x) => ({
      ...x,
      atBeat: beat(x.at),
      sourceBeat: beat(x.source),
      durationBeats: beat(x.frames),
    })),
    curves: layout.lanes.map((l) => ({ ...l, points: l.points.map((p) => ({ ...p, beat: beat(p.frame) })) })),
  };
}
export function layoutXML(p: Project, l: Layout, escape: (s: string) => string) {
  const at = (n: number) => n + "/" + p.rate + "s";
  const format = (n: number) => String(+n.toFixed(6));
  return l.clips
    .map((c) => {
      const t = p.tracks[c.track - 1];
      const row = (parameter: "volume" | "pan") => {
        const lane = l.lanes.find((q) => q.track === c.track && q.parameter === parameter);
        const tag = parameter === "volume" ? "adjust-volume" : "adjust-panner";
        const unit = parameter === "volume" ? "dB" : "";
        const mode = parameter === "pan" ? ' mode="1"' : "";
        if (!lane) return parameter === "volume" ? '<adjust-volume amount="' + format(t.gainDb) + 'dB"/>' : "";
        const steps = [c.at, ...lane.points.map((t) => t.frame).filter((f) => f > c.at && f < end(c)), end(c)];
        const value = (frame: number) => format(valueAt(lane.points, frame)) + unit;
        return (
          "<" +
          tag +
          mode +
          ' amount="' +
          value(c.at) +
          '"><param name="amount" value="' +
          value(c.at) +
          '"><keyframeAnimation>' +
          steps
            .map(
              (f) =>
                '<keyframe time="' +
                at(f - c.at + c.source) +
                '" value="' +
                value(f) +
                '" interp="linear" curve="linear"/>',
            )
            .join("") +
          "</keyframeAnimation></param></" +
          tag +
          ">"
        );
      };
      return (
        '<asset-clip ref="r' +
        (c.track + 1) +
        '" name="' +
        escape(t.name + " · " + c.id) +
        '" lane="-' +
        c.track +
        '" offset="' +
        at(c.at) +
        '" start="' +
        at(c.source) +
        '" duration="' +
        at(c.frames) +
        '" srcEnable="audio" audioRole="music.' +
        escape(t.name) +
        '">' +
        row("volume") +
        row("pan") +
        "</asset-clip>"
      );
    })
    .join("\n          ");
}

// Reflow the original performance, never an already-edited bounce. Keep the
// full original SMF alongside the reconstruction. Adjacent source slices are
// coalesced before intersecting notes, so a split alone does not retrigger.
export function arrangeNotes(p: Project, l: Layout, source?: Buffer) {
  const data = source ? parseStrict(source) : undefined;
  const sourcePPQ = data?.header.ticksPerBeat ?? 960;
  const events = data ? summarize(data, { limit: 110000 }) : undefined;
  const rows = (events?.tracks ?? []) as Args[];
  const withNotes = rows.filter((t) => Number(t.notes) > 0);
  if (source) {
    insist(withNotes.length === p.tracks.length, "Source MIDI track count changed.");
    const tempos = (events!.metadata as Args[]).filter((x) => x.type === "setTempo");
    insist(
      (tempos.some((t) => t.beat === 0) || l.bpm === 120) &&
        tempos.every((t) => Math.abs(Number(t.bpm) - l.bpm) < 0.002),
      "MIDI uses a different tempo or a tempo map. Stage audio alone or choose its fixed BPM.",
    );
    insist(
      Number(events!.totalNotes) <= 100000 && Number(events!.metadataCount) <= 100000,
      "MIDI edit exceeds the note or tempo budget.",
    );
    insist(
      rows.every((t) => !t.unpaired && !t.overlaps && !t.zeroLength),
      "Resolve ambiguous MIDI note pairs before editing.",
    );
  }
  const ppq = Math.min(32000, Math.max(960, sourcePPQ));
  const beats = (f: number) => (f * l.bpm) / (60 * p.rate);
  let outputNotes = 0,
    outputCC = 0;
  const parts = p.tracks
    .map((t, index) => {
      const list = l.clips.filter((c) => c.track === index + 1).sort((a, b) => a.at - b.at);
      const spans: Clip[] = [];
      for (const c of list) {
        const prev = spans.at(-1);
        if (prev && end(prev) === c.at && prev.source + prev.frames === c.source) prev.frames += c.frames;
        else spans.push({ ...c });
      }
      const notes = [] as {
        pitch: number;
        start: number;
        duration: number;
        velocity: number;
        channel: number;
      }[];
      const original = ((events?.notes ?? []) as Args[]).filter(
        (n) => n.trackIndex === withNotes[index]?.trackIndex,
      );
      insist(original.length * spans.length <= 2_000_000, "Too many note/clip intersections.");
      for (const clip of spans)
        for (const n of original) {
          const from = Math.max(frameAt(n.start, p.rate, l.bpm), clip.source);
          const to = Math.min(
            frameAt(Number(n.start) + Number(n.duration), p.rate, l.bpm),
            clip.source + clip.frames,
          );
          if (to <= from) continue;
          const start = beats(clip.at + from - clip.source),
            duration = beats(to - from);
          insist(
            Math.round((start + duration) * ppq) > Math.round(start * ppq),
            "Clip boundary leaves a note shorter than one tick.",
          );
          insist(++outputNotes <= 50000, "Too many generated MIDI notes.");
          notes.push({
            pitch: Number(n.pitch),
            start,
            duration,
            velocity: Number(n.velocity),
            channel: Number(n.channel),
          });
        }
      const cc = [] as { beat: number; controller: number; value: number; channel: number }[];
      for (const lane of l.lanes.filter((q) => q.track === index + 1 && q.parameter === "macro")) {
        let prior = -1;
        for (let j = 0; j < lane.points.length; j++) {
          const pt = lane.points[j],
            left = lane.points[j - 1] ?? pt;
          const steps = Math.min(
            127,
            Math.max(1, Math.ceil(Math.abs(pt.value - left.value) * 127)),
            Math.max(1, Math.floor(beats(pt.frame - left.frame) * ppq)),
          );
          for (let n = 1; n <= steps; n++) {
            const value = Math.round(127 * (left.value + ((pt.value - left.value) * n) / steps));
            if (value === prior) continue;
            prior = value;
            insist(++outputCC <= 35000, "Too many mapped controller messages.");
            cc.push({
              controller: 101 + Number(lane.slot),
              channel: 16,
              beat: beats(left.frame + ((pt.frame - left.frame) * n) / steps),
              value,
            });
          }
        }
      }
      return { name: t.name, notes, cc };
    })
    .filter((t) => t.notes.length || t.cc.length);
  if (!parts.length) return undefined;
  const length = beats(Math.max(...l.clips.map(end)));
  const song = compose({ tracks: parts, ppq, bpm: l.bpm, length });
  const bytes = Buffer.from(writeMidi(song, { running: false }));
  const check = summarize(parseStrict(bytes), { limit: 1 });
  insist(
    check.totalNotes === outputNotes && check.channelEventCount === outputCC,
    "MIDI output round-trip mismatch.",
  );
  return { bytes, notes: outputNotes, controllers: outputCC };
}
