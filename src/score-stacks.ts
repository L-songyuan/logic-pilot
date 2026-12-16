import { type Args } from "./catalog.ts";
import { insist, nameOf, sha, stable } from "./local.ts";
import { type Track, type Score, insertIndex, unique, sequence, compressorKey } from "./score-format.ts";
import { returns, selectTrack, bus } from "./score-plugins.ts";
import { adjustTableSize } from "./score-channels.ts";

function relocate(m: Score) {
  const master = unique(
    m.rs.filter((r) => r.tag === "karT" && r.role === 23 && r.key === 4 && r.p[0] === 3),
    "master row",
  );
  master.header.writeUInt16LE(m.tracks.length, 18);
  m.tracks.forEach((t, i) => {
    t.row = i + 1;
    t.rowRecord.header.writeUInt16LE(i, 18);
  });
  for (const c of m.clips) {
    c.placement.writeUInt16LE(c.track.row, 20);
    if (c.seq) sequence(c.seq).rest.writeInt16LE(-c.track.row, 212);
  }
}
export function stackEdit(m: Score, a: Args) {
  const toStack = a.op === "summingStack";
  const active = selectTrack(m, a.track);
  const members = (a.members as string[]).map((id) => selectTrack(m, id));
  const n = members[0].row - 1;
  insist(
    members.length >= 2 &&
      members.length <= 32 &&
      m.tracks.length < 254 &&
      m.tracks.every(
        (t, i) =>
          t.row === i + 1 &&
          t.kind !== "other" &&
          t.rowRecord.p.length === 58 &&
          t.rowRecord.p.readUInt16LE(14) <= 1,
      ),
    "Use an unambiguous single-level arrangement.",
  );
  insist(
    members.every(
      (t, i) =>
        t === m.tracks[n + i] &&
        ["instrument", "audio"].includes(t.kind) &&
        t.rowRecord.p.readUInt16LE(14) === (toStack ? 0 : 1) &&
        m.tracks.filter((r) => r.slot === t.slot).length === 1,
    ),
    "List all independent consecutive child tracks in order.",
  );
  const target = unique(
    returns(m).filter((r) => r.slot === active.slot),
    "stereo return",
  );
  const b = target.strip.p.readInt16LE(94);
  insist(
    b > 0 &&
      b < 255 &&
      target.strip.p.readInt16LE(92) === 0 &&
      target.name === nameOf(a.name) &&
      returns(m).filter((u) => u.strip.p.readInt16LE(94) === b).length === 1 &&
      !m.rs.some(
        (r) => r.tag === "UCuA" && ((r.p[4] === 0 && r.p[20] === b + 1) || compressorKey(r)?.bus === b),
      ),
    "Require a uniquely named, dedicated summing bus with no sends or sidechains.",
  );
  const master = bus(m);
  const outputID = master.strip.p.subarray(-48, -32);
  const busID = target.strip.p.subarray(-16);
  insist(
    members.every(
      (t) =>
        t.strip.p.readInt16LE(92) === (toStack ? 0 : b) &&
        t.strip.p.subarray(-32, -16).equals(toStack ? outputID : busID),
    ) && !m.tracks.some((t) => !members.includes(t) && t.strip.p.readInt16LE(92) === b),
    "Ambiguous destination or nested routing.",
  );
  let parent: Track;
  if (toStack) {
    insist(active.kind === "aux" && !m.tracks.some((t) => t.slot === target.slot), "Choose an unused return.");
    const donor = members[0].rowRecord;
    const row = { ...donor, p: Buffer.from(donor.p), header: Buffer.from(donor.header) };
    row.p.writeUInt32LE(target.slot, 8);
    const uid = Buffer.from(sha(stable(["stack", target.id, members.map((x) => x.id)])).slice(0, 32), "hex");
    uid[6] = 64 | (uid[6] & 15);
    uid[8] = 128 | (uid[8] & 63);
    uid.copy(row.p, 24);
    row.p[2] = 0;
    row.p[40] = 64;
    row.p[43] = 0;
    parent = { ...target, kind: "stack", rowRecord: row, id: uid.toString("hex"), row: n + 1 };
    adjustTableSize(m, 4, m.tracks.length + 1, 1);
    m.rs.splice(m.rs.indexOf(donor), 0, row);
    m.tracks.splice(n, 0, parent);
  } else {
    parent = active;
    insist(
      parent.kind === "stack" &&
        parent === m.tracks[n - 1] &&
        !m.tracks[n + members.length]?.rowRecord.p.readUInt16LE(14) &&
        !m.clips.some((c) => c.track === parent) &&
        !(parent.rowRecord.p[2] & 1),
      "Choose an unselected, clip-free parent and its complete direct children.",
    );
    adjustTableSize(m, 4, m.tracks.length + 1, -1);
    m.rs.splice(m.rs.indexOf(parent.rowRecord), 1);
    m.tracks.splice(n - 1, 1);
  }
  for (const t of members) {
    t.rowRecord.p.writeUInt16LE(toStack ? 1 : 0, 14);
    t.strip.p.writeInt16LE(toStack ? b : 0, 92);
    (toStack ? busID : outputID).copy(t.strip.p, t.strip.p.length - 32);
  }
  relocate(m);
  return { parent: parent.id, return: target.id, members: members.map((t) => t.id), bus: b };
}
