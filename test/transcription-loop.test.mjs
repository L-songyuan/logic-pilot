// Cross-call behavior only. Even an unexpected native dispatch must stay offline.
import assert from "node:assert/strict";
import { test } from "node:test";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeMidi } from "midi-file";
import { compose } from "../src/midi.ts";
import { Engine } from "../src/engine.ts";
import { Diagnostics } from "../src/diagnostics.ts";

const anchors = Array.from({ length: 32 }, (_, i) => ({
  track: "Keys",
  tick: i * 480,
  pitch: 60 + (i % 7),
  duration: 240,
  velocity: 82,
}));
const sections = [
  { id: "verse", fromTick: 0, toTick: 7680 },
  { id: "answer", fromTick: 7680, toTick: 15360 },
];
const plan = {
  action: "plan",
  anchors,
  completeReference: true,
  sections,
  target: 99,
  floor: 75,
  maxRounds: 4,
  patience: 3,
  minGain: 0.5,
  maxChecks: 12,
};
const begin = { action: "begin", display: "manual", title: "合成谱面", total: 4 };

function offline(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lp-loop-")));
  const stub = t.mock.method(childProcess, "spawn", () => assert.fail("Offline MIDI test invoked a process"));
  syncBuiltinESMExports();
  const engines = [];
  t.after(() => {
    try {
      for (const e of engines) e.shutdown();
    } finally {
      stub.mock.restore();
      syncBuiltinESMExports();
      rmSync(root, { recursive: true, force: true });
    }
    assert.equal(stub.mock.callCount(), 0);
  });
  function connect() {
    const e = new Engine(false, new Diagnostics("3.5.0", root, false, true));
    engines.push(e);
    const loop = (args) => e.call("logic_transcription", args);
    const progress = (args) => e.call("logic_progress", args);
    async function offer(scope = "score") {
      const response = await loop({ action: "offer", scope });
      assert.equal(response.status, "observed", JSON.stringify(response));
      assert.ok(response.choiceId);
      assert.match(JSON.stringify(response), /额度/);
      return response.choiceId;
    }
    async function start(iterationMode = "iterative") {
      const choiceId = await offer();
      const result = await progress({ ...begin, goal: "transcription", choiceId, iterationMode });
      assert.equal(result.status, "verified", JSON.stringify(result));
      return choiceId;
    }
    async function measure(round, midiPath, section) {
      return loop({ action: "measure", round, section, midiPath });
    }
    async function decide(round, midiPath) {
      for (const { id } of sections) ok(await measure(round, midiPath, id));
      const result = await loop({ action: "decide", round, confirm: true });
      assert.equal(result.status, "verified", JSON.stringify(result));
      return result;
    }
    return { loop, progress, offer, start, measure, decide };
  }
  function save(wrongPerSection, filename = "candidate.mid") {
    const path = join(root, filename);
    const notes = anchors.map(({ pitch, tick, duration, velocity }, i) => ({
      start: tick / 960,
      duration: duration / 960,
      velocity,
      channel: 1,
      pitch: pitch + (i % 16 < wrongPerSection ? 12 : 0),
    }));
    const bytes = Buffer.from(writeMidi(compose({ ppq: 960, tracks: [{ name: "Keys", notes }] })));
    writeFileSync(path, bytes);
    return path;
  }
  return { connect, save, root };
}
function ok(r) {
  assert.ok(["observed", "verified"].includes(r.status), JSON.stringify(r));
}
function refused(r) {
  assert.equal(r.status, "refused", JSON.stringify(r));
}

test("score loop keeps a MIDI baseline, rejects a regression and stops on a corrected performance", async (t) => {
  const { connect, save, root } = offline(t);
  const { loop, start, decide, measure, progress } = connect();
  await start();
  ok(await loop(plan));
  const baseline = save(2),
    saved = readFileSync(baseline);
  const first = await decide(1, baseline);
  assert.equal(first.decision, "keep");
  assert.equal(first.stop, false);
  assert.equal(first.best.round, 1);
  assert.equal(first.best.retainedMidi, true);
  assert.equal(first.report.metTarget, false);
  const bad = save(9),
    original = readFileSync(bad);
  const worse = await decide(2, bad);
  assert.equal(worse.decision, "revert");
  assert.equal(worse.best.round, 1);
  assert.ok(worse.report.score < first.report.score);
  assert.deepEqual(readFileSync(bad), original);
  const exported = await loop({ action: "export", directory: join(root, "result"), confirm: true });
  assert.equal(exported.status, "verified");
  assert.deepEqual(readFileSync(exported.midi), saved);
  assert.equal(JSON.parse(readFileSync(exported.path, "utf8")).summary.best.round, 1);
  const exact = save(0);
  const finished = await decide(3, exact);
  assert.equal(finished.decision, "keep");
  assert.equal(finished.best.round, 3);
  assert.equal(finished.report.score, 100);
  assert.equal(finished.report.metTarget, true);
  assert.equal(finished.stop, true);
  refused(await measure(4, exact, "verse"));
  ok(await loop({ action: "history" }));
  save(1);
  refused(await progress({ action: "finish" }));
  save(0);
  const receipt = await progress({ action: "finish" });
  assert.equal(receipt.completion, "verified_transcription");
});

