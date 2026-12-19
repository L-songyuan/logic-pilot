import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync, statSync } from "node:fs";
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
    assert.deepEqual(metadata.read, ["status", "planSet"]);
    assert.deepEqual(metadata.interactive, []);
    assert.deepEqual(metadata.direct, [
      "prepare",
      "listen",
      "audition",
      "forget",
      "auditionSet",
      "readTake",
      "localFile",
    ]);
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

test("one retained continuous take is paged losslessly without invoking another capture", async () => {
  const wav = readFileSync(wave(root, "continuous", 13, sine(263.4), { rate: 24000 }));
  const f = simulated();
  f.bank.current = { ...sample(wav), frames: 13 * 24000, endDeviceFrame: 48000 + 13 * 24000 };
  const q = { ...args, retain: true, durationMs: 13000 };
  assert(validate("logic_hear", { ...q, retain: false, action: "status" }));
  const p = await f.room.call({ ...q, action: "status" });
  const first = await f.room.call({ ...req, ...q, plan: p.plan });
  assert.equal(first.status, "verified", JSON.stringify(first).slice(0, 230));
  assert.equal(first.nextFrame, 12 * 24000);
  assert.equal(first.fullTake.sha256, sha(wav));
  const measured = await f.room.analyze("reference", {
    action: "compare",
    project: q.project,
    receipt: first.receipt,
    otherReceipt: first.receipt,
    start: 12,
    otherStart: 1,
    seconds: 0.55,
  });
  assert.equal(measured.status, "observed", measured.message);
  assert.equal(measured.analysis.start, 12);
  assert.equal(measured.reference.start, 1);
  assert.equal(measured.sources[0].analysisFirstFrame, 288000);
  assert.equal(measured.sources[0].analysisFrames, 13200);
  assert.equal(measured.sources[0].sha256, first.fullTake.sha256);
  const a = {
    action: "readTake",
    project: q.project,
    receipt: first.receipt,
    confirm: true,
    includeAudio: true,
    firstFrame: first.nextFrame,
  };
  const tail = await f.room.call(a);
  assert.equal(tail.status, "verified");
  assert.equal(tail.nextFrame, null);
  assert.equal(tail.frames, 24000);
  const pcm = [first, tail].map((x) => {
    const b = Buffer.from(x._audio, "base64");
    assert.equal(sha(b), x.sha256);
    assert.equal(b.readUInt32LE(40), b.length - 44);
    return b.subarray(44);
  });
  assert.deepEqual(Buffer.concat(pcm), wav.subarray(44));
  for (const edit of [
    { project: "other" },
    { firstFrame: 13 * 24000 },
    { includeAudio: false },
    { confirm: false },
  ]) {
    assert.equal((await f.room.call({ ...a, ...edit })).status, "refused");
  }
  f.room.clear();
  assert.equal((await f.room.call(a)).status, "refused");
  assert.equal(f.writes.length, 1);
});
function setFixture(numRegions = 0, journal = false) {
  const tracks = [
    { track: "t1", solo: false, name: "低音" },
    { track: "t2", solo: false, name: "高音" },
  ];
  const state = { heard: 0, soloWrites: 0, failAt: 0, conflict: false, dirty: false };
  const room = new Hearing(async (op, a) => {
    if (op === "snapshot")
      return {
        status: "observed",
        mode: "background",
        project: req.project,
        pid: req.expectedPID,
        windows: [{ window: "w", document: "file:///Fixture.logicx", arrange: true, edited: state.dirty }],
        transport: { play: false, record: false, position: "1" },
        tracks: structuredClone(tracks),
        regions: Array.from({ length: Math.min(numRegions, a.limit) }, (_, i) => ({
          region: "r" + i,
          track: "t1",
        })),
        omittedRegionCount: Math.max(0, numRegions - a.limit),
      };
    if (op === "batch") {
      for (const row of a.changes) assert.equal(tracks.find((t) => t.track === row.track).solo, row.expected);
      if (a.action === "preview") return { status: "observed", plan: "solo" };
      assert.equal(a.plan, "solo");
      for (const row of a.changes) tracks.find((t) => t.track === row.track).solo = row.target;
      state.soloWrites++;
      if (journal && !state.staysClean) state.dirty = true;
      if (state.drift && state.soloWrites === 4) tracks[0].pan = 17;
      return { status: "verified" };
    }
    assert.equal(op, "hear");
    const context = {
      soloTrack: a.soloTrack,
      solo: tracks.filter((x) => x.solo).map((t) => t.name),
      dirty: state.dirty,
      diskSHA256: "test-core",
      documentPath: "/Fixture.logicx",
    };
    if (a.action === "status") return { ...meta, status: "observed", source: "logic_process_output", context };
    state.heard++;
    if (state.conflict) tracks[1].solo = true;
    if (state.failAt === state.heard)
      return {
        status: "uncertain",
        code: "interrupted",
        details: { stopConfirmed: false, audioDiscarded: true },
      };
    return { ...sample(), observedStart: { bar: a.bar, beat: 1 }, context, editedAfter: state.dirty };
  });
  const plan = () =>
    room.call({
      action: "planSet",
      project: req.project,
      retain: true,
      reviewDirty: journal,
      clips: tracks.map((t, i) => ({ bar: i + 1, durationMs: 1000, soloTrack: t.track, expectedName: t.name })),
    });
  const act = (p) => ({
    project: req.project,
    action: "auditionSet",
    plan: p.plan,
    expectedPID: req.expectedPID,
    confirm: true,
    allowCapture: true,
    allowSound: true,
    allowSystemPrompt: true,
    includeAudio: true,
    allowSolo: true,
  });
  return { room, tracks, state, plan, act };
}
test("two preflighted solo excerpts return two checked streams and restore the original state", async () => {
  const f = setFixture(),
    p = await f.plan();
  assert(p.requiresSoloPermission);
  const a = f.act(p);
  assert(!validate("logic_hear", a));
  assert(validate("logic_hear", { ...a, clips: [] }));
  const out = await f.room.call(a);
  assert.equal(out.status, "verified", JSON.stringify(out).slice(0, 180));
  assert.equal(out._clips.length, 2);
  assert.equal(out.clips[1].soloTrack, "t2");
  assert(out.soloRestored && out.playheadRestored);
  assert(!f.tracks.some((x) => x.solo));
  assert.equal((await f.room.call(a)).status, "refused");
  assert.equal(f.state.heard, 2);
  assert.equal(f.state.soloWrites, 4);
  f.room.clear();
});
test("solo authorization, interruption cleanup and concurrent human solo takeover fail closed", async () => {
  const f = setFixture();
  assert.equal((await f.room.call({ ...f.act(await f.plan()), allowSolo: false })).status, "refused");
  assert.equal(f.state.soloWrites, 0);
  f.state.failAt = 2;
  const out = await f.room.call(f.act(await f.plan()));
  assert.equal(out.status, "partial");
  assert.equal(out.interruption.details.stopConfirmed, false);
  assert(!out._clips && out.soloRestored && f.tracks.every((x) => !x.solo));
  const g = setFixture();
  g.state.conflict = true;
  const conflict = await g.room.call(g.act(await g.plan()));
  assert.equal(conflict.status, "partial");
  assert.equal(conflict.soloRestored, false);
  assert.equal(g.state.soloWrites, 1);
  assert.equal(g.state.heard, 1);
  assert(!conflict._clips);
});
test("mixed labeled reference preview keeps original take proof separate from preview hashes", async () => {
  const f = simulated();
  const take = await f.room.call(await f.plan(true));
  const path = wave(root, "comparison", 1, sine(300, 0.045), { rate: 24000 });
  const a = {
    project: req.project,
    action: "preview",
    seconds: 0.65,
    includeAudio: true,
    clips: [
      { path, origin: "reference_file" },
      { receipt: take.receipt, start: 0.1 },
    ],
  };
  const r = await new ListeningRoom().call(f.room.comparison(a));
  assert.equal(r.audioOrigin, "mixed_sources");
  assert.equal(r.sources[1].takeSHA256, take.sha256);
  assert.equal(r.sources[0].origin, "reference_file");
  assert(r.matched);
  for (const [i, b] of r._clips.entries())
    assert.equal(sha(Buffer.from(b, "base64")), r.sources[i].previewSHA256);
  for (const action of ["blind", "export"]) assert.throws(() => f.room.comparison({ ...a, action }));
  assert.throws(() => f.room.comparison({ ...a, clips: [{ path }, { receipt: take.receipt }] }));
  f.room.clear();
});

