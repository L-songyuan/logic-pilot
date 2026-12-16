import type { Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { midi, readSource, summarize } from "./midi.ts";

export type EventData = {
  Status: string;
  Position: number[];
  Length: number[] | string;
  NumRaw?: number;
  Val?: string;
  ChRaw: number;
  pitch?: number;
  velocity?: number;
  row: number;
};
export type LiveNote = { pitch: number; velocity: number; channel: number; start: number; duration: number };
type LiveCC = { controller: number; channel: number; value: number; beat: number };
type Program = { channel: number; value: number; beat: number };
export type Context = { originBar: number; meter: string; division: number; bpm: number };
export function positionTicks(parts: number[], context: Context, duration = false) {
  const meter = context.meter.split("/").map(Number);
  if (
    !Array.isArray(parts) ||
    parts.length !== 4 ||
    !parts.every(Number.isSafeInteger) ||
    meter.length !== 2 ||
    !meter.every(Number.isInteger) ||
    meter[0] < 1 ||
    meter[0] > 64 ||
    ![1, 2, 4, 8, 16, 32, 64].includes(meter[1]) ||
    !Number.isSafeInteger(context.division) ||
    context.division < 1 ||
    3840 % context.division !== 0 ||
    !Number.isSafeInteger(context.originBar)
  )
    throw Error("Use Logic bar/beat/division/tick fields with a known fixed meter and grid.");
  const [bar, beat, division, tick] = parts,
    beatTicks = 3840 / meter[1],
    grid = 3840 / context.division;
  const base = duration ? 0 : 1;
  if (
    parts.some((x) => x < base) ||
    (!duration && beat > meter[0]) ||
    (division - base) * grid >= beatTicks ||
    tick - base >= grid
  )
    throw Error("Event position is inconsistent with the supplied meter or display division.");
  const pos =
    (bar - (duration ? 0 : context.originBar)) * meter[0] * beatTicks +
    (beat - base) * beatTicks +
    (division - base) * grid +
    tick -
    base;
  if (pos < 0 || (duration && pos === 0))
    throw Error("Event occurs before the supplied origin or has zero duration.");
  return pos;
}
export function convertEvents(events: EventData[], ctx: Context) {
  const notes: LiveNote[] = [],
    cc: LiveCC[] = [],
    programs: Program[] = [],
    ignored: Array<{ row: number; kind: string }> = [];
  for (const e of events) {
    if (!/^(音符|Note|控制|Control|Controller|Control Change|音色|Program|Program Change)$/i.test(e.Status)) {
      ignored.push({ row: e.row, kind: e.Status });
      continue;
    }
    const channel = e.ChRaw;
    if (!Number.isInteger(channel) || channel < 1 || channel > 16)
      throw Error("Event channel is outside MIDI 1–16.");
    const beat = positionTicks(e.Position, ctx) / 960;
    if (/^(音符|Note)$/i.test(e.Status)) {
      if (
        !Array.isArray(e.Length) ||
        typeof e.pitch !== "number" ||
        !Number.isInteger(e.pitch) ||
        e.pitch < 0 ||
        e.pitch > 127 ||
        typeof e.velocity !== "number" ||
        !Number.isInteger(e.velocity) ||
        e.velocity < 1 ||
        e.velocity > 127
      )
        throw Error("Unrecognized note, velocity, or length data.");
      notes.push({
        pitch: e.pitch,
        velocity: e.velocity,
        channel,
        start: beat,
        duration: positionTicks(e.Length, ctx, true) / 960,
      });
    } else {
      const val = Number(e.Val);
      if (!e.Val || !Number.isInteger(val) || val < 0 || val > 127)
        throw Error("Cannot translate a MIDI value without a 7-bit readback.");
      if (/^(音色|Program|Program Change)$/i.test(e.Status)) programs.push({ value: val, beat, channel });
      else {
        if (typeof e.NumRaw !== "number" || e.NumRaw < 0 || e.NumRaw > 127)
          throw Error("Missing control-change number.");
        cc.push({ beat, controller: e.NumRaw, value: val, channel });
      }
    }
  }
  if (!notes.length) throw Error("No displayed MIDI notes. Inspect filters and selected region.");
  return { notes, cc, programs, ignored };
}
function canon(n: LiveNote) {
  return [Math.round(n.start * 960), Math.round(n.duration * 960), n.pitch, n.velocity, n.channel].join("/");
}
export function compareNotes(left: LiveNote[], right: LiveNote[]) {
  const bag = new Map<string, LiveNote[]>();
  for (const n of right) {
    const k = canon(n);
    const q = bag.get(k) ?? [];
    q.push(n);
    bag.set(k, q);
  }
  const missing: LiveNote[] = [];
  for (const n of left) {
    const q = bag.get(canon(n));
    if (!q?.length) missing.push(n);
    else q.pop();
  }
  const extra = Array.from(bag.values()).flat();
  return {
    equal: missing.length === 0 && extra.length === 0,
    live: left.length,
    file: right.length,
    matched: left.length - missing.length,
    onlyLive: missing.slice(0, 12),
    onlyFile: extra.slice(0, 12),
  };
}

export async function noteCapture(input: Args, signal?: AbortSignal): Promise<Outcome> {
  const a = input as Context & {
    action: string;
    project: string;
    window: string;
    regionName: string;
    trackIndex?: number;
    path?: string;
    output?: string;
    noteOnly?: boolean;
    offset?: number;
    limit?: number;
  };
  const live = await native("events", { action: "capture", project: a.project, window: a.window }, signal);
  if (live.status !== "observed") return live;
  if (a.regionName !== live.path)
    return problem("region_mismatch", "Supply the exact Event List path from logic_events list.", {
      current: live.path,
    });
  if (!Array.isArray(live.events) || live.events.length !== live.rowCount)
    return problem("partial_rows", "Rows incomplete. No MIDI written.");
  try {
    const data = convertEvents(live.events as EventData[], a);
    const ctx = {
      regionName: live.path,
      originBar: a.originBar,
      division: a.division,
      meter: a.meter,
      bpm: a.bpm,
      scope:
        "Displayed rows and supplied fixed meter/division only. Positions are quarter notes from originBar. Tempo changes, hidden events, region playback transformations and plug-ins are not baked in.",
    };
    if (a.action === "capture") {
      const offset = a.offset ?? 0,
        last = offset + (a.limit ?? 48);
      return {
        status: "observed",
        ...ctx,
        notes: data.notes.slice(offset, last),
        noteCount: data.notes.length,
        controllers: data.cc.slice(offset, last),
        ccCount: data.cc.length,
        programs: data.programs.slice(0, 24),
        ignored: data.ignored.slice(0, 24),
      };
    }
    if (a.action === "compare") {
      const file = await readSource(a.path);
      if (!a.trackIndex || !file.tracks[a.trackIndex - 1])
        return problem("track_index", "Supply the SMF trackIndex from logic_midi read.");
      const summary = summarize(file, { trackIndex: a.trackIndex, limit: 300000 });
      const notes = summary.notes as LiveNote[];
      const check = compareNotes(data.notes, notes);
      const track = (summary.tracks as Args[])[a.trackIndex - 1];
      const match = check.equal && !track.unpaired && !track.zeroLength && !track.overlaps;
      return {
        status: match ? "verified" : "observed",
        ...ctx,
        match,
        check,
        track,
        scope:
          "Note equivalence at Logic 960 ticks per quarter: start, duration, pitch, velocity, channel. CC/tempo/programs outside comparison.",
      };
    }
    if (signal?.aborted) return problem("cancelled", "No file created.");
    const program = data.programs[0];
    if (!a.noteOnly && (data.ignored.length || data.programs.length > 1 || program?.beat > 0))
      return problem(
        "unsupported_events",
        "Some displayed events would be lost. Inspect capture first, or explicitly choose noteOnly.",
        { ignored: data.ignored.slice(0, 24) },
      );
    const [numerator, denominator] = a.meter.split("/").map(Number);
    const out = await midi({
      action: "compose",
      bpm: a.bpm,
      meters: [{ beat: 0, numerator, denominator }],
      ppq: 960,
      output: a.output,
      tracks: [
        {
          name: a.regionName,
          notes: data.notes,
          cc: a.noteOnly ? [] : data.cc,
          ...(program && !a.noteOnly ? { channel: program.channel, program: program.value } : {}),
        },
      ],
    });
    if (out.status !== "verified") return out;
    const file = await readSource(String(out.path));
    const reread = summarize(file, { limit: 300000 });
    const check = compareNotes(data.notes, reread.notes as LiveNote[]);
    return {
      ...out,
      ...ctx,
      check,
      status: check.equal ? "verified" : "uncertain",
      evidence:
        "New MIDI from displayed event rows, compared note by note after re-parsing. Original project untouched.",
    };
  } catch (e) {
    return problem("event_conversion", String(e).slice(0, 500));
  }
}
