import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Diagnostics } from "../src/diagnostics.ts";
import { sessionResult } from "../src/diagnostic-events.ts";
import { IncrementalReads } from "../src/incremental.ts";

const tracks = Array.from({ length: 48 }, (_, i) => ({ track: "t_" + i, name: "header " + i, solo: false }));
const view = {
  status: "observed",
  project: "p_a",
  tracks,
  active: true,
  hidden: false,
  pid: 42,
  temporaryProject: false,
  blockingWindow: "w_1",
  transport: { playing: false },
  windows: [{ edited: true }],
  edited: true,
};
test("fresh observations keep controls, require exact identity and support forced or legacy reads", () => {
  const reader = new IncrementalReads();
  const read = (opts = {}, out = view, enabled = true) => reader.reply("logic_snapshot", opts, out, enabled);
  const first = read({ incremental: true });
  assert.equal(first.tracks, tracks);
  const same = read();
  assert.equal(same.unchanged, true);
  assert.equal(same.tracks, undefined);
  for (const key of Object.keys(view).filter((k) => k !== "tracks")) assert.deepEqual(same[key], view[key]);
  assert.equal(read({ full: true }).tracks, tracks);
  assert.equal(read({ ifRevision: first.revision }, view, false).unchanged, true);
  assert.equal(read({ ifRevision: "different" }).tracks, tracks);
  assert.equal(read({}, view, false).tracks, tracks);
  assert.equal(read({ limit: 23 }).tracks, tracks);
  assert.equal(read({}, { ...view, project: "p_b" }).tracks, tracks);
  assert.equal(new IncrementalReads().reply("logic_snapshot", {}, view).tracks, tracks);
  assert.deepEqual(read({}, { status: "refused", code: "busy" }), { status: "refused", code: "busy" });
  assert.equal(reader.reply("logic_tracks", { action: "mute" }, view), view);
  const changed = read({}, { ...view, blockingWindow: "w_2" });
  assert.notEqual(changed.revision, first.revision);
  assert.equal(changed.blockingWindow, "w_2");
  assert(!changed.unchanged);
  for (let i = 0; i < 25; i++) read({ limit: 100 + i });
  assert.equal(read().tracks, tracks);
  reader.clear();
  assert.equal(read().tracks, tracks);
});

test("only smaller, ID-stable updates use the prior revision and changed records", () => {
  for (const [name, action, section, idKey] of [
    ["logic_snapshot", undefined, "tracks", "track"],
    ["logic_tracks", "list", "tracks", "track"],
    ["logic_regions", "list", "regions", "region"],
    ["logic_score", "inspect", "regions", "id"],
  ]) {
    const r = new IncrementalReads();
    const rows = tracks.map(({ track, ...t }) => ({ ...t, [idKey]: track }));
    const read = (list, offset = 0) =>
      r.reply(
        name,
        { action, offset },
        { status: "observed", project: "p_a", path: "/demo.logicx", digest: "A", [section]: list },
      );
    const first = read(rows);
    rows[21].solo = true;
    const delta = read(rows);
    assert.equal(delta.baseRevision, first.revision);
    assert.notEqual(delta.revision, first.revision);
    assert.deepEqual(delta.changes[section], { idKey, total: rows.length, changed: [rows[21]] });
    assert.equal(delta[section], undefined);
    assert.equal(read(rows).revision, delta.revision);
    assert.equal(read(rows, 10)[section], rows);
    assert(!read(rows.slice().reverse()).delta);
    assert(!read([rows[0], rows[0]]).delta);
    assert(!read(rows.slice(0, 1)).delta);
    assert(!read([{ ...rows[0], solo: true }]).delta);
  }
});