test("local analysis is opt-in, project scoped, does not hand audio to the client and cleans up", async (t) => {
  const { room, writes } = simulated();
  t.after(() => room.clear());
  const input = { ...args, retain: true, localOnly: true, action: "status" };
  assert.equal(validate("logic_hear", input), undefined);
  const status = await room.call(input);
  const { includeAudio, ...options } = req;
  const a = { ...options, retain: true, localOnly: true, plan: status.plan };
  assert.equal(validate("logic_hear", a), undefined);
  assert(validate("logic_hear", { ...a, includeAudio: true }));
  assert.equal((await room.call({ ...a, localOnly: false, includeAudio: true })).code, "hear_plan");
  const take = await room.call(a);
  assert.equal(take.status, "verified", take.message);
  assert(!take._audio && take.audioCount === 0 && take.sourceVerified && !take.clientListeningConfirmed);
  const base = { project: args.project, receipt: take.receipt, confirm: true };
  assert.equal((await room.call({ ...base, action: "readTake", includeAudio: true })).code, "hear_receipt");
  const exportArgs = { ...base, action: "localFile", allowFile: true };
  assert.equal(validate("logic_hear", exportArgs), undefined);
  assert.equal(safe("logic_hear", exportArgs), false);
  for (const wrong of [{ allowFile: false }, { confirm: false }, { project: "p_other" }]) {
    assert.equal((await room.call({ ...exportArgs, ...wrong })).code, "hear_receipt");
  }
  assert.equal((await new Hearing().call(exportArgs)).code, "hear_receipt");
  const file = await room.call(exportArgs);
  assert.equal(file.status, "verified", file.message);
  assert.equal(statSync(file.path).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(file.path), fixture);
  assert.equal(file.sha256, sha(fixture));
  assert.equal((await room.call(exportArgs)).path, file.path);
  assert((await room.call({ ...base, action: "forget" })).removed);
  assert(!existsSync(file.path));
  assert.equal(writes.length, 1);
});
test("retained temporary files expire with the capture and cannot be revived", async (t) => {
  const { room, plan } = simulated();
  t.after(() => room.clear());
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000000 });
  const take = await room.call(await plan(true));
  const a = {
    project: args.project,
    receipt: take.receipt,
    confirm: true,
    action: "localFile",
    allowFile: true,
  };
  t.mock.timers.tick(299000);
  const file = await room.call(a);
  assert(existsSync(file.path));
  t.mock.timers.tick(1001);
  assert(!existsSync(file.path));
  assert.equal((await room.call(a)).code, "hear_receipt");
});

