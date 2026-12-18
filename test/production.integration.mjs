// Explicitly run against a locally captured template. Work on new copies only.
// Does not launch, switch projects, play, record, save or request permissions.
import { connect } from "./client.mjs";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { stage, wave, sine } from "./studio-fixtures.mjs";
const root = mkdtempSync(join(tmpdir(), "Logic Pilot score "));
let c = await connect();
const run = async (op, args) => {
  const out = await c.call(op, args);
  assert(["observed", "verified"].includes(out.status), JSON.stringify(out).slice(0, 480));
  return out;
};
try {
  const t = await run("template", { action: "standard" });
  const referencePath = wave(
    root,
    "reference",
    1.25,
    (time) => 0.05 * (Math.sin(220 * Math.PI * 2 * time) + Math.sin(330 * Math.PI * 2 * time)),
  );
  const brief = "验证键盘和混音参数的单次修改，保留复音。";
  const a = await run("production", { action: "plan", brief, referencePath });
  assert.equal(a.digest, t.manifest.package.digest);
  assert.equal(a.reference.origin, "reference_file");
  assert(a.reference.pitchSketch.notes.length >= 2);
  const keys = a.channels.find((x) => x.kind === "instrument" && x.regions.length);
  const directory = join(root, "candidate"),
    region = keys.regions[0].id;
  const note = { type: "note", tick: 41, pitch: 60, duration: 720, velocity: 43, channel: 1 };
  const template = {
    source: t.source,
    brief,
    expectedDigest: a.digest,
    referencePath,
    name: "复音检查",
    diskOnly: true,
    directory,
    edits: [
      { op: "replace", region, events: [note, { ...note, pitch: 64, channel: 2 }] },
      {
        op: "automation",
        track: keys.id,
        parameter: "volume",
        points: [
          { tick: 0, value: -9 },
          { tick: 1440, value: -12 },
        ],
      },
    ],
  };
  const p = await run("production", { ...template, action: "preview" });
  assert.equal(p.inLogic, false);
  assert.equal(p.audioVerified, false);
  assert.equal(
    (
      await c.call("production", {
        ...template,
        action: "build",
        brief: "另一个任务",
        confirm: true,
        plan: p.plan,
      })
    ).status,
    "refused",
  );
  assert(!existsSync(directory));
  const result = await run("production", { ...template, action: "build", confirm: true, plan: p.plan });
  await c.close();
  c = await connect();
  const source = result.output;
  const resumed = await run("production", { action: "resume", directory, source });
  assert.equal(resumed.projectDataChanged, false);
  assert.equal(resumed.history.brief, brief);
  assert.equal(resumed.replay, false);
  const audit = await run("production", { action: "audit", source, diskOnly: true });
  assert.equal(audit.readyForReview, true, JSON.stringify(audit.pending));
  assert.equal(audit.wholeMixVerified, false);
  assert.equal(audit.excerptVerified, false);
  assert(audit.pending.includes("logicOutput"));
  const events = await run("score", { action: "events", source, region });
  assert.equal(events.events.length, 2);
  const exp = await run("score", {
    source,
    action: "exportMidi",
    region,
    directory: join(root, "notes"),
    confirm: true,
  });
  assert.equal((await run("midi", { action: "read", path: exp.output })).totalNotes, 2);
  const midiPath = join(root, "channels.mid");
  const assignments = a.channels.filter((t) => t.kind === "instrument").slice(0, 2);
  await run("midi", {
    action: "compose",
    ppq: 960,
    bpm: 120,
    output: midiPath,
    tracks: assignments.map((t, i) => ({
      name: t.name,
      notes: [{ pitch: 60 + i, velocity: 51, start: 0.5, duration: 0.5 }],
    })),
  });
  const mixSource = await stage(
    c,
    root,
    [
      { name: assignments[0].name, path: wave(root, "soft", 1.5, sine(330, 0.03)), role: "lead" },
      { name: assignments[1].name, path: wave(root, "loud", 1.5, sine(110, 0.25)), role: "bass" },
    ],
    "mix-source",
  );
  const sync = {
    brief: "同步键盘和贝斯，控制动态",
    name: "多轨试验",
    source: t.source,
    expectedDigest: t.manifest.package.digest,
    diskOnly: true,
    midiPath,
    mixSource,
    directory: join(root, "multitrack"),
  };
  const syncPreview = await run("production", { action: "preview", ...sync });
  assert.equal(syncPreview.midi.report.length, 2);
  assert.equal(syncPreview.mix.mapped.length, 2);
  assert(syncPreview.mix.edits.some((x) => x.op === "mix"));
  const nativeMix = await run("production", {
    action: "build",
    ...sync,
    plan: syncPreview.plan,
    confirm: true,
  });
  const rows = (await run("score", { action: "inspect", source: nativeMix.output })).regions;
  assert.equal(rows.filter((x) => x.notes === 1).length, 2);
  const delivery = {
    source,
    directory: join(root, "delivery"),
    name: "独立工程",
    expectedDigest: audit.digest,
    diskOnly: true,
  };
  const d = await c.call("production", { ...delivery, action: "previewDelivery", reply: "brief" });
  assert.equal(d.code, "production_review");
  assert.equal(d.readyForDelivery, false);
  assert(d.blockers.includes("currentLogicAudio") && d.blockers.includes("nativePerformance"));
  assert(d.nativeReport.issues.some((i) => i.code === "test_midi_response"));
  const refused = await c.call("production", { ...delivery, action: "deliver", plan: "fake", confirm: true });
  assert.equal(refused.delivered, false);
  assert(!existsSync(delivery.directory));
  // Simulate an independent metadata edit and a changed recovery record.
  writeFileSync(join(source, "external-change"), "changed");
  assert.equal((await run("production", { action: "resume", directory, source })).packageChanged, true);
  const damaged = JSON.parse(readFileSync(result.resumeFile));
  damaged.data.brief = "tampered";
  writeFileSync(result.resumeFile, JSON.stringify(damaged));
  assert.equal((await c.call("production", { action: "resume", directory, source })).status, "refused");
  assert.equal(
    t.manifest.package.digest,
    (await run("template", { action: "standard" })).manifest.package.digest,
  );
  console.log(
    "MCP production plan, reference, native package, restart, audit, MIDI, refusal of offline-only delivery, stale input and recovery checks passed.",
    JSON.stringify(audit.pending),
  );
} finally {
  await c.close();
  rmSync(root, { recursive: true, force: true });
}
