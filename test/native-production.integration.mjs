// The exchange is real, confined to a temporary CLOSED package. Clock and audio
// come from a synthetic host. This test never opens Logic or requests playback.
import { strict as assert } from "node:assert";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, realpathSync, cpSync, readFileSync, rmSync } from "node:fs";
import { Masters } from "../src/master.ts";
import { Hearing } from "../src/hearing.ts";
import { SwitchConsent } from "../src/switch-consent.ts";
import { Details } from "../src/compact.ts";
import { wave, sine } from "./studio-fixtures.mjs";
import { template } from "../src/template.ts";
import { score } from "../src/score.ts";
import { runProbe } from "../src/response-check.ts";
import { sha } from "../src/local.ts";
import { validate } from "../src/catalog.ts";
const root = realpathSync(mkdtempSync(join(tmpdir(), "lp-probe-")));
const source = join(root, "验收.logicx"),
  core = join(source, "Alternatives/000/ProjectData");
const project = "p_0123456789abcdef0123";
let count = 0,
  interrupt = false;
const h = new Hearing(async (op, a) => {
  assert.equal(op, "hear");
  const ctx = {
    project,
    document: basename(source),
    pid: 55,
    source: "logic_process_output",
    plan: "native",
    scene: "s",
    playing: false,
    audioProcess: 77,
    outputDevice: 5,
    auditionReady: true,
    context: { documentPath: source, diskSHA256: sha(readFileSync(core)), dirty: false, solo: [] },
  };
  if (a.action === "status") return { status: "observed", ...ctx };
  assert(a.includeAudio && a.action === "audition" && a.allowSound);
  count++;
  if (interrupt && count === 2)
    return { status: "uncertain", code: "hear_restore", details: { stopConfirmed: true } };
  const data = readFileSync(wave(root, "sound" + count, 1, sine(count === 2 ? 1760 : 330), { rate: 24000 }));
  return {
    ...ctx,
    status: "verified",
    method: "audition",
    observedStart: { bar: 1, beat: 1 },
    sourceLevels: { silent: false },
    editedAfter: false,
    reviewRequired: false,
    playheadRestored: true,
    requestedMuteDuringTap: true,
    transportTouched: true,
    interaction: { mode: "background", activations: 0, unhiddenEvents: 0 },
    gainDb: 0,
    sampleRate: 24000,
    channels: 2,
    frames: 24000,
    firstDeviceFrame: 48000,
    endDeviceFrame: 72000,
    clockChecks: 2,
    capturedBlocks: 10,
    closed: true,
    sha256: sha(data),
    float32PlanarSHA256: "7".repeat(64),
    _audio: data.toString("base64"),
  };
});
const master = new Masters(h, new Details(), new SwitchConsent());
const run = async (op, a, s) => {
  const err = validate("logic_" + op, a);
  assert(!err, err);
  if (op === "hear") return h.call(a, s);
  assert.equal(op, "master");
  if (a.action === "apply") {
    const { project: id, ...rest } = a;
    assert.equal(id, project);
    const r = await master.call({ ...rest, closedOnly: true }, s);
    return { ...r, project, inLogic: r.status === "verified" };
  }
  return master.call(a, s);
};
try {
  const t = await template({ action: "standard" });
  cpSync(t.source, source, { recursive: true, errorOnExist: true, force: false });
  const s = await score({ action: "inspect", source });
  const track = s.tracks.find(
    (t) =>
      t.kind === "instrument" && s.regions.some((r) => r.track === t.id && r.kind === "midi" && r.start === 0),
  );
  const clip = s.regions.find((r) => r.track === track.id && r.kind === "midi" && r.start === 0);
  const edits = [
    { op: "replace", region: clip.id, noteRows: [[0, 60, 240, 77]] },
    {
      op: "automation",
      track: track.id,
      parameter: "volume",
      points: [
        { tick: 0, value: -6 },
        { tick: 480, value: -3 },
        { tick: 960, value: -6 },
      ],
    },
  ];
  const initial = await master.call({ action: "status", source });
  const plan = await master.call({ action: "preview", source, expectedDigest: initial.digest, edits });
  const stage = await master.call({ action: "stage", confirm: true, plan: plan.plan });
  const ready = await master.call({
    action: "apply",
    source,
    revision: stage.revision,
    expectedDigest: stage.digest,
    closedOnly: true,
    confirm: true,
  });
  assert.equal(ready.status, "verified", JSON.stringify(ready));
  const note = (await score({ source, action: "events", region: clip.id })).events[0];
  const mix = (await score({ source, action: "inspect" })).output.plugins.find((p) => p.slot >= 2 && !p.bypass);
  const lane = (await score({ source, action: "automation", track: track.id })).lanes.find(
    (l) => l.address === "0/7",
  );
  const operations = [
    { op: "patch", region: clip.id, patches: [{ key: note.key, set: { pitch: 62 } }] },
    { op: "bypass", track: "stereo-out", slot: mix.slot, expectedPluginDigest: mix.digest, enabled: true },
    {
      op: "patchAutomation",
      track: track.id,
      parameter: "volume",
      laneDigest: lane.digest,
      nodes: [{ tick: 480, value: -12 }],
    },
  ];
  for (const [i, edit] of [...operations, operations[0]].entries()) {
    count = 0;
    interrupt = i === 3;
    const a = {
      action: "probe",
      source,
      project,
      confirm: true,
      edits: [edit],
      expectedPID: 55,
      expectedDigest: ready.digest,
      allowCapture: true,
      allowSound: true,
      allowSystemPrompt: true,
      allowReload: true,
      bar: 1,
      durationMs: 1000,
    };
    assert.equal(validate("logic_production", a), undefined);
    const result = await master.testing(source, () => runProbe(a, h, run));
    assert.equal(result.status, interrupt ? "partial" : "verified", JSON.stringify(result));
    assert.equal(result.restored, true);
    assert.equal(count, interrupt ? 2 : 3);
    const restored = await master.call({ action: "status", source });
    assert.equal(restored.digest, ready.digest);
    assert.equal(restored.pending, false);
    assert.deepEqual(restored.recoveryPoints, ready.recoveryPoints);
  }
  console.log(
    "Closed master restored byte-for-byte for MIDI, FX and automation plus interrupted B capture. Previous checkpoints intact. Synthetic audio only.",
  );
} finally {
  master.shutdown();
  h.clear();
  rmSync(root, { recursive: true, force: true });
}
