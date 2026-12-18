import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { fixture, track } from "./score-fixtures.mjs";
import { projectModel } from "../src/score-format.ts";
import { nativeQuality, ProductionEvidence, sampleProof, listeningCoverage } from "../src/native-quality.ts";
import { workflow, windows } from "../src/workflow.ts";
import { response, target } from "../src/response-check.ts";
import { prepareCurrent, automaticReload } from "../src/prepare.ts";
import { Details } from "../src/compact.ts";
import { validate, safe } from "../src/catalog.ts";
import { Engine } from "../src/engine.ts";
import { outcomeFacts } from "../src/diagnostic-events.ts";

const sample = {
  source: "logic_process_output",
  method: "audition",
  sampleRate: 24000,
  frames: 48000,
  pid: 2,
  outputDevice: 3,
  receipt: "audition",
  project: "p1",
  context: { solo: [], documentPath: "/test.logicx", diskSHA256: "aaa", dirty: false },
  observedStart: { bar: 1, beat: 1 },
  played: true,
  editedAfter: false,
  playheadRestored: true,
  sourceLevels: { silent: false },
};
function song() {
  const m = projectModel(fixture());
  const t = m.tracks[0];
  const unit = Buffer.alloc(206);
  unit[4] = 1;
  unit.write("Alchemy", 120);
  t.plugins.push({ p: unit, header: Buffer.alloc(36) });
  const output = { ...t.strip, p: Buffer.from(t.strip.p) };
  output.p[4] = 76;
  output.p.writeUInt16LE(0, 6);
  m.rs.push(output);
  const live = {
    trackMatches: [{ row: 1, name: t.name, mute: false, solo: false, power: true, matched: true }],
  };
  const plan = {
    mixIntent: "dry",
    sections: [
      { fromTick: 0, toTick: 3840, tracks: [track], receipt: "audition", result: "accepted", expectedNotes: 1 },
    ],
  };
  const proofs = { audio: [sampleProof(sample)], probes: [{ track, kind: "midi" }] };
  return { m, t, live, plan, proofs };
}
test("the usable instrument, attempted response and a reviewed section agree independently", () => {
  const { m, t, live, plan, proofs } = song();
  const report = () => nativeQuality(m, plan, live, proofs);
  assert.equal(report().eligible, true, JSON.stringify(report().issues));
  plan.sections[0].expectedNotes = 2;
  assert(report().issues.some((i) => i.code === "event_difference"));
  plan.sections[0].expectedNotes = 1;
  proofs.audio[0].duration = 0.5;
  assert(report().issues.some((i) => i.code === "listen_remaining_ranges"));
  proofs.audio[0].duration = 2;
  proofs.probes = [];
  assert(report().issues.some((i) => i.code === "test_midi_response"));
  t.plugins[0].p[112] = 1;
  assert(report().issues.some((i) => i.code === "check_instrument_slot"));
});
test("a song-length printed backing plus 15 muted placeholder instruments cannot pass", () => {
  const { m, t, plan, live, proofs } = song();
  m.tracks = [];
  const seed = m.clips[0];
  m.clips = [];
  live.trackMatches = [];
  for (let i = 0; i < 15; i++) {
    const u = { ...t, id: "voice" + i, row: i + 1, name: "谱 · " + i };
    m.tracks.push(u);
    m.clips.push({ ...seed, id: "m" + i, track: u });
    live.trackMatches.push({ row: u.row, name: u.name, mute: true, matched: true });
  }
  for (let i = 0; i < 19; i++) {
    const u = { ...t, kind: "audio", id: "audio" + i, row: i + 16, plugins: [], name: "render" + i };
    m.tracks.push(u);
    const p = Buffer.alloc(160);
    p.writeUInt32LE(96000, 22);
    m.clips.push({ id: "a" + i, kind: "audio", track: u, start: 0, audio: { p }, placement: Buffer.alloc(80) });
    live.trackMatches.push({ row: u.row, name: u.name, mute: false, matched: true });
  }
  const r = nativeQuality(m, plan, live, proofs);
  assert.deepEqual([r.eligible, r.signals.mutedPerformances, r.signals.audioTracks], [false, 15, 19]);
  for (const code of [
    "no_performing_instrument",
    "muted_performance",
    "placeholder_instrument",
    "identify_audio_origin",
  ])
    assert(r.issues.some((i) => i.code === code));
});
test("receipt evidence is version, device, path and session bound. Only contiguous delivered chunks count", () => {
  const { m } = song();
  for (const bad of [
    { source: "offline_render" },
    { localOnly: true },
    { editedAfter: true },
    { context: { ...sample.context, dirty: true } },
    { playheadRestored: false },
  ]) {
    assert(!sampleProof({ ...sample, ...bad })?.clientAudio);
  }
  const store = new ProductionEvidence();
  store.capture(sample, 12000);
  const proofs = () => store.forSource("/test.logicx", "aaa", 2, 3).audio;
  assert.equal(proofs().length, 1);
  assert.equal(store.forSource("/other.logicx", "aaa", 2, 3).audio.length, 0);
  assert.equal(store.forSource("/test.logicx", "bbb", 2, 3).audio.length, 0);
  assert.equal(store.forSource("/test.logicx", "aaa", 2, 4).audio.length, 0);
  store.extend("audition", 24000, 24000, 24000);
  assert.equal(listeningCoverage(m, proofs(), 3840).missingSeconds, 1.5);
  store.extend("audition", 12000, 36000, 24000);
  assert(listeningCoverage(m, proofs(), 3840).complete);
  store.remove("audition");
  assert.equal(proofs().length, 0);
});
test("repeat drift, identical audio and changes outside the excerpt do not establish a response", () => {
  const m = (v) => ({ values: [v, 1], frames: 48000, rate: 48000 });
  assert(!response(m(1), m(1), m(1)).passed);
  assert(!response(m(1), m(2), m(1.6)).passed);
  assert(response(m(1), m(1.6), m(0.99)).passed);
  assert.throws(() => response(m(1), { ...m(2), rate: 32000 }, m(1)));
  assert.throws(() =>
    target(song().m, { op: "patch", region: "m24", patches: [{ key: "bad", set: { pitch: 77 } }] }, 3840, 2000),
  );
});
test("twelve production phases allow a shorter music-only brief, stage counts are never certification", async () => {
  assert.equal(workflow({}).stages.length, 12);
  assert.equal(workflow({ scope: "transcription" }).nativeDelivery, false);
  assert.throws(() => windows({ sections: [{ fromTick: 23, toTick: 50, tracks: [] }] }));
  assert(!safe("logic_production", { action: "probe" }));
  assert(!safe("logic_production", { action: "certify" }));
  assert(validate("logic_production", { action: "probe", confirm: true }));
  const e = new Engine(false);
  try {
    const run = (a) => e.call("logic_progress", a);
    await run({ action: "begin", title: "test", display: "manual", total: 1 });
    const result = await run({
      action: "finish",
      milestone: { stage: "delivery", decision: "handoff", expectedEvents: 321, actualEvents: 321 },
    });
    assert.equal(result.code, "production_review");
    assert.equal((await run({ action: "finish" })).productionAccepted, false);
  } finally {
    e.shutdown();
  }
});
test("a fresh named project can save existing manual edits, with a checkpoint, without a switch", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lp-save-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let dirty = true,
    changed = false;
  const phases = [];
  const run = async (op, a) => {
    if (op === "snapshot")
      return {
        status: "observed",
        project: "p",
        mode: "background",
        active: true,
        transport: { play: false, record: false },
        tracks: [],
        regions: [],
        windows: [{ arrange: true, edited: dirty, window: "w", document: pathToFileURL(dir).href }],
      };
    if (op === "surface")
      return { status: "observed", active: true, paired: true, linkFresh: true, session: "surface" };
    if (op === "score")
      return { status: "observed", digest: dirty ? "start" : "next", projectDataSHA256: "verified" };
    assert.equal(op, "project");
    phases.push(a.action);
    if (a.action === "checkpoint")
      return { status: "verified", sha256: changed ? "other" : "start", checkpoint: "check" };
    assert.equal(a.checkpoint, "check");
    dirty = false;
    return { status: "verified", savedAfter: "verified" };
  };
  const prepare = () => prepareCurrent(dir, "p", run, new Details(), () => false);
  assert.equal((await prepare()).savedByLogic, true);
  assert((await prepare()).alreadySaved);
  assert.deepEqual(phases, ["checkpoint", "save"]);
  dirty = true;
  changed = true;
  assert.equal((await prepare()).saveSent, false);
  assert.deepEqual(phases, ["checkpoint", "save", "checkpoint"]);
});
test("reload is scoped to the same task, exact document, and never overrides panel control", () => {
  const scope = { kind: "reload", project: "p", source: "A", target: "A" };
  assert(automaticReload("p", scope, "none", false));
  for (const edit of [{ target: "B" }, { kind: "switch" }, { project: "other" }])
    assert(!automaticReload("p", { ...scope, ...edit }, "none", false));
  assert(!automaticReload("p", scope, "denied", true));
  assert(!automaticReload("", scope, "none", false));
  assert(!automaticReload("p", scope, "pending", false));
});
test("quality metrics contain only bounded numeric evidence and flags", () => {
  const { facts } = outcomeFacts(
    "logic_production",
    { action: "audit" },
    {
      status: "observed",
      readyForDelivery: false,
      nativeReport: {
        signals: { mutedPerformances: 15, longAudio: 19, privateTitle: "song" },
        issues: [{ name: "song" }],
      },
    },
    { nativeCalls: 0 },
    {},
  );
  assert.equal(facts.quality.mutedPerformances, 15);
  assert(!JSON.stringify(facts).includes("song"));
});

