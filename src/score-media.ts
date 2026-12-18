import type { Args } from "./catalog.ts";
import { readLocal, insist, sha, nameOf, digestFile } from "./local.ts";
import { join } from "node:path";
import { integer } from "./score-events.ts";
import { type Clip, type Score, type RecordData, unique, readLabel, serial } from "./score-format.ts";

export type MediaChange = {
  file: string;
  data: Buffer;
  sha256: string;
  frames: number;
  rate: number;
  added?: boolean;
};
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

export async function recoverAudio(m: Score, prior: Score, old: Clip, source: string, from: string) {
  const v = checkAudio(prior, old);
  const record = unique(
    m.rs.filter((x) => x.tag === "gRuA" && x.key === v.a.key && serial(x) === serial(v.a)),
    "retained audio object",
  );
  // Logic clears the placement count at byte zero after saving a removed
  // region. Keep the entire source descriptor, UUID and frame range pinned.
  insist(
    !m.clips.some((x) => x.audio === record) &&
      v.a.p[0] === 1 &&
      [0, 1].includes(record.p[0]) &&
      record.p.subarray(1).equals(v.a.p.subarray(1)),
    "The original audio region was edited, reused or removed from the pool.",
  );
  const item: Clip = { ...old, audio: record, placement: Buffer.from(old.placement) };
  const link = fileOf(m, item);
  const digest = (base: string) => digestFile(join(base, "Media", "Audio Files", v.file), [".wav"], 151000000);
  insist(
    link.file === v.file &&
      link.rate === v.rate &&
      link.frames === v.frames &&
      (await digest(source)).sha256 === (await digest(from)).sha256,
    "Audio source or samples differ across versions.",
  );
  record.p[0] = 1;
  item.id = "a" + record.key + "-" + serial(record) + "-" + m.clips.length;
  item.placement[15] &= 127;
  m.clips.push(item);
  return item;
}
// Convert the audio duration across piecewise-constant tempo segments.
export function audioEnd(m: Score, c: Clip, tempos: { tick: number; bpm: number }[]) {
  const { rate } = fileOf(m, c);
  insist(rate > 0 && c.audio && c.audio.p.readUInt32LE(26) === 0, "Unrecognized audio duration.");
  let left = c.audio.p.readUInt32LE(22) / rate;
  let pos = c.start;
  for (const [i, t] of tempos.entries()) {
    const next = tempos[i + 1]?.tick ?? Infinity;
    if (next <= pos) continue;
    const scaled = (t.bpm * 960) / 60;
    insist(scaled > 0, "Invalid tempo.");
    const duration = (next - pos) / scaled;
    if (left <= duration) return pos + left * scaled;
    left -= duration;
    pos = next;
  }
  throw Error("No tempo for the audio clip.");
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
// Canonicalize simple WAVs before attaching a new independent file. Never
// resample implicitly; clipping, multiple data chunks and unknown layouts
// require a deliberate conversion outside the document.
function stereo24(bytes: Buffer, rate: number) {
  insist(
    bytes.length >= 44 &&
      bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.toString("ascii", 8, 12) === "WAVE" &&
      bytes.readUInt32LE(4) + 8 === bytes.length,
    "Invalid WAV framing.",
  );
  let fmt: Buffer | undefined, pcm: Buffer | undefined;
  for (let at = 12; at < bytes.length; ) {
    insist(at + 8 <= bytes.length, "Bad WAV chunk.");
    const size = bytes.readUInt32LE(at + 4),
      key = bytes.toString("ascii", at, at + 4);
    insist(at + 8 + size <= bytes.length, "Truncated WAV chunk.");
    const chunk = bytes.subarray(at + 8, at + 8 + size);
    if (key === "fmt ") {
      insist(!fmt, "Multiple format chunks.");
      fmt = chunk;
    }
    if (key === "data") {
      insist(!pcm, "Multiple data chunks.");
      pcm = chunk;
    }
    at += 8 + size + (size & 1);
  }
  insist(fmt && fmt.length >= 16 && pcm && pcm.length, "Missing WAV samples or format.");
  const format = fmt.readUInt16LE(0),
    channels = fmt.readUInt16LE(2),
    stride = fmt.readUInt16LE(12),
    width = fmt.readUInt16LE(14) / 8;
  insist(
    fmt.readUInt32LE(4) === rate &&
      [1, 2].includes(channels) &&
      ((format === 1 && [2, 3, 4].includes(width)) || (format === 3 && width === 4)) &&
      stride === channels * width &&
      fmt.readUInt32LE(8) === stride * rate &&
      pcm.length % stride === 0,
    "Use mono/stereo PCM16/24/32 or float32 WAV at the project rate.",
  );
  const frames = integer(pcm.length / stride, 1, 24000000),
    out = Buffer.alloc(44 + frames * 6);
  out.write("RIFF");
  out.writeUInt32LE(out.length - 8, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(2, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 6, 28);
  out.writeUInt16LE(6, 32);
  out.writeUInt16LE(24, 34);
  out.write("data", 36);
  out.writeUInt32LE(frames * 6, 40);
  if (width === 3 && channels === 2) pcm.copy(out, 44);
  else
    for (let i = 0; i < frames; i++)
      for (let c = 0; c < 2; c++) {
        const pos = i * stride + (channels === 2 ? c * width : 0);
        const v =
          format === 3 ? pcm.readFloatLE(pos) * 8388608 : pcm.readIntLE(pos, width) * 2 ** (24 - width * 8);
        insist(
          Number.isFinite(v) && v >= -8388608 && v <= 8388608,
          "WAV contains non-finite or clipped float samples.",
        );
        out.writeIntLE(Math.min(8388607, Math.round(v)), 44 + 6 * i + c * 3, 3);
      }
  return out;
}
export function pcm24(data: Buffer, rate: number) {
  data = stereo24(data, rate);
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

// Copy only the *layout* of the local file reference. The new file has a
// distinct registry key, region UUID, filename and PCM, even for equal audio.
export async function addMedia(m: Score, seed: Clip, op: Args) {
  const v = checkAudio(m, seed);
  insist(
    v.bits === 24 &&
      v.channels === 2 &&
      [44100, 48000].includes(v.rate) &&
      v.link.p.length === 588 + v.file.length * 2 &&
      v.link.p.toString("ascii", 10 + v.file.length * 2, 14 + v.file.length * 2) === "LFUA",
    "No supported local stereo WAV seed.",
  );
  const files = m.rs.filter((r) => r.tag === "lFuA");
  const key = Math.max(...files.map((r) => r.key)) + 4;
  insist(key < 65535 && !m.rs.some((r) => r.role === 11 && r.key === key), "No free local file key.");
  const src = await readLocal(String(op.audioPath), [".wav", ".wave"], 150 * 1024 * 1024);
  const { data, frames } = pcm24(src, v.rate),
    hash = sha(data);
  const file = nameOf(op.name, 80) + "-" + key + "-" + hash.slice(0, 10) + ".wav";
  const copy = (r: RecordData) => {
    const next = { ...r, key, p: Buffer.from(r.p), header: Buffer.from(r.header) };
    next.header.writeUInt16LE(key, 10);
    return next;
  };
  const link = copy(v.link),
    audio = copy(v.a);
  link.p = Buffer.concat([
    link.p.subarray(0, 10),
    Buffer.from(file, "utf16le"),
    link.p.subarray(10 + 2 * v.file.length),
  ]);
  link.p.writeUInt16LE(file.length, 8);
  const o = v.offset + 2 * (file.length - v.file.length);
  link.p.writeUInt32LE(data.length, o - 50);
  link.p.writeUInt32LE(0, o + 4);
  link.p.writeUInt32LE(44, o + 8);
  link.p.writeUInt32LE(frames, o + 12);
  link.p.writeUInt32LE(1, link.p.length - 70);
  audio.header.writeUInt16LE(0, 14);
  audio.p.writeUInt32LE(0, 6);
  audio.p.writeUInt32LE(frames, 22);
  const tail = readLabel(audio.p, 74).rest;
  insist(tail.length === 133, "Unknown WAV region layout.");
  const uuid = Buffer.from(sha(file + hash).slice(0, 32), "hex");
  uuid[6] = (uuid[6] & 15) | 64;
  uuid[8] = (uuid[8] & 63) | 128;
  uuid.copy(tail, 86);
  tail.writeUInt32LE(0, 122);
  m.rs.splice(m.rs.findLastIndex((r) => r.role === 11) + 1, 0, link, audio);
  const placement = Buffer.from(seed.placement);
  placement.writeUInt32LE(0, 40);
  placement.writeUInt32LE(key, 44);
  placement[13] &= ~2;
  placement.writeUInt32LE(0x3fffffff, 28);
  const clip: Clip = { ...seed, id: "a" + key + "-0-" + m.clips.length, audio, placement };
  m.clips.push(clip);
  const media: MediaChange = { file, data, frames, sha256: hash, rate: v.rate, added: true };
  return { clip, media };
}
