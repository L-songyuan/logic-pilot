import type { Args } from "./catalog.ts";
import { readLocal, insist, sha, nameOf } from "./local.ts";
import { integer } from "./score-events.ts";
import { type Clip, type Score, type RecordData, unique, readLabel, serial } from "./score-format.ts";

export type MediaChange = { file: string; data: Buffer; sha256: string; frames: number; rate: number };
function fileOf(m: Score, c: Clip) {
  insist(c.audio, "Expected an audio placement.");
  const link = unique(
    m.rs.filter((r) => r.tag === "lFuA" && r.key === c.audio?.key),
    "audio reference",
  );
  const p = link.p,
    offset = p.indexOf("EVAW");
  insist(
    offset >= 318 && offset + 28 <= p.length && p.indexOf("EVAW", offset + 1) < 0,
    "Use a project-local uncompressed WAV reference.",
  );
  const n = p.readUInt16LE(8),
    file = p.toString("utf16le", 10, 10 + n * 2);
  insist(
    n === file.length &&
      nameOf(file, 200) === file &&
      file.toLowerCase().endsWith(".wav") &&
      p.toString("ascii", offset - 318, offset - 306) === "Audio Files\0",
    "Unresolved audio path.",
  );
  return {
    file,
    link,
    offset,
    frames: p.readUInt32LE(offset + 12),
    rate: p.readUInt32LE(offset + 20),
    bits: p.readUInt16LE(offset + 26),
    channels: p.readUInt16LE(offset + 24),
  };
}
export function audioInfo(c: Clip) {
  const a = c.audio;
  if (!a) return undefined;
  return {
    startFrame: a.p.readUInt32LE(6),
    frames: a.p.readUInt32LE(22),
    fileKey: a.key,
    regionIndex: serial(a),
  };
}
function checkAudio(m: Score, c: Clip) {
  const a = c.audio;
  insist(
    a &&
      m.clips.filter((x) => x.audio === a).length === 1 &&
      a.p.length >= 208 &&
      a.p.readUInt32LE(10) === 0 &&
      a.p.readUInt32LE(26) === 0,
    "Use one simple independent audio region.",
  );
  const detail = fileOf(m, c),
    start = a.p.readUInt32LE(6),
    length = a.p.readUInt32LE(22);
  insist(start + length <= detail.frames && length > 0, "Out-of-bounds source interval.");
  return { ...detail, a, start, length };
}
export function trimAudio(m: Score, c: Clip, startFrame: number, frames: number) {
  const v = checkAudio(m, c);
  integer(startFrame, 0, v.frames - 1);
  integer(frames, 1, v.frames - startFrame);
  v.a.p.writeUInt32LE(startFrame, 6);
  v.a.p.writeUInt32LE(frames, 22);
}
export function cloneAudio(m: Score, c: Clip, placement: Buffer): RecordData {
  const { a, link } = checkAudio(m, c);
  const family = m.rs.filter((r) => r.tag === "gRuA" && r.key === a.key);
  const index = Math.max(...family.map(serial)) + 1;
  insist(index < 65535, "Region table full.");
  const countAt = link.p.length - 70;
  insist(
    index === family.length && link.p.readUInt32LE(countAt) === index,
    "Unsupported file region registry.",
  );
  link.p.writeUInt32LE(index + 1, countAt);
  const rec = { ...a, header: Buffer.from(a.header), p: Buffer.from(a.p) };
  rec.header.writeUInt16LE(index, 14);
  placement.writeUInt32LE(index, 40);
  const tail = readLabel(rec.p, 74).rest;
  insist(tail.length === 133, "Unknown audio region suffix.");
  const id = Buffer.from(sha(Buffer.concat([a.p, rec.header])).slice(0, 32), "hex");
  id[6] = 64 | (id[6] & 15);
  id[8] = 128 | (id[8] & 63);
  id.copy(tail, 86);
  tail.writeUInt32LE(index, 122);
  m.rs.splice(m.rs.indexOf(family.at(-1)!) + 1, 0, rec);
  return rec;
}
export function fixedAudioTick(m: Score, c: Clip, frames: number) {
  const d = fileOf(m, c),
    tempos = m.find("qSvE", 0, 3).p;
  insist(
    tempos.length === 48 && tempos[0] === 96 && d.rate > 0,
    "Audio boundaries require fixed tempo and known sample rate.",
  );
  const at = (frames * 960 * tempos.readUInt32LE(16)) / (d.rate * 600000);
  insist(Math.abs(at - Math.round(at)) < 1e-6, "Use a frame boundary on an exact Logic tick.");
  return Math.round(at);
}
export function pcm24(data: Buffer, rate: number) {
  insist(
    data.length >= 44 &&
      data.toString("ascii", 0, 4) === "RIFF" &&
      data.toString("ascii", 8, 16) === "WAVEfmt " &&
      data.readUInt32LE(16) === 16 &&
      data.readUInt16LE(20) === 1 &&
      data.readUInt16LE(22) === 2 &&
      data.readUInt32LE(24) === rate &&
      data.readUInt16LE(34) === 24 &&
      data.readUInt16LE(32) === 6 &&
      data.toString("ascii", 36, 40) === "data",
    "Use an aligned stereo PCM24 WAV at the project rate, e.g. a Logic Pilot render.",
  );
  const length = data.readUInt32LE(40),
    frames = length / 6;
  integer(frames, 1, 24000000);
  insist(length + 44 <= data.length, "Truncated WAV.");
  // Strip stale auxiliary chunks. Rebuild only the overview of the actual PCM frames.
  const wave = Buffer.from(data.subarray(0, 44 + length)),
    bins = Math.ceil(frames / 256);
  const peak = Buffer.alloc(16 + bins * 2);
  peak.write("LGWV");
  peak.writeUInt32LE(peak.length - 8, 4);
  peak.writeUInt32LE(frames, 8);
  for (let i = 0; i < bins; i++) {
    let low = 127,
      high = -128;
    for (let j = 44 + i * 256 * 6 + 2; j < Math.min(wave.length, 44 + (i + 1) * 256 * 6); j += 3) {
      const x = wave.readInt8(j);
      low = Math.min(low, x);
      high = Math.max(high, x);
    }
    peak.writeInt8(low, 16 + i * 2);
    peak.writeInt8(high, 17 + i * 2);
  }
  wave.writeUInt32LE(wave.length + peak.length - 8, 4);
  return { frames, data: Buffer.concat([wave, peak]) };
}
export async function replaceMedia(m: Score, c: Clip, op: Args) {
  const v = checkAudio(m, c);
  insist(
    v.bits === 24 &&
      v.channels === 2 &&
      [44100, 48000].includes(v.rate) &&
      m.rs.filter((r) => r.tag === "gRuA" && r.key === v.a.key).length === 1,
    "A single referenced stereo PCM24 audio source is required.",
  );
  const bytes = await readLocal(String(op.audioPath), [".wav", ".wave"], 150 * 1024 * 1024);
  const { data, frames } = pcm24(bytes, v.rate);
  const p = v.link.p,
    o = v.offset;
  p.writeUInt32LE(data.length, o - 50);
  p.writeUInt32LE(0, o + 4);
  p.writeUInt32LE(44, o + 8);
  p.writeUInt32LE(frames, o + 12);
  v.a.p.writeUInt32LE(0, 6);
  v.a.p.writeUInt32LE(frames, 22);
  return { file: v.file, data, frames, sha256: sha(data), rate: v.rate };
}