test("private diagnostic events link jobs and count audited outcomes without storing source content", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "diag-"));
  const first = new Diagnostics("test", root, false, false);
  const next = new Diagnostics("test", root, false, false);
  t.after(() => {
    first.close();
    next.close();
    rmSync(root, { recursive: true, force: true });
  });
  const secret = "PRIVATE_OUTPUT_FILENAME_EXAMPLE";
  const bounceId = "abc01001-7390-4234-8fe9-33ca679c6809";
  const record = (name, action, out, args = {}, d = next) =>
    d.record(
      "logic_" + name,
      { action, ...args },
      "script",
      () => ({}),
      async () => ({ ...out, path: secret }),
    );
  await record(
    "files",
    "save",
    { status: "unverified", bounceId, phase: "accepted", submission: "sent" },
    {},
    first,
  );
  await record(
    "bounce",
    "status",
    { status: "verified", phase: "completed", bounceId: bounceId.toUpperCase() },
    { bounceId },
  );
  await record("master", "recover", { status: "verified", recoveryPhase: "reattached" });
  await record("production", "probe", {
    status: "verified",
    restored: true,
    probeKind: "midi",
    alignment: {
      accepted: true,
      confidence: 0.943,
      offsets: [0, -256, 20],
      reason: "shared_anchor",
      commonFrames: 40000,
      track: secret,
    },
    raw: { passed: false, delta: 0.32, drift: 0.14, path: secret },
  });
  await record("production", "certify", {
    status: "refused",
    nativeReport: {
      signals: { controlledSolos: 7, soloPending: 2 },
      issues: [{ code: "verify_voice", track: secret }, { code: "verify_voice" }, { code: secret }],
      warnings: [{ code: "shared_instrument_setting", track: secret }, { code: secret }],
    },
  });
  await record("production", "previewArchive", { status: "observed", copies: 42 });
  await record("production", "archive", { status: "verified", copies: 6 });
  await record("production", "cleanup", { status: "partial", completed: [secret], files: [secret, secret] });
  await record("production", "restore", { status: "verified", completed: [secret] });
  await record("production", "probe", {
    status: "partial",
    alignment: { accepted: false, reason: secret, confidence: secret, offsets: [0, secret, 1] },
  });
  await record("bounce", "status", { status: "uncertain", phase: secret, submission: secret }, { bounceId });
  await next.record(
    "logic_session",
    { action: "commit" },
    "script",
    () => ({}),
    async () => {
      sessionResult("batch", "apply", { status: "verified", name: secret });
      return { status: "verified" };
    },
  );
  const s = next.query({ action: "summary" });
  const rows = next.query({ action: "events", limit: 20 }).events.reverse();
  assert.equal(s.entries.script, 12);
  assert.equal(s.steps[0].tool, "logic_batch");
  assert.equal(s.bounceJobs, 1);
  assert.equal(rows[0].needsReview, false);
  assert.equal(rows[0].details.phase, "accepted");
  assert.match(rows[0].details.bounceKey, /^[a-f0-9]{16}$/);
  assert.equal(rows[0].details.bounceKey, rows[1].details.bounceKey);
  assert.equal(rows[2].details.recoveryPhase, "reattached");
  assert.equal(rows[3].details.alignment.confidence, 0.943);
  assert.deepEqual(rows[3].details.alignment.offsets, [0, -256, 20]);
  assert.equal(rows[3].details.raw.passed, false);
  assert.equal(rows[4].details.controlledSolos, 7);
  assert.equal(rows[4].details.soloPending, 2);
  assert.deepEqual(s.issuesByCode, { verify_voice: 2 });
  assert.deepEqual(s.warningsByCode, { shared_instrument_setting: 1 });
  assert.deepEqual([s.archivedFiles, s.quarantinedFiles, s.restoredFiles], [6, 1, 1]);
  for (const raw of [secret, bounceId, bounceId.toUpperCase()]) {
    assert(!JSON.stringify([s, rows]).includes(raw));
    for (const file of readdirSync(join(root, "Diagnostics")))
      assert(!readFileSync(join(root, "Diagnostics", file)).includes(raw));
  }
});
