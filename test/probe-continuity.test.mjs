// No native bridge or user files. The simulated host returns new document
// tokens on both exchanges, just as Logic does on reopening the same package.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runProbe } from "../src/response-check.ts";
import { ProductionEvidence, nativeQuality } from "../src/native-quality.ts";
import { projectModel } from "../src/score-format.ts";
import { eventKey } from "../src/score-events.ts";
import { fixture } from "./score-fixtures.mjs";
import { sha } from "../src/local.ts";
import { validate } from "../src/catalog.ts";

const source = "/test/Master.logicx",
  bytes = fixture(),
  m = projectModel(bytes);
const original = sha(bytes),
  variant = sha("variant"),
  payload = sha("original package"),
  routeInstance = "host-device";
const c = m.clips.find((c) => c.words?.[0]?.event.type === "note");
const edit = { op: "patch", region: c.id, patches: [{ key: eventKey(c.words[0], 0), set: { pitch: 64 } }] };
function meta(project, solo, core = original) {
  return {
    source: "logic_process_output",
    method: "audition",
    pid: 42,
    audioProcess: 135,
    outputDevice: 93,
    project,
    receipt: solo ?? "mix",
    context: {
      documentPath: source,
      dirty: !!solo,
      diskSHA256: core,
      routeInstance,
      solo: solo ? [solo] : [],
      soloTrack: solo,
    },
    editedAfter: !!solo,
    playheadRestored: true,
    reviewRequired: false,
    observedStart: { bar: 1, beat: 1 },
    sourceLevels: { silent: false },
    sampleRate: 8000,
    frames: 8000,
    gainDb: 0,
  };
}
function setup() {
  const evidence = new ProductionEvidence();
  for (let i = 0; i < 40; i++) assert(evidence.controlledSolo(meta("p0", "voice-" + i), new Map()));
  const read = (project, live = {}, core = original, pid = 42, device = 93) =>
    evidence.forSource(source, core, pid, device, { project, clean: true, m, payload, routeInstance, ...live });
  return { evidence, read };
}
async function trial(evidence, round = 0, options = {}) {
  let swaps = 0,
    played = 0,
    reads = 0,
    sample;
  const token = () => "p" + (2 * round + swaps);
  const version = () => (swaps === 1 ? variant : original);
  const h = {
    evidence,
    signalForProbe() {
      return sample;
    },
    async call(a) {
      assert.equal(a.action, "forget");
    },
  };
  const inspect = async () => ({ digest: "disk", payloadDigest: payload, projectDataSHA256: original, bytes });
  const run = async (op, a) => {
    if (op === "master") {
      const info = () => ({
        master: source,
        digest: swaps === 1 ? "B" : "disk",
        payloadDigest: swaps === 1 ? "BB" : swaps === 2 && options.drift ? "other" : payload,
        projectDataSHA256: version(),
        autosaveState: "none",
      });
      if (a.action === "status") return { status: "observed", ...info() };
      if (a.action === "preview" || a.action === "restorePreview")
        return { status: "observed", plan: "plan", candidateSHA256: swaps ? original : variant };
      if (a.action === "stage")
        return {
          status: "verified",
          ...info(),
          revision: "revision",
          candidateSHA256: swaps ? original : variant,
        };
      assert.equal(a.action, "apply");
      assert.equal(a.project, token());
      swaps++;
      return {
        status: "verified",
        ...info(),
        inLogic: true,
        project: token(),
        recoveryPoints: [{ id: "point" }],
      };
    }
    assert.equal(op, "hear");
    assert.equal(a.project, token());
    if (a.action === "status") reads++;
    const state = meta(token(), undefined, version());
    state.localOnly = true;
    if (options.missing) delete state.context.routeInstance;
    if (swaps === 2) {
      if (options.rebuilt) state.audioProcess = 134;
      if (options.unstable && reads >= 4) state.audioProcess = 133;
      if (options.newDevice) state.outputDevice = 94;
      if (options.restarted) state.context.routeInstance = "different-host";
      if (options.dirty) state.context.dirty = true;
      if (options.changedPath) state.context.documentPath = "/test/Other.logicx";
      if (options.newPID) state.pid = 43;
    }
    if (a.action === "status")
      return {
        ...state,
        status: "observed",
        auditionReady: true,
        scene: "scene" + swaps,
        plan: "plan" + reads,
      };
    assert.equal(a.action, "audition");
    assert.equal(a.plan, "plan" + reads);
    const pcm = Buffer.alloc(44 + state.frames * 4);
    for (let i = 0; i < state.frames; i++) {
      const x = Math.round((swaps === 1 ? 8000 : 1800) * Math.sin(i / 9));
      pcm.writeInt16LE(x, 44 + 4 * i);
      pcm.writeInt16LE(x, 46 + 4 * i);
    }
    sample = { bytes: pcm, meta: { ...state, sha256: sha(pcm) } };
    played++;
    return { ...state, status: "verified" };
  };
  const result = await runProbe(
    {
      source,
      expectedPID: 42,
      expectedDigest: "disk",
      project: token(),
      edits: [edit],
      bar: 1,
      durationMs: 1000,
    },
    h,
    run,
    undefined,
    (project) => project === token() && !options.otherTask,
    inspect,
  );
  return { result, swaps, reads, played };
}
test("40 controlled solos survive three exact round trips, only after clean verification", async () => {
  const { evidence, read } = setup();
  assert.equal(read("p0").audio.length, 40);
  assert.equal(read("p2").audio.length, 0);
  for (let n = 0; n < 3; n++) {
    const { result, swaps, played } = await trial(evidence, n);
    assert.equal(result.status, "verified", JSON.stringify(result));
    assert.equal(swaps, 2);
    assert.equal(played, 3);
    assert.equal(result.continuedSolos, 40);
    assert.equal(read(result.project).audio.length, 40);
    assert.equal(read(result.project, { clean: false }).audio.length, 0);
  }
  assert.equal(read("p6").probes.length, 3);
  assert.equal(read("p6", { routeInstance: "restarted" }).audio.length, 0);
  assert.equal(read("p6", { payload: "manual change" }).audio.length, 0);
  assert.equal(read("p6", {}, "new music").audio.length, 0);
  assert.equal(read("p6", {}, original, 42, 94).audio.length, 0);
  assert.equal(read("p6", {}, original, 43).audio.length, 0);
  assert.equal(read("p5").audio.length, 0);
  evidence.remove("voice-1");
  assert.equal(read("p6").audio.length, 39);
  evidence.clear();
  assert.equal(read("p6").audio.length, 0);
});
test("fresh audio process object needs two identical route observations and no additional playback", async () => {
  const { evidence, read } = setup();
  const { result, played, reads } = await trial(evidence, 0, { rebuilt: true });
  assert.equal(result.status, "verified", JSON.stringify(result));
  assert.equal(result.audioProcessRebound, true);
  assert.equal(read("p2").audio.length, 40);
  assert.equal(played, 3);
  assert.equal(reads, 4);
});
test("interrupted, ambiguous and unrelated restores cannot adopt solo receipts", async () => {
  for (const opt of [
    "unstable",
    "missing",
    "newDevice",
    "restarted",
    "newPID",
    "dirty",
    "drift",
    "changedPath",
  ]) {
    const { evidence, read } = setup();
    const { result, played } = await trial(evidence, 0, { rebuilt: true, [opt]: true });
    assert.equal(result.status, "partial", opt);
    assert.equal(played, 2, opt);
    assert.equal(read("p2").audio.length, 0, opt);
    assert.equal(read("p2").probes.length, 0, opt);
  }
  const { evidence, read } = setup();
  const { result } = await trial(evidence, 0, { otherTask: true });
  assert.equal(result.status, "partial");
  assert.equal(read("p2").probes.length, 0);
  assert.equal(read("p2").audio.length, 0);
});
test("handoff diagnostic tells clients exactly which field to omit", () => {
  const end = { action: "finish", handoff: true };
  assert(!validate("logic_progress", end));
  assert.match(
    validate("logic_progress", { ...end, milestone: { stage: "delivery", decision: "handoff" } }),
    /omit milestone/,
  );
});

