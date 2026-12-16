import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../src/engine.ts";
import { track, note, fixture, saveFixture } from "./score-fixtures.mjs";
import { projectModel, parseRecords, pack, tickFromBar } from "../src/score-format.ts";
import { editScore, summarizeScore } from "../src/score-edit.ts";
import { reconcile } from "../src/score-merge.ts";
import { eventKey, writeEvents, readEvents, smf, importPerformance } from "../src/score-events.ts";
import { curve, lanes } from "../src/score-automation.ts";
import { outputChecks } from "../src/production.ts";
const dir = mkdtempSync(join(tmpdir(), "lp-score-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const mac = { skip: process.platform !== "darwin" };
test("ProjectData round trip is exact, revisions preserve opaque records and reject unknown layouts", async () => {
  const b = fixture(),
    copy = Buffer.from(b);
  assert.deepEqual(pack(parseRecords(b)), b);
  assert.throws(() => parseRecords(b.subarray(0, -1)));
  for (const off of [0, 4, 16, 52]) {
    const broken = Buffer.from(b);
    broken.writeUInt32LE(0xffffeeee, off);
    assert.throws(() => projectModel(broken));
  }
  const edited = await editScore(b, {
    edits: [
      { op: "trackName", track, name: "合成键盘" },
      { op: "regionName", region: "m24", name: "前奏" },
      { op: "mix", track, pan: -16, volumeDb: -6 },
    ],
  });
  assert.deepEqual(b, copy);
  assert.equal(edited.after.tracks[0].pan, -16);
  assert.equal(edited.after.tracks[0].name, "合成键盘");
  assert.equal(edited.after.regions[0].name, "前奏");
  assert.equal(parseRecords(edited.bytes).records.at(-1).p.toString(), "opaque words");
  await assert.rejects(editScore(b, { edits: [{ op: "trackName", track: "unknown", name: "x" }] }));
});
test("Native MIDI, controller, pressure, sustain and pitch bends survive a source-relative SMF round trip", async () => {
  const notes = [
    note(17),
    { ...note(17, 64), channel: 16, velocity: 123, duration: 741 },
    { type: "cc", channel: 2, controller: 64, value: 127, tick: 20 },
    { type: "cc", channel: 1, controller: 11, value: 90, tick: 72 },
    { type: "bend", channel: 2, value: -2345, tick: 300 },
    { type: "pressure", channel: 4, value: 80, tick: 401 },
    { type: "polyPressure", channel: 5, pitch: 70, value: 44, tick: 404 },
    { type: "program", channel: 6, value: 101, tick: 500 },
    { type: "cc", channel: 2, controller: 64, value: 0, tick: 1200 },
  ];
  const words = notes.map((event) => ({ event })),
    data = writeEvents(words);
  assert.deepEqual(
    readEvents(data).map((x) => x.event),
    notes,
  );
  const file = join(dir, "clean.mid");
  writeFileSync(file, smf(words, "复音"));
  assert.deepEqual(
    (await importPerformance(file, 1)).map((x) => x.event),
    notes,
  );
  const fractional = Buffer.from(data);
  fractional.writeUInt16LE(0xc29f, 2);
  assert.equal(readEvents(fractional)[0].event.tick, 17);
  assert.deepEqual(writeEvents(readEvents(fractional)), fractional);
  const copy = Buffer.from(data);
  copy[0] = 0xf0;
  assert.throws(() => readEvents(copy));
});
test("Independent regions, split, join, loop, retiming, event-key updates and single-region rollback", async () => {
  const b = fixture(),
    k = eventKey(projectModel(b).clips[0].words[0], 0);
  const input = {
    edits: [
      {
        op: "patch",
        region: "m24",
        patches: [{ key: k, set: { pitch: 70, tick: 5, duration: 500, channel: 3, velocity: 51 } }],
      },
      { op: "append", region: "m24", events: [note(2100)] },
      { op: "split", region: "m24", tick: 1920, name: "第二段" },
    ],
  };
  const x = await editScore(b, input),
    next = x.changes.at(-1).newRegion;
  let parsed = projectModel(x.bytes);
  assert.notEqual(parsed.clips[0].events.p, parsed.clips[1].events.p);
  assert.equal(parsed.clips[1].words[0].event.tick, 180);
  assert.equal(parsed.clips[0].words[0].event.channel, 3);
  const joined = await editScore(x.bytes, { edits: [{ op: "join", region: "m24", other: next }] });
  assert.equal(joined.after.regions[0].length, 3840);
  assert.equal(joined.after.regions[0].events, 2);
  await assert.rejects(editScore(joined.bytes, input), /referenced/);
  const rolled = await editScore(joined.bytes, { edits: [{ op: "restoreNotes", region: "m24" }] }, b);
  assert.deepEqual(projectModel(rolled.bytes).clips[0].words[0].event, note());
  const v = await editScore(b, {
    edits: [
      { op: "duplicate", region: "m24", name: "变化", tick: 4000 },
      { op: "loop", region: "m24", length: 3900 },
    ],
  });
  assert.equal(v.after.regions.length, 2);
  assert.equal(v.after.regions[0].loopTicks, 3900);
  await assert.rejects(editScore(b, { edits: [{ op: "duplicate", region: "m24", tick: 3000 }] }), /overlap/);
  const perf = {
    edits: [
      { op: "append", region: "m24", events: [note(491, 67)] },
      { op: "perform", region: "m24", grid: 480, swing: 0.15, humanize: 3, seed: 71, transpose: 2 },
    ],
  };
  assert.deepEqual((await editScore(b, perf)).bytes, (await editScore(b, perf)).bytes);
});
test("Maps and automation: meter grid, Unicode labels, two independent lanes and cleared nodes", async () => {
  const b = fixture(),
    points = [
      { tick: 0, value: -6 },
      { tick: 3000, value: -12 },
    ];
  const a = {
    meters: [
      { tick: 0, numerator: 4, denominator: 4 },
      { tick: 3840, numerator: 7, denominator: 8 },
    ],
    tempos: [
      { tick: 0, bpm: 121.25 },
      { tick: 960, bpm: 98 },
    ],
    markers: [
      { tick: 0, name: "起点" },
      { tick: 2000, name: "主题✨" },
    ],
    edits: [{ op: "automation", track, parameter: "volume", points }],
  };
  const { bytes, after } = await editScore(b, a);
  assert.deepEqual(after.tempos, a.tempos);
  assert.deepEqual(after.meters, a.meters);
  assert.deepEqual(after.markers, a.markers);
  assert.equal(tickFromBar(3, 2, 21, after.meters), 3840 + 3360 + 480 + 21);
  assert.throws(() => tickFromBar(2, 8, 0, after.meters));
  const m = projectModel(bytes),
    p = m.automation(m.tracks[0]).p;
  assert.deepEqual(lanes(p)[0].points, points);
  const two = curve(p, {
    parameter: "pan",
    points: [
      { tick: 0, value: 0 },
      { tick: 480, value: -48 },
    ],
  });
  assert.equal(lanes(two).length, 2);
  assert.deepEqual(lanes(curve(two, { parameter: "pan", points: [] })), lanes(p));
  assert.throws(() => curve(p, { parameter: "volume", points: [{ tick: 1, value: 0 }] }));
  await assert.rejects(editScore(b, { meters: [a.meters[0], { ...a.meters[1], tick: 440 }] }));
});
test("Field-aware three-way merge retains manual duration, pitch conflicts never duplicate notes", () => {
  const b = [{ event: note() }],
    cur = [{ event: { ...note(), duration: 350 } }],
    next = [{ event: { ...note(), velocity: 57 } }];
  assert.deepEqual(reconcile(b, cur, next, false).words[0].event, { ...note(), duration: 350, velocity: 57 });
  const collision = [{ event: { ...note(), duration: 740 } }];
  assert.throws(() => reconcile(b, cur, collision, false), /Concurrent/);
  assert.equal(reconcile(b, cur, collision, true).words[0].event.duration, 350);
  const moved = [{ event: note(50, 64) }];
  assert.throws(() => reconcile(b, cur, moved, false));
  assert.deepEqual(
    reconcile(b, cur, moved, true).words.map((x) => x.event),
    cur.map((x) => x.event),
  );
});
test("CLI and MCP score guard disk snapshots, paths, concurrent changes and stale plans", mac, async () => {
  const src = saveFixture(join(dir, "first")),
    a = {
      source: src,
      directory: join(dir, "revision"),
      name: "点校",
      diskOnly: true,
      edits: [{ op: "append", region: "m24", events: [note(700, 55)] }],
    },
    engine = new Engine(false),
    call = (action, params) => engine.call("logic_score", { ...a, action, ...params });
  a.expectedDigest = (await call("inspect")).digest;
  const p = await call("preview");
  assert.equal(p.status, "observed", JSON.stringify(p).slice(0, 320));
  const confirm = { plan: p.plan, confirm: true };
  assert.equal(
    (await new Engine(true).call("logic_score", { ...a, action: "commit", ...confirm })).code,
    "read_only",
  );
  assert.equal((await call("commit", { ...confirm, name: "新名字" })).status, "refused");
  const changed = join(src, "modified");
  writeFileSync(changed, "manual");
  assert.equal((await call("commit", confirm)).status, "refused");
  unlinkSync(changed);
  assert(!existsSync(a.directory));
  const result = await call("commit", confirm);
  assert.equal(result.status, "verified", JSON.stringify(result));
  assert(!result.inLogic && !result.audioVerified && !result.savedByLogic);
  assert.deepEqual(readFileSync(join(src, "Alternatives/000/ProjectData")), fixture());
  assert.equal((await call("commit", confirm)).status, "refused");
  assert.equal((await call("events", { source: result.output, region: "m24" })).events.length, 2);
  symlinkSync(src, join(dir, "alias.logicx"));
  assert.equal((await call("inspect", { source: join(dir, "alias.logicx") })).status, "refused");
});
test("A file, synthetic waveform, wrong project, stale digest or isolated solo never proves the full mix", () => {
  const proof = {
    project: "p",
    source: "logic_process_output",
    context: { solo: [], diskSHA256: "h", dirty: false },
    frames: 48000,
    sampleRate: 48000,
    sourceLevels: {
      estimatedTruePeakDbTP: -3,
      integratedLUFS: -15,
      stereoCorrelation: 1,
      samplesAtOrAboveFullScale: 0,
    },
  };
  const a = { project: "p", targetLUFS: -15 };
  assert(outputChecks(proof, "h", a).every((x) => x.state === "ok"));
  for (const other of [
    undefined,
    { ...proof, project: "q" },
    { ...proof, source: "isolated_vital" },
    { ...proof, source: "audio_file" },
    { ...proof, context: { ...proof.context, dirty: true } },
    { ...proof, context: { ...proof.context, solo: ["A"] } },
  ]) {
    assert.notEqual(outputChecks(other, "h", a)[0].state, "ok");
  }
  assert.notEqual(outputChecks(proof, "other", a)[0].state, "ok");
});

test("A shared lane never silently changes its sibling or removes a unique instrument", async () => {
  const source = fixture();
  const x = await editScore(source, { edits: [{ op: "shareChannel", track }] });
  const id = x.changes[0].lane;
  assert.notEqual(id, track);
  assert.equal(x.after.tracks.length, 2);
  await assert.rejects(editScore(x.bytes, { edits: [{ op: "mix", track: id, volumeDb: -2 }] }), /shared/);
  await assert.rejects(editScore(x.bytes, { edits: [{ op: "removeLane", track }] }), /empty lane/);
  const y = await editScore(x.bytes, { edits: [{ op: "removeLane", track: id }] });
  assert.deepEqual(y.bytes, source);
  await assert.rejects(editScore(source, { edits: [{ op: "removeLane", track }] }));
});
test("Bounded feedback requires real retained evidence on the saved source and will not replace automation", async () => {
  const { fromTake } = await import("../src/production-plan.ts");
  const m = projectModel(fixture());
  const h = {
    project: "p",
    source: "logic_process_output",
    context: { solo: ["Keys"], soloTrack: "t", diskSHA256: "hash", dirty: false },
    sourceLevels: { integratedLUFS: -20, estimatedTruePeakDbTP: -4 },
  };
  const args = { project: "p", targetLUFS: -11, ceilingDbTP: -2 };
  assert.equal(fromTake(m, h, "hash", args).trialGainDb, 2);
  assert.equal(fromTake(m, h, "hash", args).edits[0].volumeDb, 2);
  assert.throws(() => fromTake(m, h, "wrong", args));
  assert.throws(() => fromTake(m, { ...h, source: "audio_file" }, "hash", args));
  const lane = m.automation(m.tracks[0]);
  lane.p = curve(lane.p, { parameter: "volume", points: [{ tick: 0, value: -1 }] });
  assert.deepEqual(fromTake(m, h, "hash", args).edits, []);
});
test("Unconfirmed structural edits and unbound event-list mutations stop at argument validation", async () => {
  const e = new Engine(false);
  const config = {
    action: "preview",
    route: "assignment",
    project: "p",
    track: "t",
    expectedName: "Keys",
    binding: "b",
    expectedTitle: "Create Folder Stack",
    destination: "d",
    learned: true,
  };
  for (const op of ["folderStack", "summingStack", "flattenStack", "deleteEmptyTrack"]) {
    assert.equal((await e.call("logic_edit", { ...config, operation: op })).code, "invalid_arguments");
  }
  for (const action of ["insert", "delete", "audition", "previewInsert", "previewDelete"]) {
    assert.equal((await e.call("logic_events", { action, window: "w" })).code, "invalid_arguments");
  }
  assert.equal(
    (await e.call("logic_project", { action: "loadVersion", confirm: true })).code,
    "invalid_arguments",
  );
  assert.equal(
    (await e.call("logic_project", { action: "acknowledgeMissingUnit", confirm: true })).code,
    "invalid_arguments",
  );
  const ro = new Engine(true);
  for (const [name, action, extra] of [
    ["score", "commit", { source: "/unavailable.logicx" }],
    ["production", "build", {}],
    ["production", "deliver", {}],
    ["dictionary", "probe", {}],
    ["transport", "seekTick", {}],
  ]) {
    assert.equal((await ro.call("logic_" + name, { ...extra, action })).code, "read_only");
  }
});