test("a formal job requires fresh certification to finish, personal work can still be handed off", async () => {
  const e = new Engine(false);
  try {
    const control = (action, extra = {}) => e.call("logic_progress", { action, ...extra });
    const start = await control("begin", { display: "manual", goal: "production", title: "test", total: 2 });
    assert.equal(start.status, "verified");
    assert.equal((await control("finish")).code, "production_review");
    assert.equal((await control("status")).attached, true);
    const close = await control("finish", { handoff: true });
    assert.equal(close.status, "verified");
    assert.equal(close.productionAccepted, false);
  } finally {
    e.shutdown();
  }
});

test("master.prepare selects the focused Save leaf only for an active and stable named document", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pilot-focus-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const focus of ["same", "changed", "background"]) {
    const sent = [];
    let reads = 0,
      saved = false;
    const run = async (op, a) => {
      if (op === "snapshot")
        return {
          status: "observed",
          pid: 21,
          project: "p",
          mode: "background",
          active: focus === "same" || (focus === "changed" && reads++ === 0),
          transport: { play: false, record: false },
          tracks: [],
          regions: [],
          windows: [{ arrange: true, window: "w", document: pathToFileURL(dir).href, edited: !saved }],
        };
      if (op === "surface") return { status: "observed", active: false, paired: false, linkFresh: false };
      if (op === "score")
        return { status: "observed", digest: saved ? "next" : "before", projectDataSHA256: "saved" };
      assert.equal(op, "project");
      sent.push(a.action);
      if (a.action === "checkpoint") return { status: "verified", sha256: "before", checkpoint: "ok" };
      assert(a._focusedSave && a.expectedPID === 21 && a.confirm && a.checkpoint === "ok" && !a.session);
      saved = true;
      return { status: "verified", savedAfter: "saved" };
    };
    const result = await prepareCurrent(dir, "p", run, new Details(), () => false);
    if (focus === "same") {
      assert.equal(result.saveMethod, "foreground_document");
      assert.equal(result.savedByLogic, true);
    } else assert.equal(result.saveSent, false);
    assert.deepEqual(
      sent,
      focus === "same" ? ["checkpoint", "save"] : focus === "changed" ? ["checkpoint"] : [],
    );
  }
  assert(validate("logic_project", { action: "save", _focusedSave: true, project: "p", confirm: true }));
});