test("window drift reproduces 39 missing voices and exact recovery resolves only the eligible ones", async () => {
  const { evidence, read } = setup();
  const model = projectModel(fixture());
  const seed = model.clips[0],
    unit = Buffer.alloc(206);
  unit[4] = 1;
  unit.write("Alchemy", 120);
  model.tracks = Array.from({ length: 40 }, (_, i) => ({
    ...seed.track,
    plugins: [{ p: unit, header: Buffer.alloc(36) }],
    id: i ? "key" + i : seed.track.id,
    row: i + 1,
    name: "voice-" + i,
  }));
  model.clips = model.tracks.map((track, i) => ({ ...seed, track, id: "part" + i }));
  const report = (id) => nativeQuality(model, {}, undefined, read(id));
  assert.equal(report("p0").signals.controlledSolos, 40);
  const { result } = await trial(evidence, 0);
  assert.equal(result.status, "verified");
  const unrelated = report("unrelated");
  assert.equal(unrelated.signals.soloPending, 39);
  assert.equal(unrelated.issues.filter((v) => v.code === "verify_voice").length, 39);
  const scoped = report("p2");
  assert.equal(scoped.signals.controlledSolos, 40);
  assert.equal(scoped.signals.soloPending, 0);
  assert(!scoped.issues.some((v) => v.code === "verify_voice"));
  // Rebinding is not full-song playback, section review, or a certification.
  assert.equal(scoped.eligible, false);
  assert.equal(scoped.listening.complete, false);
});
