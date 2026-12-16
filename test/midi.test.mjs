import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeMidi } from "midi-file";
import { compose, pitchNumber, midi, parseStrict, summarize, transform } from "../src/midi.ts";
import { validate } from "../src/catalog.ts";

const tmp = await mkdtemp(join(tmpdir(), "logic-pilot-midi-"));
after(() => rm(tmp, { recursive: true, force: true }));
const fixture = JSON.parse(await readFile(new URL("../examples/pilot.mid.json", import.meta.url)));
const one = () => ({
  action: "compose",
  tracks: [{ name: "一号", notes: [{ pitch: "C4", start: 0, duration: 1 }] }],
});
const encode = (data) => Buffer.from(writeMidi(data));
test("scientific pitch names and boundaries", () => {
  for (const [n, v] of [
    ["C-1", 0],
    ["C4", 60],
    ["B#3", 60],
    ["Eb4", 63],
    ["F♯4", 66],
    ["G9", 127],
    [41, 41],
  ])
    assert.equal(pitchNumber(n), v);
  for (const v of ["C-5", "B9", "X4", "C#4x", 128, -5, 60.2]) assert.throws(() => pitchNumber(v));
});
test("example song round trip: tempos, markers, notes, CC, track lengths", () => {
  const summary = summarize(parseStrict(encode(compose(fixture))));
  assert.equal(summary.ppq, 960);
  assert.equal(summary.totalNotes, 20);
  assert.equal(summary.tracks.length, 3);
  assert.deepEqual(
    summary.tracks.slice(1).map((t) => [t.name, t.notes, t.length]),
    [
      ["Pilot Glass", 16, 16],
      ["Pilot Floor", 4, 16],
    ],
  );
  assert.deepEqual(
    summary.metadata.filter((e) => e.type === "marker").map((e) => e.text),
    ["Opening", "Answer"],
  );
  assert.equal(summary.metadata.find((e) => e.type === "setTempo").bpm, 96);
  assert.equal(summary.channelEvents.filter((e) => e.type === "controller").length, 2);
});
test("Unicode, tempo map, non-default meter, signed bend and minor key", () => {
  const song = one();
  song.tracks[0].name = "箫 · 晚风 🎵";
  song.key = -2;
  song.minor = true;
  song.markers = [{ beat: 0, name: "引子" }];
  song.tempos = [
    { beat: 0, bpm: 90 },
    { beat: 3, bpm: 110 },
  ];
  song.meters = [{ beat: 0, numerator: 6, denominator: 8 }];
  song.tracks[0].bends = [
    { beat: 0, value: -8192 },
    { beat: 0.5, value: 8191 },
  ];
  const x = summarize(parseStrict(encode(compose(song))));
  assert.equal(x.tracks[1].name, song.tracks[0].name);
  assert.deepEqual(
    x.metadata.filter((e) => e.type === "setTempo").map((e) => Math.round(e.bpm)),
    [90, 110],
  );
  assert.equal(x.metadata.find((e) => e.type === "keySignature").key, -2);
  assert.equal(x.metadata.find((e) => e.type === "timeSignature").denominator, 8);
  assert.equal(x.metadata.find((e) => e.type === "marker").text, "引子");
  assert.deepEqual(
    x.channelEvents.map((x) => x.value),
    [-8192, 8191],
  );
});
test("adjacent equal pitches are valid, overlap on one channel fails", () => {
  const song = one();
  song.tracks[0].notes.push({ pitch: 60, start: 1, duration: 1 });
  assert.equal(summarize(compose(song)).totalNotes, 2);
  song.tracks[0].notes[1].start = 0.7;
  assert.throws(() => compose(song), /overlap/);
  song.tracks[0].notes[1].channel = 2;
  assert.equal(summarize(compose(song)).totalNotes, 2);
});
test("do not allow nonpositive or unrepresentable note length", () => {
  const song = one();
  song.tracks[0].notes[0].duration = 0.00001;
  assert.throws(() => compose(song), /shorter/);
  song.tracks[0].notes[0].duration = 0;
  assert.ok(validate("logic_midi", song));
});
test("transform only updates intended part and preserves control events", () => {
  const original = compose(fixture);
  const moved = transform(original, {
    trackIndex: 2,
    transpose: 3,
    velocityScale: 1.2,
    durationScale: 0.5,
    offsetBeats: 0.25,
  });
  const before = summarize(original),
    after = summarize(parseStrict(encode(moved)));
  assert.equal(after.notes[0].pitch, before.notes[0].pitch + 3);
  assert.equal(after.notes[0].duration, before.notes[0].duration * 0.5);
  assert.equal(after.notes[0].velocity, 60);
  assert.equal(after.notes[0].start, 0.25);
  assert.deepEqual(after.notes.slice(-4), before.notes.slice(-4));
  assert.deepEqual(after.channelEvents, before.channelEvents);
  assert.deepEqual(after.metadata, before.metadata);
  assert.throws(() => transform(original, { transpose: -80 }), /Pitch/);
  assert.throws(() => transform(original, { trackIndex: 1, transpose: 1 }), /No notes/);
  assert.throws(() => transform(original, { offsetBeats: -1 }), /Invalid timeline/);
});
test("quantization strength and swing operate on odd grid steps", () => {
  const song = one();
  song.tracks[0].notes[0].start = 0.48;
  const x = compose(song);
  assert.equal(summarize(transform(x, { grid: 0.5, swing: 0.25 })).notes[0].start, 0.625);
  assert.equal(
    summarize(transform(x, { grid: 0.5, swing: 0.25, strength: 0 })).notes[0].start,
    summarize(x).notes[0].start,
  );
});
test("file writes are exclusive even across concurrent requests", async () => {
  const song = one();
  song.output = join(tmp, "中文 track.mid");
  const r = await Promise.all([midi(song), midi(song)]);
  assert.deepEqual(r.map((x) => x.status).sort(), ["refused", "verified"]);
  const bytes = await readFile(song.output);
  const invalid = await midi({ ...song, bpm: 40 });
  assert.equal(invalid.status, "refused");
  assert.deepEqual(await readFile(song.output), bytes);
  const check = await midi({ action: "read", path: song.output });
  assert.equal(check.totalNotes, 1);
  assert.equal(check.tracks[1].name, "一号");
});
test("never write inside a Logic package even via an alias directory", async () => {
  const dir = join(tmp, "test.LogicX");
  await mkdir(dir);
  const alias = join(tmp, "shortcut");
  await symlink(dir, alias);
  for (const d of [dir, alias]) {
    const r = await midi({ ...one(), output: join(d, "hidden.mid") });
    assert.equal(r.status, "refused");
    assert.match(r.message, /outside/);
  }
});
test("reject invalid file paths and truncated or malformed SMF bytes", async () => {
  for (const path of ["relative.mid", join(tmp, "unknown.m4a")])
    assert.equal((await midi({ action: "read", path })).status, "refused");
  const b = encode(compose(one()));
  for (const n of [0, 1, 6, 14, b.length - 1]) assert.throws(() => parseStrict(b.subarray(0, n)));
  const bad = Buffer.from(b);
  bad.writeUInt32BE(0xffffffff, 18);
  assert.throws(() => parseStrict(bad));
  const vlq = Buffer.from(b);
  vlq.fill(0x80, 22, 26);
  assert.throws(() => parseStrict(vlq));
  const d = join(tmp, "bad.mid");
  await writeFile(d, bad);
  assert.equal((await midi({ action: "read", path: d })).status, "refused");
});
test("read real format 0 running status and velocity-zero releases", () => {
  const bytes = Buffer.from("4d546864000000060000000101e04d54726b0000000c00903c6083603c0000ff2f00", "hex");
  const x = summarize(parseStrict(bytes));
  assert.equal(x.format, 0);
  assert.equal(x.totalNotes, 1);
  assert.equal(x.notes[0].durationTicks, 480);
});
test("100 generated note sequences preserve all starts, velocities and pitches", () => {
  let seed = 8933;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 100; i++) {
    const song = one();
    song.ppq = 480;
    song.tracks[0].notes = Array.from({ length: 24 }, (_, j) => ({
      pitch: Math.floor(rand() * 128),
      velocity: Math.floor(rand() * 127) + 1,
      start: j / 4,
      duration: (1 + Math.floor(rand() * 120)) / 480,
    }));
    const out = summarize(parseStrict(encode(compose(song))));
    assert.equal(out.totalNotes, 24);
    assert.deepEqual(
      out.notes.map((x) => [x.pitch, x.startTick, x.durationTicks, x.velocity]),
      song.tracks[0].notes.map((x) => [
        x.pitch,
        Math.round(x.start * 480),
        Math.round(x.duration * 480),
        x.velocity,
      ]),
    );
  }
});
