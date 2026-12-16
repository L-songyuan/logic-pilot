import { body, endWord, integer, origin } from "./score-events.ts";
import { type Score, unique } from "./score-format.ts";
import { insist, nameOf } from "./local.ts";
import type { Args } from "./catalog.ts";
function ordered<T extends { tick: number }>(entries: T[], initial = true) {
  insist(
    Array.isArray(entries) && entries.length <= 1024 && (!initial || entries[0]?.tick === 0),
    "Start at tick zero.",
  );
  entries.forEach((x, i) =>
    insist(integer(x.tick) >= 0 && (!i || entries[i - 1].tick < x.tick), "Use strictly increasing ticks."),
  );
  return entries;
}
function meterData(m: Score) {
  const data = body(m.find("qSvE", 0, 1).p);
  insist(
    data.length >= 80 && (data.length - 80) % 48 === 0 && data[0] === 48 && data[48] === 50,
    "Unsupported signature/key layout.",
  );
  return ordered(
    Array.from({ length: 1 + (data.length - 80) / 48 }, (_, i) => {
      const offset = i ? 80 + (i - 1) * 48 : 0;
      insist(data.readUInt32LE(offset) === 48, "Cannot replace interleaved key changes.");
      return {
        tick: i ? data.readUInt32LE(offset + 4) - origin : 0,
        numerator: integer(data[offset + 12], 1, 64),
        denominator: 2 ** integer(data[offset + 11], 0, 6),
      };
    }),
  );
}
function tempoData(m: Score) {
  const data = body(m.find("qSvE", 0, 3).p, 32);
  return ordered(
    Array.from({ length: data.length / 32 }, (_, i) => {
      const offset = i * 32;
      insist(data.readUInt32LE(offset) === 96, "Unsupported tempo shape.");
      return { tick: data.readUInt32LE(offset + 4) - origin, bpm: data.readUInt32LE(offset + 16) / 10000 };
    }),
  );
}
function markerName(m: Score, key: number) {
  const text = m.rs
    .find((r) => r.tag === "qSxT" && r.key === key)
    ?.p.subarray(98)
    .toString("latin1");
  const name = text?.match(/\\cf\d+ ([^{}]*)\}\s*\0?$/)?.[1];
  return name
    ?.replace(/\\u(-?\d+)[?]/g, (_, s) => String.fromCharCode(Number(s) & 65535))
    .replace(/\\'([0-9a-f]{2})/gi, (_, s) => String.fromCharCode(parseInt(s, 16)));
}
export function readMaps(m: Score) {
  const tempos = tempoData(m),
    meters = meterData(m);
  const track = m.rs.find((r) => r.tag === "qSvE" && r.role === 22 && r.key === 4);
  const data = track ? body(track.p, 48) : Buffer.alloc(0);
  const markers = Array.from({ length: data.length / 48 }, (_, i) => {
    const at = i * 48;
    insist(data[at] === 18, "Unsupported marker type.");
    return { tick: data.readUInt32LE(at + 4) - origin, name: markerName(m, data.readUInt32LE(at + 16)) };
  });
  return { tempos, meters, markers };
}
type Maps = ReturnType<typeof readMaps>;
export function writeMaps(m: Score, a: Args) {
  const current = readMaps(m),
    input = a as Partial<Maps>;
  if (input.tempos) {
    const r = m.find("qSvE", 0, 3),
      first = current.tempos[0],
      list = ordered(input.tempos);
    const old = Math.round(first.bpm * 10000),
      next = Math.round(list[0].bpm * 10000);
    if (old !== next)
      for (const fileOffset of [170, 258, 958]) {
        const offset = fileOffset - 60;
        insist(m.rs[0].p.readUInt32LE(offset) === old, "Initial tempo mirrors differ. Keep initial tempo.");
        m.rs[0].p.writeUInt32LE(next, offset);
      }
    let seconds = 0;
    const events = list.map(({ tick, bpm }, i) => {
      insist(
        bpm >= 5 && bpm <= 990 && Math.round(bpm * 10000) / 10000 === bpm,
        "BPM 5–990 with up to 4 decimals.",
      );
      const e = Buffer.alloc(32);
      e[0] = 96;
      e.writeUInt32LE(tick + origin, 4);
      e[12] = 127;
      e[15] = i ? 1 : 0;
      e.writeUInt32LE(Math.round(bpm * 10000), 16);
      e.writeUInt32LE(0x88400000, 20);
      if (i) seconds += (((tick - list[i - 1].tick) / 960) * 60) / list[i - 1].bpm;
      e.writeUInt32LE(7200000 + Math.round(2000 * seconds), 24);
      return e;
    });
    r.p = Buffer.concat([...events, endWord]);
  }
  if (input.meters) {
    const list = ordered(input.meters),
      r = m.find("qSvE", 0, 1);
    const events = list.map(({ tick, numerator, denominator }, i) => {
      const prev = list[i - 1];
      insist(
        !i || (tick - prev.tick) % ((prev.numerator * 3840) / prev.denominator) === 0,
        "Meter change off bar boundary.",
      );
      const e = i ? Buffer.alloc(48) : Buffer.from(r.p.subarray(0, 80));
      e[11] = integer(Math.log2(denominator), 0, 6);
      e[12] = integer(numerator, 1, 64);
      e[15] = i === list.length - 1 ? 128 : 0;
      if (i) {
        e[0] = 48;
        e.writeUInt32LE(tick + origin, 4);
        e[16] = 48;
        e[23] = 136;
        e.writeUInt32LE(2 * i - 1, 24);
        e.writeUInt32LE(tick + origin, 28);
        e[39] = 136;
      }
      return e;
    });
    r.p = Buffer.concat([...events, endWord]);
  }
  if (input.markers) {
    const list = ordered(input.markers, false),
      r = m.find("qSvE", 4, 22);
    const meta = unique(
      m.rs.filter((v) => v.tag === "qSxT" && v.key === 0),
      "marker metadata",
    );
    const names = m.rs.filter((v) => v.tag === "qSxT" && v.key !== 0);
    insist(
      names.length === current.markers.length &&
        names.every(
          (n, i) =>
            n.key === 4 * (i + 1) && n.p.readUInt32LE(16) === 98 && n.p.toString("ascii", 98, 103) === "{\\rtf",
        ),
      "Unknown text record. Preserve markers.",
    );
    const events = list.map(({ tick }, i) => {
      const e = Buffer.alloc(48);
      e[0] = 18;
      e.writeUInt32LE(origin + tick, 4);
      e.writeUInt32LE((i + 1) * 4, 16);
      e[23] = 136;
      e[28] = 1;
      e[39] = 136;
      return e;
    });
    const labels = list.map(({ name }, i) => {
      const text = nameOf(name, 128)
        .split("")
        .map((c) => {
          const u = c.charCodeAt(0);
          return u < 127 && !["{", "}"].includes(c) ? c : "\\u" + (u > 32767 ? u - 65536 : u) + "?";
        })
        .join("");
      const content = Buffer.from(
        "{\\rtf1\\ansi\\uc1{\\fonttbl{\\f0 Helvetica;}}{\\colortbl;\\red0\\green0\\blue0;}\\f0\\fs24 \\cf1 " +
          text +
          "}",
        "ascii",
      );
      const key = (i + 1) * 4,
        header = Buffer.from(meta.header);
      header.writeUInt16LE(key, 10);
      const p = Buffer.alloc(98 + content.length);
      p.writeUInt32LE(p.length);
      p.writeUInt32LE(98, 16);
      p.writeUInt32LE(p.length, 20);
      p[24] = 19;
      p.set([27, 27, 47, 47, 82, 82], 28);
      content.copy(p, 98);
      return { ...meta, key, header, p };
    });
    for (const n of names) m.rs.splice(m.rs.indexOf(n), 1);
    m.rs.splice(m.rs.indexOf(meta) + 1, 0, ...labels);
    r.p = Buffer.concat([...events, endWord]);
  }
  return readMaps(m);
}
