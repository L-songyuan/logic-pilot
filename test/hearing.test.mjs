import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hearing, checkOutput } from "../src/hearing.ts";
import { EarRoom } from "../src/ear.ts";
import { ListeningRoom } from "../src/listening.ts";
import { Engine } from "../src/engine.ts";
import { native } from "../src/bridge.ts";
import { sha, stable } from "../src/local.ts";
import { validate, safe } from "../src/catalog.ts";
import { wave, sine } from "./studio-fixtures.mjs";
import { connect } from "./client.mjs";
const root = mkdtempSync(join(tmpdir(), "lp-output-check-"));
after(() => rmSync(root, { recursive: true, force: true }));
const fixture = readFileSync(wave(root, "test", 1, sine(440), { rate: 24000 }));
const args = { project: "p_test", bar: 2, durationMs: 1000 };
const req = {
  ...args,
  action: "audition",
  expectedPID: 512,
  allowSound: true,
  allowSystemPrompt: true,
  allowCapture: true,
  includeAudio: true,
  confirm: true,
};
const meta = {
  project: args.project,
  document: "Fixture.logicx",
  scene: "scene",
  pid: 512,
  audioProcess: 17,
  outputDevice: 8,
  plan: "native-preview",
  playing: false,
  auditionReady: true,
};
function sample(bytes = fixture) {
  return {
    status: "verified",
    ...meta,
    method: "audition",
    source: "logic_process_output",
    capturedBlocks: 50,
    clockChecks: 9,
    channels: 2,
    closed: true,
    sourceLevels: { silent: false },
    firstDeviceFrame: 48000,
    endDeviceFrame: 72000,
    observedStart: { bar: 2, beat: 1 },
    sampleRate: 24000,
    frames: 24000,
    sha256: sha(bytes),
    float32PlanarSHA256: "7".repeat(64),
    _audio: bytes.toString("base64"),
    transportTouched: true,
    playheadRestored: true,
    requestedMuteDuringTap: true,
    interaction: { mode: "background", activations: 0, unhiddenEvents: 0 },
  };
}
function simulated() {
  const writes = [],
    bank = { current: sample() };
  const room = new Hearing(async (op, a, signal) => {
    if (op !== "hear") return native(op, a, signal);
    if (a.action === "status") return { status: "observed", ...meta };
    writes.push(a);
    return bank.current;
  });
  const plan = async (retain = false) => {
    const p = await room.call({ ...args, action: "status", retain });
    return { ...req, retain, plan: p.plan };
  };
  return { room, writes, plan, bank };
}
test("Process-only audio requires fresh consent and rejects changed contents, identities and gaps", async () => {
  for (const k of [
    "expectedPID",
    "confirm",
    "allowSystemPrompt",
    "allowSound",
    "allowCapture",
    "includeAudio",
    "project",
    "durationMs",
    "bar",
    "plan",
  ]) {
    const q = { ...req, plan: "ticket" };
    delete q[k];
    assert.ok(validate("logic_hear", q), k);
  }
  const r = sample();
  assert.match(checkOutput(meta, r, req), /^[a-f0-9]{64}$/);
  for (const override of [
    { pid: 919 },
    { project: "changed" },
    { document: "other.logicx" },
    { source: "file" },
    { scene: "new" },
    { audioProcess: 0 },
    { outputDevice: 6 },
    { sampleRate: 44100 },
    { frames: 1 },
    { firstDeviceFrame: 48001 },
    { sha256: "x" },
    { _audio: "AAAA" },
    { closed: false },
    { transportTouched: false },
    { clockChecks: 0 },
    { playheadRestored: false },
    { observedStart: { bar: 3 } },
    { sourceLevels: { silent: true } },
    { interaction: { mode: "background", activations: 1 } },
  ])
    assert.throws(() => checkOutput(meta, { ...r, ...override }, req), JSON.stringify(override));
  const engine = new Engine(true);
  for (const action of ["audition", "listen", "prepare"]) {
    const a = { ...req, plan: "p", action };
    if (action === "listen") delete a.bar;
    if (action === "prepare") delete a.includeAudio;
    assert.equal((await engine.call("logic_hear", a)).code, "read_only");
  }
  assert.equal(safe("logic_hear", { action: "status" }), true);
});
test("All Logic output actions are background routes, including clearing retained memory", async () => {
  const c = await connect();
  try {
    const tool = (await c.client.listTools()).tools.find((t) => t.name === "logic_hear");
    const metadata = tool._meta["local.logicpilot/mode"];
    assert.deepEqual(metadata.read, ["status"]);
    assert.deepEqual(metadata.interactive, []);
    assert.deepEqual(metadata.direct, ["prepare", "listen", "audition", "forget"]);
    const out = await c.call("hear", {
      action: "forget",
      project: "not-bound",
      receipt: "unused",
      confirm: true,
    });
    assert.equal(out.code, "hear_receipt");
  } finally {
    await c.close();
  }
});
test("No replay after failed verification, no media returned when a server reports partial work", async () => {
  const f = simulated(),
    q = await f.plan();
  assert.equal((await f.room.call({ ...q, durationMs: 800 })).code, "hear_plan");
  assert.equal((await f.room.call({ ...q, retain: true })).code, "hear_plan");
  assert.equal((await f.room.call({ ...q, expectedPID: 9 })).code, "hear_plan");
  assert.equal(f.writes.length, 0);
  f.bank.current.sha256 = "changed";
  const bad = await f.room.call(q);
  assert.equal(bad.status, "uncertain");
  assert.ok(!bad._audio && !bad.receipt);
  assert.equal((await f.room.call(q)).code, "hear_plan");
  f.bank.current = { ...sample(), status: "partial", _clips: ["raw-data"] };
  const partial = await f.room.call(await f.plan());
  assert.equal(partial.status, "partial");
  assert.ok(!partial._audio && !partial._clips);
  assert.equal(f.writes.length, 2);
});
test("Receipt reuse is opt-in, bound to one project and connection, and can be cleared", async () => {
  const { room, bank, plan, writes } = simulated();
  const first = await room.call(await plan());
  assert.equal(first.sourceVerified, true);
  assert.equal(first.retainedSeconds, 0);
  const spec = { action: "inspect", project: args.project, receipt: first.receipt };
  assert.equal((await room.analyze("reference", spec)).code, "hear_receipt");
  const take = await room.call(await plan(true));
  assert.equal(take.retainedSeconds, 300);
  assert.equal((await room.analyze("reference", { ...spec, project: "x" })).code, "hear_receipt");
  assert.equal((await new Hearing().analyze("reference", spec)).code, "hear_receipt");
  const profile = await room.analyze("match", { ...spec, action: "recommend" });
  assert.equal(profile.status, "observed", profile.message);
  assert.ok(Math.abs(profile.profile.pitchHz - 440) < 1);
  bank.current = sample(readFileSync(wave(root, "second", 1, sine(880), { rate: 24000 })));
  const next = await room.call(await plan(true));
  assert.notEqual(next.receipt, take.receipt);
  const difference = await room.analyze("reference", {
    ...spec,
    action: "compare",
    otherReceipt: next.receipt,
  });
  assert.equal(difference.inputSource, "retained_logic_output");
  assert.equal(difference.sources[0].sha256, sha(fixture));
  assert.equal(difference.status, "observed", JSON.stringify(difference).slice(0, 200));
  assert.ok(difference.analysis.spectrum.powerCentroidHz < difference.reference.spectrum.powerCentroidHz);
  const comparison = room.comparison({
    action: "blind",
    project: args.project,
    includeAudio: true,
    seconds: 1,
    clips: [{ receipt: take.receipt }, { receipt: next.receipt }],
  });
  const listen = new ListeningRoom();
  const trial = await listen.call(comparison);
  assert.equal(trial.status, "observed", trial.message);
  assert.equal(trial.audioOrigin, "retained_logic_output");
  assert.equal(trial._clips.length, 2);
  assert.ok(!JSON.stringify(trial).includes(take.receipt));
  const item = await listen.call({
    action: "reveal",
    ticket: trial.ticket,
    listener: "human",
    preference: "tie",
    observations: [{ id: "B", at: 0.3, focus: "tone", comment: "fixture" }],
  });
  assert.equal(item.review.verdict, "keep_both");
  assert.deepEqual(item.mapping.map((x) => x.receipt).sort(), [take.receipt, next.receipt].sort());
  assert.equal(
    (await room.call({ action: "forget", project: args.project, receipt: take.receipt, confirm: true }))
      .removed,
    true,
  );
  assert.equal((await room.analyze("reference", spec)).code, "hear_receipt");
  assert.equal(writes.length, 3);
});
test("Ear challenges have opaque single-use answer commitments and identical-pair controls", async () => {
  const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1" } });
  try {
    const answer = {
      action: "answer",
      model: "protocol-fixture",
      listener: "audioModel",
      choice: "unsure",
      confidence: 0,
      comment: "Protocol integrity check only",
    };
    for (const skill of [
      "pitch",
      "pulses",
      "attack",
      "decay",
      "brightness",
      "echo",
      "tremolo",
      "accent",
      "noise",
      "width",
      "timing",
      "clipping",
    ]) {
      const r = await c.client.callTool({
        name: "logic_ear",
        arguments: { action: "challenge", skill, includeAudio: true },
      });
      const q = r.structuredContent;
      assert.equal(q.status, "observed", skill);
      assert.equal(q.matched, true);
      assert.equal(q.audioOrigin, "synthetic_test");
      assert.ok(!q._answer && !q.nonce && !q.hashes && !q.answer);
      const hashes = r.content.slice(1).map((b) => sha(Buffer.from(b.data, "base64")));
      assert.equal(hashes.length, 2);
      const response = await c.call("ear", { ...answer, ticket: q.ticket });
      assert.deepEqual(response.hashes, hashes);
      assert.equal(response.answer === "same", hashes[0] === hashes[1]);
      assert.equal(
        sha(stable([q.ticket, skill, q.difficulty, response.answer, hashes, response.nonce])),
        q.commitment,
      );
      assert.equal((await c.call("ear", { ...answer, ticket: q.ticket })).status, "refused");
      assert.equal((await new EarRoom().call({ ...answer, ticket: q.ticket })).status, "refused");
    }
    const summary = await c.call("ear", { action: "summary" });
    assert.equal(summary.total, 12);
    assert.equal(summary.uncertain, 12);
    assert.equal(summary.correct, 0);
  } finally {
    await c.close();
  }
});
test("A claimed preference on equal PCM cannot pick a winner", async () => {
  const room = new ListeningRoom(),
    path = wave(root, "same", 1, sine(280));
  const trial = await room.call({
    action: "blind",
    clips: [{ path }, { path }],
    includeAudio: true,
    seconds: 1,
  });
  const vote = await room.call({
    action: "reveal",
    ticket: trial.ticket,
    listener: "audioModel",
    preference: "A",
    observations: [{ id: "A", at: 0.1, focus: "tone", comment: "Fixture" }],
  });
  assert.equal(vote.review.verdict, "indistinguishable_pcm");
  assert.equal(vote.review.suggestedSource, undefined);
});

