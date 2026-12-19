// Independent channels in a flat Logic 13 project. Keep strip serial numbers,
// environment pointers, automation holders and arrange lanes separate.
import { allocateSequence } from "./score-safety.ts";
import { type Args } from "./catalog.ts";
import { insist, nameOf, sha, stable } from "./local.ts";
import {
  type Track,
  type Score,
  type RecordData,
  readLabel,
  rename,
  unique,
  sequence,
  serial,
  insertIndex,
  placements,
  effectName,
} from "./score-format.ts";
import { endWord, integer } from "./score-events.ts";
import { lanes } from "./score-automation.ts";
import { returns } from "./score-plugins.ts";

function copy(r: RecordData, key = r.key) {
  const header = Buffer.from(r.header);
  header.writeUInt16LE(key, 10);
  return { ...r, header, key, p: Buffer.from(r.p) };
}
function uuid(data: string) {
  // Use the UUID layout of the environment registry. Generating an arbitrary
  // version-4 ID may detach a channel on the first Logic save.
  const id = Buffer.from(sha(data).slice(0, 32), "hex");
  id[6] = 16 | (id[6] & 15);
  id[8] = 128 | (id[8] & 63);
  return id;
}
const uuidOf = (s: RecordData) => s.p.subarray(-48, -32);
// qeSM stores the logical table size as 60 bytes per karT row, including
// the master. The serialized row payload itself is only 58 bytes.
export function adjustTableSize(m: Score, key: 4 | 8, prior: number, delta: number) {
  const root = sequence(m.find("qeSM", key)).rest;
  insist(root.length === 279 && root.readUInt32LE(10) === prior * 60, "Unsupported track table size.");
  root.writeUInt32LE((prior + delta) * 60, 10);
}
function linkID(env: RecordData) {
  const tail = readLabel(env.p, 158).rest;
  insist(tail.length === 303, "Unsupported environment channel reference.");
  return tail;
}
function setNumber(r: RecordData, n: number) {
  const kind = r.p[4] === 64 ? "Audio" : r.p[4] === 66 ? "Aux" : "Inst";
  const label = kind + " " + (n + 1);
  insist(
    n >= 0 && n < 254 && r.p[60] === 32 && r.p.toString("ascii", 61, 61 + kind.length) === kind,
    "Unsupported channel number.",
  );
  r.p.writeUInt16LE(n, 6);
  r.p.fill(0, 61, 73);
  r.p.write(label, 61, "ascii");
}
function allocate(m: Score, t: Track) {
  const group = t.strip.key,
    kind = t.strip.p[4];
  const engine = unique(
    m.rs.filter((r) => r.tag === "nCuA" && r.key === group),
    "audio engine",
  );
  const all = m.rs.filter((r) => r.tag === "OCuA" && r.key === group);
  const peers = all.filter((r) => r.p[4] === kind);
  const countAt = 28 + (kind - 64) * 2;
  insist(
    engine.p.length === 128 + 4 * all.length &&
      engine.p.readUInt16LE(26) === all.length - 1 &&
      all.every((r, i) => serial(r) === i) &&
      peers.length === engine.p.readUInt16LE(countAt) &&
      peers.every((r, i) => r.p.readUInt16LE(6) === i) &&
      all.length < 4096,
    "Unsupported channel inventory.",
  );
  const envs = m.rs.filter((x) => x.tag === "ivnE" && x.p[0] === 32 && x.p.length > 460);
  const unused = peers.find(
    (r) =>
      r.p.length === 201 &&
      r.p.readUInt16LE(26) === 0 &&
      r.p.readInt16LE(94) === -1 &&
      !envs.some((e) => uuidOf(r).equals(e.p.subarray(-16))) &&
      !m.rs.some((x) => x.tag === "UCuA" && x.key === group && serial(x) === serial(r)),
  );
  if (unused) return { at: serial(unused), number: unused.p.readUInt16LE(6), unused };
  // Instrument/Audio pools reserve their final strip for the click or preview.
  // Grow just before that channel. Remap every following referenced channel.
  const last = peers.at(-1)!;
  const reserved = envs.find((r) => r.p.subarray(-16).equals(uuidOf(last)));
  if (kind !== 66)
    insist(
      reserved && /^(Click|Preview)$/i.test(readLabel(reserved.p, 158).value),
      "No verified channel expansion point.",
    );
  const at = serial(last) + (kind === 66 ? 1 : 0),
    number = peers.length - (kind === 66 ? 0 : 1);
  insist(number >= 0 && number < 253 && all[at], "Unsupported pool boundary.");
  for (const env of envs) {
    const tail = linkID(env),
      index = tail.readUInt16LE(0) - 1;
    if (index >= at && all[index] && uuidOf(all[index]).equals(env.p.subarray(-16)))
      tail.writeUInt16LE(index + 2, 0);
  }
  for (const x of m.rs)
    if (x.key === group && ["OCuA", "UCuA"].includes(x.tag) && serial(x) >= at) {
      insist(serial(x) < all.length, "Unexpected device channel.");
      x.header.writeUInt16LE(serial(x) + 1, 14);
    }
  if (kind !== 66) setNumber(last, number + 1);
  engine.p.writeUInt16LE(all.length, 26);
  engine.p.writeUInt16LE(peers.length + 1, countAt);
  const index = 128 + 4 * at;
  engine.p = Buffer.concat([engine.p.subarray(0, index), Buffer.from([1, 0, 0, 0]), engine.p.subarray(index)]);
  return { at, number, following: all[at] };
}
function automation(m: Score, donor: Track, slot: number, seed: string, copyCurve: boolean) {
  const old = m.automation(donor),
    holder = m.find("qSvE", 8);
  const rows = m.rs.filter((r) => r.tag === "karT" && r.role === 23 && r.key === 8 && r.p.length);
  const entry = unique(
    rows.filter((r) => r.p.readUInt32LE(8) === donor.slot),
    "automation row",
  );
  insist(
    rows.length < 255 && rows.every((r, i) => insertIndex(r) === i && r.p.length === 58),
    "Unsupported automation table.",
  );
  // The automation table is sorted by channel kind (audio, instrument,
  // returns, output), independent of the order on the Tracks page.
  // Placing the new row at the end can redirect points to the master.
  const destinationEnv = unique(
    m.rs.filter((r) => r.tag === "ivnE" && r.key === slot),
    "new channel environment",
  );
  const newSerial = linkID(destinationEnv).readUInt16LE(0) - 1;
  const samePool = rows.filter((r) => {
    const env = m.rs.find((x) => x.tag === "ivnE" && x.key === r.p.readUInt32LE(8));
    if (!env || env.p[0] !== 32 || env.p.length <= 460) return false;
    const i = linkID(env).readUInt16LE(0) - 1;
    return (
      i < newSerial &&
      m.rs.some(
        (o) => o.tag === "OCuA" && o.key === donor.strip.key && serial(o) === i && o.p[4] === donor.strip.p[4],
      )
    );
  });
  const next = insertIndex(samePool.at(-1) ?? entry) + 1;
  const row = copy(entry);
  adjustTableSize(m, 8, rows.length, 1);
  row.header.writeUInt16LE(next, 18);
  row.p.writeUInt32LE(slot, 8);
  row.p[2] &= 254;
  uuid(seed + "auto-row").copy(row.p, 24);
  for (const r of rows.slice(next)) r.header.writeUInt16LE(insertIndex(r) + 1, 18);
  for (const p of placements(holder)) {
    const i = p.readUInt16LE(20);
    if (i <= next) continue;
    insist(
      i <= rows.length && rows[i - 1].p.readUInt32LE(8) === p.readUInt32LE(16),
      "Mismatched automation destination.",
    );
    const tail = sequence(m.find("qeSM", p.readUInt32LE(32))).rest;
    insist(tail.readInt16LE(212) === -i, "Mismatched automation index.");
    p.writeUInt16LE(i + 1, 20);
    tail.writeInt16LE(-i - 1, 212);
  }
  m.rs.splice(m.rs.indexOf(rows[next - 1]) + 1, 0, row);
  const source = unique(
    placements(holder).filter((p) => p.readUInt32LE(16) === donor.slot),
    "automation placement",
  );
  const family = m.rs.filter((r) => r.role === 23 && r.key === old.key);
  insist(
    family.length === 3 && family.some((x) => x.tag === "karT" && !x.p.length),
    "Complex channel automation.",
  );
  const { key, tag } = allocateSequence(m);
  const clones = family.map((r) => {
    const v = copy(r, key);
    if (v.tag === "qeSM") {
      v.p.writeUInt32LE(tag, 8);
      const tail = sequence(v).rest;
      tail.writeUInt32LE(slot, 204);
      tail.writeInt16LE(-1 - next, 212);
    } else if (v.tag === "qSvE") {
      v.header.writeUInt16LE(tag, 14);
      if (!copyCurve) v.p = Buffer.from(endWord);
      else lanes(v.p);
    }
    return v;
  });
  m.rs.splice(m.rs.indexOf(family.at(-1)!) + 1, 0, ...clones);
  const place = Buffer.from(source);
  place.writeUInt32LE(slot, 16);
  place.writeUInt16LE(next + 1, 20);
  place.writeUInt32LE(key, 32);
  holder.p = Buffer.concat([holder.p.subarray(0, -16), place, endWord]);
}
export function cloneChannel(m: Score, t: Track, op: Args): Track {
  const aux = op.op === "newReturn";
  const name = nameOf(op.name, 80);
  insist(
    aux ? t.kind === "aux" : ["audio", "instrument"].includes(t.kind),
    "Use an existing channel of the same kind.",
  );
  const count = t.strip.p.readUInt16LE(26);
  insist(
    m.format.version === 2514 && m.tracks.length < 254,
    "Require a Logic 13 layout with room for a new channel.",
  );
  insist(
    m.tracks.every((r, i) => r.row === i + 1 && r.kind !== "other"),
    "Use a flat, contiguous track list.",
  );
  insist(![...m.tracks, ...returns(m)].some((v) => v.name === name), "Duplicate channel name: " + name);
  insist(m.tracks.filter((x) => x.slot === t.slot).length <= 1, "Cannot clone a shared channel.");
  insist(t.strip.p.readInt16LE(92) === 0, "Choose a donor routed directly to Stereo Out.");
  insist(
    (count === 13 || ([12, 14].includes(count) && t.strip.header.readUInt16LE(4) === 7)) &&
      t.strip.p.length === 201 + 4 * count,
    "Unsupported strip layout: " + t.strip.p.length + " bytes, " + count + " slots.",
  );
  if (count === 12 || count === 14) {
    const used = new Set(t.plugins.map(insertIndex));
    insist(
      used.size === t.plugins.length &&
        t.plugins.every((x) => insertIndex(x) < count) &&
        Array.from(
          { length: count },
          (_, i) => t.strip.p.readUInt32LE(132 + i * 4) === Number(used.has(i)),
        ).every(Boolean),
      "Inconsistent " + count + "-slot strip and device registry.",
    );
  }
  insist(
    !op.blank || (!op.copyAutomation && !op.copyRegions),
    "Blank channel cannot copy automation or regions.",
  );
  if (aux) insist(!op.copyRegions, "Returns have no track regions.");
  const envs = m.rs.filter((r) => r.tag === "ivnE");
  const slot = Math.max(...envs.map((x) => x.key)) + 4;
  insist(slot < 65536, "No free environment slot.");
  const seed = stable([slot, name, t.id, m.tracks.map((v) => v.id)]);
  const { at, number, unused, following } = allocate(m, t);
  const env = copy(t.env, slot),
    strip = copy(t.strip);
  strip.header.writeUInt16LE(at, 14);
  setNumber(strip, number);
  const uid = uuid(seed + "strip");
  uid.copy(strip.p, strip.p.length - 48);
  if (t.kind === "instrument") strip.p.writeUInt16LE(number, 128);
  if (t.kind === "audio") {
    // Playback lanes must not inherit an external record input.
    strip.p.writeInt16LE(-1, 94);
    strip.p.fill(0, strip.p.length - 16);
  }
  env.p.writeUInt32LE(slot, 16);
  env.p[80] = 0;
  env.p[45] = 1;
  linkID(env).writeUInt32LE(0, 218);
  linkID(env).writeUInt16LE(at + 1, 0);
  uid.copy(env.p, env.p.length - 16);
  rename(env, 158, name);
  if (aux) {
    const n = integer(op.bus, 1, 254);
    const feed = unique(
      m.rs.filter(
        (x) => x.tag === "OCuA" && x.key === strip.key && x.p[4] === 69 && x.p.readUInt16LE(6) === n - 1,
      ),
      "bus",
    );
    const busID = uuidOf(feed);
    insist(
      !returns(m).some((v) => v.strip.p.readInt16LE(94) === n) &&
        !m.rs.some((v) => v.tag === "UCuA" && v.p[4] === 0 && v.p[20] === n + 1),
      "This bus already has a return or a send.",
    );
    if (busID[0] === 0xee) {
      insist(!m.rs.some((r) => r !== feed && r.p.includes(busID)), "Bus has other consumers.");
      uuid(seed + "bus" + n).copy(busID);
    }
    strip.p.writeUInt16LE(n, 94);
    busID.copy(strip.p, strip.p.length - 16);
  }
  const units: RecordData[] = [];
  for (const old of t.plugins) {
    const idx = insertIndex(old),
      kind = old.p[4];
    insist(
      [0, 1, 2, 5, 7].includes(kind) && idx < count && old.p.length >= 40,
      "Unsupported device in channel.",
    );
    if (op.blank && (kind !== 1 || t.kind !== "instrument" || idx !== 2)) {
      strip.p.writeUInt32LE(0, 132 + idx * 4);
      continue;
    }
    const p = copy(old);
    insist(
      !effectName(p)?.startsWith("Pilot ") && p.p.toString("ascii", 132, 136) !== "liPL",
      "Do not duplicate a Pilot address. Choose a blank strip or an independent source.",
    );
    p.header.writeUInt16LE(at, 14);
    const offset = kind === 0 ? 44 : kind === 1 || kind === 2 ? p.p.length - 20 : p.p.length - 16;
    uuid(seed + "/unit/" + idx).copy(p.p, offset);
    units.push(p);
  }
  const pos = m.rs.indexOf(unused ?? following!);
  insist(pos >= 0, "Missing insertion point.");
  m.rs.splice(pos, unused ? 1 : 0, strip, ...units);
  m.rs.splice(m.rs.indexOf(envs.at(-1)!) + 1, 0, env);
  automation(m, t, slot, seed, op.copyAutomation === true);
  if (aux)
    return unique(
      returns(m).filter((r) => r.slot === slot),
      "new return",
    );
  const master = unique(
    m.rs.filter((r) => r.tag === "karT" && r.role === 23 && r.key === 4 && r.p[0] === 3),
    "master row",
  );
  insist(insertIndex(master) === m.tracks.length, "Unexpected master row.");
  const row = m.tracks.length + 1,
    rowRecord = copy(t.rowRecord),
    trackID = uuid(seed + "row");
  adjustTableSize(m, 4, row, 1);
  rowRecord.header.writeUInt16LE(row - 1, 18);
  rowRecord.p.writeUInt32LE(slot, 8);
  rowRecord.p[2] &= 254;
  rowRecord.p[40] &= 223;
  rowRecord.p[43] &= 191;
  trackID.copy(rowRecord.p, 24);
  master.header.writeUInt16LE(row, 18);
  m.rs.splice(m.rs.indexOf(master), 0, rowRecord);
  const added: Track = {
    name,
    id: trackID.toString("hex"),
    row,
    slot,
    strip,
    env,
    plugins: units,
    kind: t.kind,
    rowRecord,
  };
  m.tracks.push(added);
  return added;
}
