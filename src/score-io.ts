// Channel counts in a saved UCuA are independent of the preset and bypass.
// Only interpret the record layouts supported by the package editor.
import {
  audioChannels,
  effectName,
  presetBlock,
  type RecordData,
  type Score,
  type Track,
} from "./score-format.ts";
import { insist } from "./local.ts";

// For empty audio strips and the bus *feeding* a return, the width flag and
// the channel count must agree. A populated strip may expose the last
// effect's output instead of the source width, e.g. mono -> stereo reverb.
function sourceWidth(strip: RecordData) {
  const p = strip.p;
  if (
    strip.tag !== "OCuA" ||
    strip.header.readUInt16LE(4) !== 7 ||
    p.length < 201 ||
    p.length !== 201 + 4 * p.readUInt16LE(26)
  )
    return;
  const width = p[78] & 4 ? 2 : 1;
  return p[123] === width ? width : undefined;
}

export function insertInput(m: Score, t: Track, chain: RecordData[], at: number) {
  if (at > 0) return audioChannels(chain[at - 1])?.outputChannels;
  if (t.kind === "instrument") return 0;
  if (t.kind === "output") return 2;
  if (t.kind === "aux" || t.kind === "stack") {
    const number = t.strip.p.readInt16LE(94);
    const feed = m.rs.filter(
      (r) =>
        r.tag === "OCuA" &&
        r.key === t.strip.key &&
        r.p[4] === 69 &&
        number > 0 &&
        r.p.readUInt16LE(6) === number - 1 &&
        r.p.subarray(-48, -32).equals(t.strip.p.subarray(-16)),
    );
    if (feed.length === 1) {
      const width = sourceWidth(feed[0]);
      if (width) return width;
    }
  }
  if (chain.length) return audioChannels(chain[0])?.inputChannels;
  return t.kind === "audio" ? sourceWidth(t.strip) : undefined;
}

// The v4 Logic templates contain both 1 -> 2 and 2 -> 2 ChromaVerb.
// A stereo output alone does not imply that the left and right inputs survive.
function chromaLayout(p: Buffer, input: 1 | 2) {
  return (
    p.length >= 172 &&
    p.toString("latin1", 132, 136) === "GAME" &&
    p.readUInt32LE(140) === 287 &&
    p[81] === input + 1 &&
    p.readUInt16LE(116) === 0x08e8 + input &&
    p[118] === input &&
    p[119] === 2 &&
    p[156] === input
  );
}

export function compatibleStock(r: RecordData, name: string, input?: number) {
  const io = audioChannels(r);
  if (!io || r.header.readUInt16LE(4) !== 4 || effectName(r) !== name) return false;
  if (name === "ChromaVerb") return (input === 1 || input === 2) && chromaLayout(r.p, input);
  return input !== 2 || (io.inputChannels === 2 && io.outputChannels === 2);
}

// Explicit repair of an existing instance. Keep the entire parameter block,
// bypass, slot, automation references and persistent UUID byte-for-byte.
export function repairChromaVerb(r: RecordData, stereo: Buffer) {
  const p = r.p;
  insist(
    r.header.readUInt16LE(4) === 5 &&
      effectName(r) === "ChromaVerb" &&
      chromaLayout(p, 1) &&
      chromaLayout(stereo, 2) &&
      p.length === 540 &&
      stereo.length === p.length,
    "Require a recognized mono-in/stereo-out ChromaVerb and matching stereo template.",
  );
  const state = presetBlock(r);
  insist(
    state.offset === 172 &&
      state.bytes === 348 &&
      state.data.readUInt32LE(0) === state.bytes &&
      state.data.subarray(12, 24).equals(stereo.subarray(184, 196)) &&
      state.data.toString("latin1", 12, 20) === "GAMETSPP" &&
      state.data.readUInt32LE(20) === 287,
    "Unsupported ChromaVerb state. No conversion performed.",
  );
  for (const i of [81, 116, 118, 156]) p[i] = stereo[i];
  insist(chromaLayout(p, 2), "ChromaVerb channel conversion failed.");
}
