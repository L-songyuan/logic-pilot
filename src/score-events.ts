// Logic stores performance times at 960 PPQ, independently of the LCD division.
// Preserve unedited words (including Logic 13 sub-velocity / per-note attributes).
import { parseMidi, writeMidi, type MidiEvent } from "midi-file";
import { summarize } from "./midi.ts";
import { insist, sha, stable, readLocal } from "./local.ts";
import type { Args } from "./catalog.ts";
export const endWord = Buffer.from("f1000000ffffff3f0000000000000000", "hex");
export const origin = 38400;
export const timeLimit = 380_000_000;
export type Event = {
  type: "note" | "cc" | "bend" | "program" | "pressure" | "polyPressure";
  tick: number;
  channel: number;
  pitch?: number;
  velocity?: number;
  duration?: number;
  controller?: number;
  value?: number;
};
export type Word = { event: Event; raw?: Buffer };
export function integer(v: unknown, min = 0, max = timeLimit, why = "Invalid tick or MIDI field."): number {
  insist(typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max, why);
  return v;
}
export function eventValue(x: Args): Event {
  const base = { tick: integer(x.tick), channel: integer(x.channel, 1, 16) },
    type = x.type;
  let event: Event;
  switch (type) {
    case "note":
      event = {
        type,
        ...base,
        pitch: integer(x.pitch, 0, 127),
        velocity: integer(x.velocity, 1, 127),
        duration: integer(x.duration, 1),
      };
      break;
    case "cc":
      event = { type, ...base, controller: integer(x.controller, 0, 127), value: integer(x.value, 0, 127) };
      break;
    case "program":
    case "pressure":
      event = { type, ...base, value: integer(x.value, 0, 127) };
      break;
    case "polyPressure":
      event = { type, ...base, pitch: integer(x.pitch, 0, 127), value: integer(x.value, 0, 127) };
      break;
    case "bend":
      event = { type, ...base, value: integer(x.value, -8192, 8191) };
      break;
    default:
      throw Error("Unsupported event type.");
  }
  insist(
    Object.keys(x).every((k) => Object.hasOwn(event, k)),
    "Unexpected attribute for this MIDI message.",
  );
  return event;
}
export function body(p: Buffer, stride = 16) {
  insist(
    p.length >= 16 && (p.length - 16) % stride === 0 && p.subarray(-16).equals(endWord),
    "Unsupported event framing.",
  );
  return p.subarray(0, -16);
}
export function readEvents(p: Buffer): Word[] {
  const data = body(p),
    words: Word[] = [];
  for (let i = 0; i < data.length; ) {
    const status = data[i] & 240,
      format = data[i + 1],
      tick = data.readUInt32LE(i + 4) - origin;
    const base = { tick, channel: (data[i] & 15) + 1 },
      a = data[i + 12],
      b = data[i + 11];
    // Word +2 is the fractional playhead position. In Logic 13 a newly
    // drawn note at an integer LCD tick can retain this 16-bit remainder.
    insist([0, 32, 64, 96].includes(format), "Unsupported MIDI extension.");
    let event: Event,
      size = 16;
    switch (status) {
      case 144:
        size = 32;
        insist(data[i + 23] === 137, "Missing note duration.");
        event = { ...base, type: "note", pitch: a, velocity: b, duration: data.readUInt32LE(i + 28) };
        break;
      case 176:
        event = { ...base, type: "cc", controller: a, value: b };
        break;
      case 192:
        event = { ...base, type: "program", value: b };
        break;
      case 208:
        event = { ...base, type: "pressure", value: b };
        break;
      case 160:
        event = { ...base, type: "polyPressure", pitch: a, value: b };
        break;
      case 224:
        event = { ...base, type: "bend", value: (data.readUInt32LE(i + 8) >>> 17) - 8192 };
        break;
      default:
        throw Error("Unknown or non-performance event. This region is protected.");
    }
    while (i + size < data.length && [0xbb, 0xa3, 0xa4, 0xa7].includes(data[i + size + 7])) size += 16;
    insist(i + size <= data.length && words.length < 100000, "Region exceeds event limits.");
    if (status === 144 || !(data[i + 15] & 64))
      words.push({ event: eventValue(event), raw: data.subarray(i, i + size) });
    i += size;
  }
  return words;
}
export function writeEvents(words: Word[]) {
  insist(words.length <= 100000, "Too many events.");
  const sorted = words.slice().sort((a, b) => a.event.tick - b.event.tick);
  const encoded = sorted.map(({ event, raw }) => {
    const e = eventValue(event);
    if (raw) return raw;
    const buf = Buffer.alloc(e.type === "note" ? 32 : 16);
    buf[0] =
      { note: 144, cc: 176, bend: 224, program: 192, pressure: 208, polyPressure: 160 }[e.type] + e.channel - 1;
    buf.writeUInt32LE(e.tick + origin, 4);
    buf[15] = 1;
    if (e.type === "note") {
      buf[11] = e.velocity!;
      buf[12] = e.pitch!;
      buf[23] = 137;
      buf.writeUInt32LE(e.duration!, 28);
    } else if (e.type === "bend") {
      buf.writeUInt32LE((e.value! + 8192) * 131072, 8);
    } else {
      buf[11] = e.value!;
      buf[12] = e.pitch ?? e.controller ?? 0;
    }
    return buf;
  });
  const result = Buffer.concat([...encoded, endWord]);
  insist(
    stable(readEvents(result).map((w) => w.event)) === stable(sorted.map((w) => w.event)),
    "MIDI binary verification failed.",
  );
  return result;
}
export function reviseWord(word: Word, e: Event): Word {
  const old = word.event;
  if (stable(e) === stable(old)) return word;
  if (!word.raw || e.type !== old.type) return { event: e };
  const raw = Buffer.from(word.raw);
  raw.writeUInt32LE(e.tick + origin, 4);
  raw[0] = (raw[0] & 240) + e.channel - 1;
  if (e.type === "note") {
    raw[12] = e.pitch!;
    raw.writeUInt32LE(e.duration!, 28);
    if (e.velocity !== old.velocity) raw.writeUInt32LE(e.velocity! * 16777216, 8);
  } else if (e.value !== old.value || e.pitch !== old.pitch || e.controller !== old.controller) {
    insist(raw.length === 16, "Replace the extended control explicitly to discard its interpolation flags.");
    return { event: e };
  }
  return { raw, event: e };
}
export const eventKey = (w: Word, i: number) => "e" + i + "-" + sha(w.raw ?? stable(w.event)).slice(0, 12);
export function perform(words: Word[], length: number, a: Args) {
  const grid = integer(a.grid ?? 1, 1, 15360),
    strength = Number(a.strength ?? 1),
    swing = Number(a.swing ?? 0),
    timing = integer(a.humanize ?? 0, 0, 240),
    dynamic = integer(a.velocityRange ?? 0, 0, 60);
  let seed = integer(a.seed ?? 1, 1, 2147483646);
  function random(d: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * (2 * d + 1)) - d;
  }
  const result = words.map((w) => {
    if (w.event.type !== "note") return w;
    const e = w.event,
      cell = Math.round(e.tick / grid),
      target = cell * grid + (cell % 2 ? grid * swing : 0);
    const tick = Math.max(0, Math.round(e.tick + (target - e.tick) * strength) + random(timing));
    insist(tick < length, "Rhythmic transform would move a note outside the region.");
    return reviseWord(
      w,
      eventValue({
        ...e,
        tick,
        velocity: Math.min(127, Math.max(1, e.velocity! + random(dynamic))),
        pitch: e.pitch! + Number(a.transpose ?? 0),
      }),
    );
  });
  const ends = new Map<string, number>();
  for (const { event: e } of [...result].sort((a, b) => a.event.tick - b.event.tick)) {
    if (e.type !== "note") continue;
    const key = e.channel + "/" + e.pitch;
    insist(
      (ends.get(key) ?? 0) <= e.tick,
      "Same-pitch overlap after performance transform. Reduce swing or timing spread.",
    );
    ends.set(key, e.tick + e.duration!);
  }
  return result;
}
export async function importPerformance(path: string, trackIndex: number): Promise<Word[]> {
  const data = parseMidi(await readLocal(path, [".mid", ".midi"], 12 * 1024 * 1024));
  const ppq = integer(data.header.ticksPerBeat, 1, 32767);
  insist(data.header.format !== 2, "Asynchronous SMF not supported.");
  const m = summarize(data, { trackIndex, limit: 100001 });
  const track = (m.tracks as Args[])[trackIndex - 1];
  insist(
    track &&
      track.unpaired === 0 &&
      track.zeroLength === 0 &&
      track.overlaps === 0 &&
      Number(m.matchedNotes) + Number(m.channelEventCount) <= 100000,
    "Check SMF track, size, unmatched or overlapping notes.",
  );
  const words = (m.channelEvents as Args[]).map((x) => {
    const base = { tick: Math.round(Number(x.beat) * 960), channel: x.channel };
    switch (x.type) {
      case "controller":
        return { event: eventValue({ ...base, type: "cc", controller: x.controllerType, value: x.value }) };
      case "pitchBend":
        return { event: eventValue({ ...base, type: "bend", value: x.value }) };
      case "programChange":
        return { event: eventValue({ ...base, type: "program", value: x.programNumber }) };
      case "channelAftertouch":
        return { event: eventValue({ ...base, type: "pressure", value: x.amount }) };
      case "noteAftertouch":
        return { event: eventValue({ ...base, type: "polyPressure", pitch: x.noteNumber, value: x.amount }) };
      default:
        throw Error("Unknown channel event.");
    }
  });
  for (const x of m.notes as Args[]) {
    const start = Number(x.startTick),
      tick = Math.round((start * 960) / ppq);
    words.push({
      event: eventValue({
        type: "note",
        tick,
        channel: x.channel,
        pitch: x.pitch,
        velocity: x.velocity,
        duration: Math.round(((start + Number(x.durationTicks)) * 960) / ppq) - tick,
      }),
    });
  }
  insist(words.length, "No MIDI content.");
  return words.sort((a, b) => a.event.tick - b.event.tick);
}
export function smf(words: Word[], name: string) {
  const timed: { at: number; e: MidiEvent }[] = [];
  for (const { event: v } of words) {
    const channel = v.channel - 1,
      at = v.tick,
      deltaTime = 0;
    switch (v.type) {
      case "note":
        timed.push(
          { at, e: { type: "noteOn", deltaTime, channel, noteNumber: v.pitch!, velocity: v.velocity! } },
          {
            at: at + v.duration!,
            e: { type: "noteOff", deltaTime, channel, noteNumber: v.pitch!, velocity: 0 },
          },
        );
        break;
      case "cc":
        timed.push({
          at,
          e: { type: "controller", deltaTime, channel, controllerType: v.controller!, value: v.value! },
        });
        break;
      case "program":
        timed.push({ at, e: { type: "programChange", deltaTime, channel, programNumber: v.value! } });
        break;
      case "pressure":
        timed.push({ at, e: { type: "channelAftertouch", deltaTime, channel, amount: v.value! } });
        break;
      case "polyPressure":
        timed.push({
          at,
          e: { type: "noteAftertouch", deltaTime, channel, amount: v.value!, noteNumber: v.pitch! },
        });
        break;
      case "bend":
        timed.push({ at, e: { type: "pitchBend", deltaTime, channel, value: v.value! } });
    }
  }
  const track: MidiEvent[] = [
    { deltaTime: 0, type: "trackName", meta: true, text: Buffer.from(name).toString("latin1") },
  ];
  let last = 0;
  for (const { at, e } of timed.sort(
    (a, b) => a.at - b.at || Number(b.e.type === "noteOff") - Number(a.e.type === "noteOff"),
  )) {
    e.deltaTime = at - last;
    last = at;
    track.push(e);
  }
  track.push({ type: "endOfTrack", meta: true, deltaTime: 0 });
  return Buffer.from(writeMidi({ header: { format: 0, numTracks: 1, ticksPerBeat: 960 }, tracks: [track] }));
}
