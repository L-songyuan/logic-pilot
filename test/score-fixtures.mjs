// Synthetic records for parser tests only. Never present this fixture to a DAW.
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { writeEvents, endWord } from "../src/score-events.ts";
export const track = "11111111111111111111111111111111";
export function note(tick = 0, pitch = 60) {
  return { type: "note", tick, pitch, velocity: 48, duration: 240, channel: 1 };
}
export function fixture() {
  const root = Buffer.alloc(24);
  root.writeUInt32LE(0xabc04723);
  root.writeUInt16LE(2514, 4);
  const rs = [];
  function rec(tag, role, key, size, serial = 0, slot = 0) {
    const h = Buffer.alloc(36);
    h.write(tag);
    h.writeUInt16LE(role, 6);
    h.writeUInt16LE(key, 10);
    h.writeUInt16LE(serial, 14);
    h.writeUInt16LE(slot, 18);
    h.writeUInt32LE(size, 28);
    const p = Buffer.alloc(size);
    rs.push(h, p);
    return p;
  }
  function seq(k, n, size = 3840) {
    const b = Buffer.from(n),
      nameSize = b.length + (b.length % 2);
    const p = rec("qeSM", 23, k, 18 + nameSize + 279);
    p.writeUInt16LE(b.length, 16);
    b.copy(p, 18);
    p.writeUInt32LE(k, 8);
    p.writeUInt32LE(size, nameSize + 78);
    p.writeUInt32LE(88, 18 + nameSize + 204);
    p.writeInt16LE(-1, 18 + nameSize + 212);
    if (k === 4) p.writeUInt32LE(120, 18 + nameSize + 10);
    rec("karT", 23, k, 0, 0, 65535);
  }
  function events(k, bytes) {
    bytes.copy(rec("qSvE", 23, k, bytes.length, k));
  }
  function placement(key) {
    let b = Buffer.alloc(80);
    b[0] = 32;
    b.writeUInt32LE(34560, 4);
    b.writeUInt32LE(key, 8);
    b.writeUInt32LE(88, 16);
    b[20] = 1;
    b[23] = 137;
    b.writeUInt32LE(key, 32);
    b.writeUInt32LE(0x3fffffff, 28);
    return Buffer.concat([b, endWord]);
  }
  const song = rec("gnoS", 0, 0, 1100);
  for (let off of [170, 258, 958]) song.writeUInt32LE(1200000, off - 60);
  const tempo = rec("qSvE", 3, 0, 48);
  tempo[0] = 96;
  tempo.writeUInt32LE(38400, 4);
  tempo.writeUInt32LE(1200000, 16);
  endWord.copy(tempo, 32);
  const meter = rec("qSvE", 1, 0, 96);
  meter[0] = 48;
  meter[11] = 2;
  meter[12] = 4;
  meter[48] = 50;
  endWord.copy(meter, 80);
  endWord.copy(rec("qSvE", 22, 4, 16));
  rec("qSxT", 32, 0, 99);
  const channel = rec("ivnE", 20, 88, 467);
  channel.writeUInt32LE(88, 16);
  channel.writeUInt16LE(4, 158);
  channel.write("Keys", 160);
  channel.subarray(-16).fill(41);
  const strip = rec("OCuA", 14, 36, 265, 3);
  strip[4] = 67;
  strip[26] = 16;
  strip[85] = strip[119] = 90;
  strip[89] = 64;
  strip.subarray(-48, -32).fill(41);
  seq(4, "Arrangement");
  const r = rec("karT", 23, 4, 58);
  r[0] = 1;
  r.writeUInt32LE(88, 8);
  r.fill(17, 24, 40);
  const master = rec("karT", 23, 4, 58, 0, 1);
  master[0] = 3;
  master.writeUInt32LE(80, 8);
  events(4, placement(24));
  events(8, placement(28));
  seq(24, "Seed");
  events(24, writeEvents([{ event: note() }]));
  seq(28, "*Automation", 7680000);
  events(28, endWord);
  rec("ZZZZ", 77, 0, 12).write("opaque words");
  const data = Buffer.concat([root, ...rs]);
  data.writeUInt32LE(data.length - 24, 16);
  return data;
}
export function saveFixture(dir) {
  const source = join(dir, "Source.logicx"),
    base = join(source, "Alternatives", "000");
  mkdirSync(base, { recursive: true });
  mkdirSync(join(source, "Resources"));
  const xml = (d) =>
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' + d + "</dict></plist>";
  writeFileSync(
    join(base, "MetaData.plist"),
    xml(
      "<key>AudioFiles</key><array/><key>SampleRate</key><integer>48000</integer><key>NumberOfTracks</key><integer>1</integer><key>BeatsPerMinute</key><integer>120</integer><key>SongSignatureNumerator</key><integer>4</integer><key>SongSignatureDenominator</key><integer>4</integer>",
    ),
  );
  writeFileSync(join(source, "Resources", "ProjectInformation.plist"), xml("<key>VariantNames</key><dict/>"));
  writeFileSync(join(base, "ProjectData"), fixture());
  return source;
}
