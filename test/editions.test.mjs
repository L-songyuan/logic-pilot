import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { note, fixture, saveFixture } from "./score-fixtures.mjs";
import { editScore } from "../src/score-edit.ts";
import { endWord } from "../src/score-events.ts";
import { curve, patchCurve, lanes, restoreCurve } from "../src/score-automation.ts";
import { pcm24 } from "../src/score-media.ts";
import { vitalProgram, adjustVital } from "../src/score-vital.ts";
import { planNotes, patchNotes } from "../src/note-patch.ts";
import { Engine } from "../src/engine.ts";
import { wave, sine } from "./studio-fixtures.mjs";
const root = mkdtempSync(join(tmpdir(), "LP editions "));
after(() => rmSync(root, { recursive: true, force: true }));
const mac = { skip: process.platform !== "darwin" };
test("compact note rows give identical native bytes and reject ambiguous or out-of-range data", async () => {
  const run = (args) => editScore(fixture(), { edits: [{ op: "replace", region: "m24", ...args }] });
  const desired = [note(), { ...note(600, 55), channel: 2 }];
  const a = await run({ events: desired });
  const rows = [
    [0, 60, 240, 48],
    [600, 55, 240, 48, 2],
  ];
  const b = await run({ noteRows: rows });
  assert.deepEqual(a.bytes, b.bytes);
  assert.deepEqual(a.verification, b.verification);
  for (const r of [
    [[0, 80, 24, 0]],
    [[0, 70, 0, 1]],
    [[0, 60, 48, 60, 17]],
    [[0, 255, 12, 12]],
    [[300, 48, 80]],
  ]) {
    await assert.rejects(run({ noteRows: r }));
  }
  await assert.rejects(run({ events: desired, noteRows: rows }));
});
test("automation node patches preserve unrelated lanes, enforce identity, and restore original curve bytes", () => {
  let data = curve(endWord, {
    parameter: "pan",
    points: [
      { tick: 0, value: 1 },
      { tick: 960, value: -10 },
      { tick: 1920, value: 20 },
      { tick: 2880, value: 0 },
    ],
  });
  data = curve(data, {
    parameter: "volume",
    points: [
      { tick: 0, value: -12 },
      { tick: 960, value: -4 },
    ],
  });
  const get = (bytes, n) => lanes(bytes).find((x) => x.address === n);
  const original = get(data, "0/10");
  const op = {
    parameter: "pan",
    laneDigest: original.digest,
    nodes: [
      { tick: 960, remove: true },
      { tick: 1920, toTick: 1680, value: 22 },
      { insert: true, tick: 2400, value: 12 },
    ],
  };
  const result = patchCurve(data, op);
  assert.deepEqual(
    get(result, "0/10").points.map((x) => [x.tick, x.value]),
    [
      [0, 1],
      [1680, 22],
      [2400, 12],
      [2880, 0],
    ],
  );
  assert.deepEqual(get(result, "0/7"), get(data, "0/7"));
  assert.deepEqual(get(restoreCurve(result, data, op), "0/10"), original);
  assert.throws(() => patchCurve(result, op));
  for (const nodes of [
    [{ tick: 960, toTick: 1920 }],
    [
      { tick: 960, value: 2 },
      { tick: 960, remove: true },
    ],
    [{ insert: true, tick: 0, value: 1 }],
    [{ tick: 5, value: 1 }],
    [{ tick: 0, remove: true }],
    [{ tick: 960, value: 5, expected: 7 }],
  ]) {
    assert.throws(() => patchCurve(data, { ...op, nodes }));
  }
});
test("WAV conversion preserves 16-bit samples, channel count, and fails on invalid source data", () => {
  for (const channels of [1, 2]) {
    const file = readFileSync(wave(root, "ch" + channels, 0.6, (t, c) => sine(210 + 110 * c)(t), { channels }));
    const out = pcm24(file, 48000);
    assert.equal(out.frames, 28800);
    for (let i = 0; i < out.frames; i += 113)
      for (let c = 0; c < 2; c++) {
        assert.equal(
          out.data.readIntLE(44 + 6 * i + 3 * c, 3),
          file.readInt16LE(44 + 2 * i * channels + 2 * (c % channels)) * 256,
        );
      }
    assert.deepEqual(pcm24(out.data, 48000).data, out.data);
    assert.throws(() => pcm24(file, 44100));
    assert.throws(() => pcm24(file.subarray(0, -1), 48000));
  }
});
function program(name) {
  const key = name === "Vital" ? "jucePluginState" : "PilotPatch1";
  const json = JSON.stringify({
    synth_version: "1.6.4",
    settings: {
      env_1_attack: 0.5,
      filter_1_cutoff: 100,
      osc_1_level: 0.5,
      modulations: [{ source: "lfo_1", destination: "osc_1_level" }],
      modulation_1_amount: 0.3,
      unknown: 4,
    },
  });
  const content = Buffer.from(
    "<plist><key>" + key + "</key><data>" + Buffer.from(json + "\0").toString("base64") + "</data></plist>",
  );
  const header = Buffer.alloc(36),
    p = Buffer.concat([Buffer.alloc(172), content, Buffer.alloc(20)]);
  header.writeUInt16LE(5, 4);
  p[4] = 1;
  p.write(name, 120);
  p.writeUInt32LE(content.length, 152);
  return { header, p };
}
test("saved Vital/Rack exact base checks, frequency and envelope units, routes and unrelated data", () => {
  for (const name of ["Vital", "Pilot Rack"]) {
    const r = program(name);
    const get = (k) => vitalProgram(r).find((x) => x.field === k);
    assert.equal(get("modulation_1_amount").route.source, "lfo_1");
    for (const m of [
      { field: "unknown", expected: 4, value: 1 },
      { field: "osc_1_level", expected: 0.5, value: 1.3 },
      { field: "env_1_attack", expected: 0.1, value: 20, unit: "ms" },
      { field: "filter_1_cutoff", expected: 100, value: 50, unit: "ms" },
    ])
      assert.throws(() => adjustVital(r, [m]));
    adjustVital(r, [
      { field: "filter_1_cutoff", expected: 100, value: 440, unit: "Hz" },
      { field: "env_1_attack", expected: 0.5, value: 1000, unit: "ms" },
    ]);
    assert.equal(get("filter_1_cutoff").raw, 69);
    assert.equal(get("env_1_attack").physical.ms, 1000);
    assert.equal(get("unknown").raw, 4);
    assert.equal(get("modulation_1_amount").route.destination, "osc_1_level");
  }
});
const context = { originBar: 1, division: 16, meter: "4/4", bpm: 120 };
const chord = [48, 52, 55].map((pitch, i) => ({
  row: i + 1,
  Status: "Note",
  event: "ev" + i,
  pitch,
  velocity: 70,
  ChRaw: 1,
  Position: [1, 1, 1, 1],
  Length: [0, 0, 2, 0],
}));
test("explicit chord rows permit polyphonic duration, channel and velocity changes with no ordering guesses", () => {
  const edits = [
    { row: 1, event: "ev0", duration: 482, velocity: 73, channel: 2 },
    { row: 2, event: "ev1", pitch: 53 },
  ];
  const p = planNotes(chord, edits, context, 5);
  assert.equal(p.moves.length, 4);
  assert.equal(p.final[0].duration, 482);
  for (const bad of [
    { event: "stale", pitch: 49 },
    { event: "ev0", tick: 2 },
    { event: "ev0", pitch: 54 },
    { event: "ev0", pitch: 52 },
  ]) {
    assert.throws(() => planNotes(chord, [{ row: 1, ...bad }], context, 5));
  }
});
test("a native discrepancy yields partial and never retries", async () => {
  let calls = 0;
  const fake = async (op, a) => {
    if (a.action === "previewSync") return { status: "observed", state: "v", events: chord };
    calls++;
    return { status: "verified", events: chord };
  };
  const a = {
    ...context,
    project: "p",
    window: "w",
    track: "t",
    region: "r",
    regionName: "C",
    patches: [{ row: 1, event: "ev0", velocity: 64 }],
  };
  const p = await patchNotes({ ...a, action: "previewPatch" }, undefined, fake);
  const r = await patchNotes({ ...a, action: "applyPatch", plan: p.plan, confirm: true }, undefined, fake);
  assert.equal(r.status, "partial");
  assert.equal(calls, 1);
});
test(
  "disk check detects changed events, and preview rejects a pending autosave without allocating output",
  mac,
  async () => {
    const e = new Engine(false);
    const source = saveFixture(join(root, "copy"));
    const run = (a) => e.call("logic_score", { source, ...a });
    const inspect = await run({ action: "inspect" });
    const a = {
      expectedDigest: inspect.digest,
      reply: "brief",
      diskOnly: true,
      directory: join(root, "revision"),
      name: "复核",
      edits: [{ op: "replace", region: "m24", noteRows: [[0, 63, 240, 60]] }],
    };
    const p = await run({ ...a, action: "preview" });
    const w = await e.call("logic_score", { action: "commit", plan: p.plan, confirm: true });
    assert.equal(w.status, "verified");
    const verify = () => run({ action: "verifyVersion", source: w.output });
    assert.equal((await verify()).matched, true);
    writeFileSync(join(w.output, "Alternatives/000/ProjectData"), fixture());
    assert.equal((await verify()).matched, false);
    const autosave = join(source, "Alternatives/000/Autosave");
    mkdirSync(autosave, { recursive: true });
    writeFileSync(join(autosave, "pending"), "x");
    const directory = join(root, "pending");
    const changed = await run({ action: "inspect" });
    const q = await run({ ...a, action: "preview", expectedDigest: changed.digest, directory });
    assert.equal(q.status, "refused");
    assert(!existsSync(directory));
  },
);
