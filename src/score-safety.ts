import type { Args } from "./catalog.ts";
import { insist } from "./local.ts";
import { type Score, type Track, sequence, serial } from "./score-format.ts";
import { origin, integer } from "./score-events.ts";
import { readMaps } from "./score-maps.ts";
import { audioEnd } from "./score-media.ts";
import { returns, bus } from "./score-plugins.ts";

// MIDI and automation sequences share the same 16-bit serial namespace.
// Zero and the all-ones sentinel are never allocated. The independent
// record key is shared with the other role-23 objects, in strides of four.
export function capacity(m: Score) {
  const used = new Set(m.rs.filter((r) => r.tag === "qSvE").map(serial));
  const keys = new Set(m.rs.filter((r) => r.role === 23).map((r) => r.key));
  let tag = 1;
  while (used.has(tag)) tag++;
  let key = Math.max(...keys) + 4;
  if (key >= 65536) {
    key = 4;
    while (keys.has(key)) key += 4;
  }
  const freeTags = 65534 - used.size + Number(used.has(0)) + Number(used.has(65535));
  const freeKeys = 16383 - [...keys].filter((k) => k > 0 && k % 4 === 0).length;
  return { key, tag, freeTags, freeKeys, available: Math.min(freeTags, freeKeys) };
}
export function allocateSequence(m: Score) {
  const c = capacity(m);
  insist(
    m.format.version === 2514 && c.tag < 65535 && c.key < 65536 && c.available > 0,
    "No independent sequence ID. Free tags " + c.freeTags + ", free keys " + c.freeKeys + ".",
  );
  return c;
}
export function estimateSequences(m: Score, edits: Args[]) {
  let requested = 0;
  for (const op of edits) {
    if (["cloneTrack", "newReturn"].includes(String(op.op))) requested++;
    if (op.op === "cloneTrack" && op.copyRegions)
      requested += m.clips.filter((c) => c.seq && c.track.id === op.track).length;
    if (
      ["create", "duplicate", "split"].includes(String(op.op)) &&
      m.clips.find((c) => c.id === op.region)?.seq
    )
      requested++;
  }
  const c = capacity(m);
  return { requested, available: c.available, freeTags: c.freeTags, freeKeys: c.freeKeys };
}

// The three independently stored end positions must agree exactly, including
// fractional ticks. Never guess a new position for an unknown project layout.
function mirrors(m: Score) {
  const p = m.rs[0].p;
  if (m.format.version !== 2514 || m.rs[0].tag !== "gnoS" || p.length < 1088) return;
  const roots = m.rs.filter((r) => r.tag === "qeSM" && r.key === 4 && r.role === 23);
  if (roots.length !== 1) return;
  let seq: Buffer;
  try {
    seq = sequence(roots[0]).rest;
  } catch {
    return;
  }
  if (seq.length !== 279) return;
  const end = seq.readBigUInt64LE(56);
  const shifted = end + (BigInt(origin) << 32n);
  if (!end || end > 380000000n << 32n || [380, 1080].some((i) => p.readBigUInt64LE(i) !== shifted)) return;
  return { p, seq, end };
}
export function projectRange(m: Score, tailTicks = 0) {
  const start = mirrors(m),
    { tempos } = readMaps(m);
  const endTick = start ? Number(start.end) / 2 ** 32 : null;
  let contentEnd = 0,
    unknown = 0;
  for (const c of m.clips) {
    try {
      const end =
        c.placement[13] & 2
          ? c.start + c.placement.readUInt32LE(28)
          : c.audio
            ? audioEnd(m, c, tempos)
            : c.start + c.length!;
      insist(Number.isFinite(end), "Cannot locate region end.");
      contentEnd = Math.max(contentEnd, Math.ceil(end - 1e-7));
    } catch {
      unknown++;
    }
  }
  const requiredEnd = contentEnd + tailTicks;
  const overflow = endTick !== null && requiredEnd > endTick;
  return {
    endTick,
    contentEnd,
    tailTicks,
    requiredEnd,
    unknownAudioRegions: unknown,
    overflow,
    review: overflow || endTick === null || unknown > 0,
  };
}
export function extendEnd(m: Score, target: unknown) {
  const old = mirrors(m);
  insist(old, "Cannot extend an unknown or inconsistent project end.");
  const tick = integer(target, 1, 380000000),
    value = BigInt(tick) << 32n;
  insist(value > old.end, "Only a later project end may be requested.");
  for (const offset of [380, 1080]) old.p.writeBigUInt64LE(value + (BigInt(origin) << 32n), offset);
  old.seq.writeBigUInt64LE(value, 56);
  insist(mirrors(m)?.end === value, "Project end readback failed.");
}