test("Two versions need separately identified takes, matching device and tick, and independent consent", async () => {
  const base = { ...meta, originalTick: 17, context: { diskSHA256: "a".repeat(64), solo: [], dirty: false } };
  let current = base;
  const room = new Hearing(async (_op, a) => {
    if (a.action === "status") return { status: "observed", ...current };
    return {
      ...sample(),
      project: current.project,
      scene: current.scene,
      document: current.document,
      context: current.context,
      originalTick: 17,
      restoredTick: 17,
      tickRestored: true,
      observedStart: { bar: 2, beat: 1, absoluteTick: 3840 },
    };
  });
  async function take(project) {
    current = { ...base, project, document: project + ".logicx", scene: "scene-" + project };
    const q = { ...args, project, beat: 1, absoluteTick: 3840, retain: true };
    const status = await room.call({ ...q, action: "status" });
    const out = await room.call({ ...req, ...q, plan: status.plan });
    assert(out.sourceVerified, JSON.stringify(out).slice(0, 120));
    return { project, receipt: out.receipt };
  }
  const a = await take("p1"),
    b = await take("p2");
  const req2 = { action: "blind", allowVersions: true, project: "p2", clips: [a, b] };
  assert.equal(room.comparison(req2).clips.length, 2);
  assert.throws(() => room.comparison({ ...req2, allowVersions: false }));
  assert.throws(() => room.comparison({ ...req2, clips: [{ ...a, project: "p2" }, b] }));
  assert.throws(() => room.proof(a.receipt, "p2"));
  assert.equal(room.proof(a.receipt, "p1").document, "p1.logicx");
  const q = await room.call({ ...args, project: "p2", beat: 1, absoluteTick: 3840, action: "status" });
  assert.equal(
    (await room.call({ ...req, project: "p2", plan: q.plan, beat: 1, absoluteTick: 3841 })).code,
    "hear_plan",
  );
});