test("audition preflight handles large arrangements and refuses a truncated scene before playback", async () => {
  for (const n of [101, 513, 5000, 5001]) {
    const f = setFixture(n);
    const plan = await f.plan();
    assert.equal(plan.status, n === 5001 ? "refused" : "observed", JSON.stringify(plan).slice(0, 225));
    assert.equal(f.state.heard, 0);
    f.room.clear();
  }
});

test("controlled solo journals only count on the same verified clean master", async (t) => {
  const f = setFixture(0, true);
  t.after(() => f.room.clear());
  const get = (clean, core = "test-core") =>
    f.room.evidence.forSource("/Fixture.logicx", core, meta.pid, meta.outputDevice, {
      project: req.project,
      clean,
      m: {},
    }).audio;
  const a = await f.room.call(f.act(await f.plan()));
  assert.equal(a.controlledSolos, 2, JSON.stringify([a.code, a.message]));
  assert.equal(a.soloRestored, true);
  assert.equal(get(false).length, 0);
  assert.equal(get(true).length, 2);
  assert.equal(get(true, "different").length, 0);
  const b = await f.room.call(f.act(await f.plan()));
  assert.equal(b.controlledSolos, 2);
  f.room.breakSoloChain();
  const c = await f.room.call(f.act(await f.plan()));
  assert.equal(c.controlledSolos, 0);
  assert.equal(c.soloPending, 2);
  const other = setFixture(0, true);
  other.state.dirty = true;
  t.after(() => other.room.clear());
  const r = await other.room.call(other.act(await other.plan()));
  assert.equal(r.controlledSolos, 0);
});
test("a clean set cannot vouch for a later manual edit, nor can a failed control restore publish ordinary solos", async (t) => {
  for (const drift of [true, false]) {
    const f = setFixture(0, true);
    t.after(() => f.room.clear());
    Object.assign(f.state, { staysClean: true, drift });
    const out = await f.room.call(f.act(await f.plan()));
    const get = () =>
      f.room.evidence.forSource("/Fixture.logicx", "test-core", meta.pid, meta.outputDevice, {
        project: req.project,
        clean: true,
        m: {},
      }).audio;
    assert.equal(out.controlledSolos, drift ? 0 : 2);
    assert.equal(get().length, drift ? 0 : 2);
    f.state.dirty = true;
    const next = await f.room.call(f.act(await f.plan()));
    assert.equal(next.controlledSolos, 0);
  }
});