// Validate the whole saved route. A bus number alone is not an identity.
export function auditRoutes(m: Score) {
  const aux = returns(m);
  let main: Track | undefined;
  try {
    main = bus(m);
  } catch {
    /* Preserve the missing-output warning. */
  }
  const out = main?.strip.p.subarray(-48, -32);
  const channels = [...m.tracks, ...aux.filter((u) => !m.tracks.some((t) => t.strip === u.strip))];
  const issues: { track: string; name: string; reason: string }[] = [];
  const validStacks: string[] = [];
  const feed = (t: Track, n: number) => {
    const hits = aux.filter((u) => u.strip.p.readInt16LE(94) === n);
    const b = m.rs.filter(
      (r) => r.tag === "OCuA" && r.p[4] === 69 && r.key === t.strip.key && r.p.readUInt16LE(6) === n - 1,
    );
    if (
      n <= 0 ||
      hits.length !== 1 ||
      b.length !== 1 ||
      !hits[0].strip.p.subarray(-16).equals(b[0].p.subarray(-48, -32))
    )
      return;
    return hits[0];
  };
  let parent: Track | undefined;
  const edges = new Map<number, Set<number>>();
  for (const t of channels) {
    const problems = new Set<string>();
    const links = new Set<number>();
    edges.set(t.slot, links);
    const depth = t.row ? t.rowRecord.p.readUInt16LE(14) : 0;
    if (!depth) parent = t.kind === "stack" ? t : undefined;
    const n = t.strip.p.readInt16LE(92),
      dest = t.strip.p.subarray(-32, -16);
    if (n === 0) {
      if (depth || !out || !dest.equals(out)) problems.add("output_identity");
    } else {
      const target = feed(t, n);
      if (!target || !dest.equals(target.strip.p.subarray(-16))) problems.add("missing_or_ambiguous_bus");
      else {
        links.add(target.slot);
        if (
          depth === 1 &&
          parent?.slot === target.slot &&
          target.strip.p.readInt16LE(92) === 0 &&
          out &&
          target.strip.p.subarray(-32, -16).equals(out)
        )
          validStacks.push(t.id);
        else if (depth || m.tracks.some((x) => x.kind === "stack" && x.slot === target.slot))
          problems.add("stack_parent_mismatch");
      }
    }
    for (const send of t.plugins.filter((r) => r.p[4] === 0 && r.p.length === 76)) {
      const target = feed(t, send.p[20] - 1);
      if (!target || !send.p.subarray(60).equals(target.strip.p.subarray(-16))) problems.add("send_identity");
      else links.add(target.slot);
    }
    for (const reason of problems) issues.push({ name: t.name, track: t.id, reason });
  }
  const complete = new Set<number>();
  function cyclic(slot: number, stack: Set<number>): boolean {
    if (stack.has(slot)) return true;
    if (complete.has(slot)) return false;
    stack.add(slot);
    for (const next of edges.get(slot) ?? []) if (cyclic(next, stack)) return true;
    stack.delete(slot);
    complete.add(slot);
    return false;
  }
  for (const t of channels)
    if (cyclic(t.slot, new Set())) issues.push({ track: t.id, name: t.name, reason: "feedback_cycle" });
  if (main && main.strip.p.readInt16LE(92) !== -1)
    issues.push({ track: main.id, name: main.name, reason: "stereo_out" });
  return { issues, verifiedStackChildren: validStacks.length };
}