test("choice IDs are scoped to a connection, task kind and single begin", async (t) => {
  const { connect } = offline(t);
  const a = connect(),
    b = connect();
  const request = { ...begin, goal: "transcription", iterationMode: "iterative" };
  refused(await a.progress(request));
  const wrong = await a.offer("remake");
  refused(await a.progress({ ...request, choiceId: wrong }));
  const choiceId = await a.offer();
  refused(await b.progress({ ...request, choiceId }));
  ok(await a.progress({ ...request, choiceId }));
  ok(await a.progress({ action: "finish", handoff: true }));
  refused(await a.progress({ ...request, choiceId }));
});

test("standard transcription and ordinary offline work can finish without a fidelity loop", async (t) => {
  const { connect } = offline(t);
  const { start, loop, progress } = connect();
  await start("standard");
  refused(await loop(plan));
  ok(await progress({ action: "finish" }));
  ok(await progress({ ...begin, goal: "edit" }));
  ok(await progress({ action: "update", done: 1 }));
  ok(await progress({ action: "finish" }));
});

test("rounds cannot blend two candidate files or score an incomplete section list", async (t) => {
  const { connect, save } = offline(t);
  const { start, loop, measure } = connect();
  await start();
  refused(await loop({ ...plan, sections: [sections[0], { ...sections[1], fromTick: 7681 }] }));
  ok(await loop(plan));
  const a = save(2),
    b = save(0, "later.mid");
  refused(await measure(2, a, "verse"));
  ok(await measure(1, a, "verse"));
  refused(await loop({ action: "decide", round: 1, confirm: true }));
  refused(await measure(1, b, "answer"));
  const status = await loop({ action: "status" });
  assert.deepEqual(status.remaining, ["answer"]);
  ok(await loop({ action: "discard", round: 1, confirm: true }));
  assert.deepEqual((await loop({ action: "status" })).measured, []);
});

test("check budget stops partial work and permits an honest handoff", async (t) => {
  const { connect, save } = offline(t);
  const { loop, start, measure, progress } = connect();
  await start();
  ok(await loop({ ...plan, maxChecks: 2 }));
  const path = save(4);
  ok(await measure(1, path, "verse"));
  ok(await measure(1, path, "answer"));
  const decision = await loop({ action: "decide", round: 1, confirm: true });
  assert.equal(decision.status, "verified", JSON.stringify(decision));
  assert.equal(decision.stop, true);
  assert.equal(decision.stopReason, "check_budget");
  assert.equal(decision.report.metTarget, false);
  refused(await measure(2, path, "verse"));
  refused(await progress({ action: "finish" }));
  refused(await progress({ action: "finish", handoff: true, milestone: { stage: "delivery" } }));
  const handoff = await progress({ action: "finish", handoff: true });
  assert.equal(handoff.status, "verified", JSON.stringify(handoff));
  assert.equal(handoff.productionAccepted, false);
});

test("sparse reference anchors cannot turn a perfect local match into a passing score", async (t) => {
  const { connect, save } = offline(t);
  const { loop, start, decide } = connect();
  await start();
  ok(await loop({ ...plan, completeReference: false, anchors: [anchors[0], anchors[16]], maxRounds: 1 }));
  const round = await decide(1, save(0));
  assert.equal(round.report.metTarget, false);
  assert.equal(round.report.partial, true);
  assert.equal(round.decision, "review");
  assert.equal(round.stop, true);
});

test("spot diagnostics use the requested tick window without filling formal sections", async (t) => {
  const { connect, save } = offline(t);
  const { start, loop } = connect();
  await start();
  ok(await loop(plan));
  const route = await loop({ action: "route", change: "note" });
  assert.equal(route.tier, "phrase");
  const midiPath = save(0);
  const spot = { action: "spot", tier: route.tier, section: "answer", fromTick: 7680, toTick: 15360, midiPath };
  const result = await loop(spot);
  assert.equal(result.diagnosticOnly, true, JSON.stringify(result));
  assert.equal(result.countsTowardDelivery, false);
  assert.equal(result.focus.score, 100);
  refused(await loop({ ...spot, fromTick: 0 }));
  const status = await loop({ action: "status" });
  assert.equal(status.checks, 1);
  assert.deepEqual(status.measured, []);
  assert.deepEqual(status.remaining, ["verse", "answer"]);
  refused(await loop({ action: "decide", round: 1, confirm: true }));
});

test("changed reference and same-path MIDI rewrites invalidate a round before decision", async (t) => {
  const { connect, save, root } = offline(t);
  const { start, loop, measure } = connect();
  await start();
  const anchorPath = join(root, "anchors.json");
  writeFileSync(anchorPath, JSON.stringify(anchors));
  const { anchors: _, ...base } = plan;
  ok(await loop({ ...base, anchorPath }));
  const path = save(0);
  ok(await measure(1, path, "verse"));
  refused(await measure(1, path, "verse"));
  save(1);
  refused(await measure(1, path, "answer"));
  save(0);
  ok(await measure(1, path, "answer"));
  writeFileSync(anchorPath, JSON.stringify(anchors.slice(1)));
  refused(await loop({ action: "decide", round: 1, confirm: true }));
  writeFileSync(anchorPath, JSON.stringify(anchors));
  save(1);
  refused(await loop({ action: "decide", round: 1, confirm: true }));
  assert.equal((await loop({ action: "history" })).total, 0);
  ok(await loop({ action: "stop", confirm: true }));
  refused(await loop({ action: "decide", round: 1, confirm: true }));
});
