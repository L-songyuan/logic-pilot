import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fixture, track, saveFixture } from "./score-fixtures.mjs";
import { projectModel, pack, sequence, serial } from "../src/score-format.ts";
import { editScore } from "../src/score-edit.ts";
import { projectRange, capacity } from "../src/score-safety.ts";
import { batchRecovery } from "../src/batch-recovery.ts";
import { Engine } from "../src/engine.ts";
import { validate } from "../src/catalog.ts";

test("partial mix uses fresh observed values including a rounded move, never overwriting subsequent edits", () => {
  const moves = Array.from({ length: 20 }, (_, i) => ({
    track: "t" + i,
    name: "Fader " + i,
    field: "volume",
    before: -10.6,
    target: -12.5,
  }));
  const results = moves.slice(0, 9).map((m, i) => ({
    track: m.track,
    status: i < 8 ? "verified" : "unverified",
    observedValue: i < 8 ? -12.5 : -12.6,
  }));
  const response = { status: "partial", results, attempted: 9 };
  const snapshot = { tracks: moves.map((m, i) => ({ ...m, volumeDb: results[i]?.observedValue ?? m.before })) };
  const a = batchRecovery(moves, response, snapshot);
  assert.deepEqual([a.verified.length, a.review.length, a.unsent.length, a.changes.length], [8, 1, 11, 9]);
  assert.deepEqual(a.changes[0], {
    track: "t8",
    field: "volume",
    expectedName: "Fader 8",
    expected: -12.6,
    target: -10.6,
  });
  snapshot.tracks[1].volumeDb = -4;
  snapshot.tracks[2].name = "Changed";
  const b = batchRecovery(moves, { ...response, attempted: 10 }, snapshot);
  assert.equal(b.unsent.length, 10);
  assert.equal(b.review.length, 4);
  assert.equal(b.changes.length, 7);
  assert.equal(batchRecovery(moves, response).changes.length, 0);
});
test("project end uses three exact fractional mirrors, preflights tail and extends only by explicit request", async () => {
  const m = projectModel(fixture()),
    p = m.rs[0].p;
  const ticks = 46114.760025024414,
    raw = BigInt(Math.round(ticks * 2 ** 32));
  for (const off of [380, 1080]) p.writeBigUInt64LE(raw + (38400n << 32n), off);
  sequence(m.find("qeSM", 4)).rest.writeBigUInt64LE(raw, 56);
  const input = pack(m.format);
  const args = { edits: [{ op: "move", region: "m24", tick: 61440 }], tailTicks: 960 };
  const preview = await editScore(input, args);
  assert.equal(preview.range.endTick, ticks);
  assert.equal(preview.range.overflow, true);
  assert.equal(preview.range.requiredEnd, preview.range.contentEnd + 960);
  const next = await editScore(input, { ...args, extendEndTick: preview.range.requiredEnd });
  assert.equal(next.range.overflow, false);
  assert.equal(projectRange(projectModel(next.bytes)).endTick, preview.range.requiredEnd);
  await assert.rejects(editScore(input, { extendEndTick: 4096 }), /later project end/);
  p[380] ^= 1;
  assert.equal(projectRange(m).endTick, null);
  await assert.rejects(editScore(pack(m.format), { extendEndTick: 80000 }), /inconsistent/);
});
test("MIDI allocation crosses 255 with independent keys and intact automation", async () => {
  const edits = Array.from({ length: 256 }, (_, i) => ({
    op: "create",
    track,
    region: "m24",
    tick: (i + 1) * 3840,
    length: 3840,
    name: "Test " + i,
    noteRows: [[0, 67, 240, 41]],
  }));
  const bytes = fixture(),
    prior = projectModel(bytes);
  const next = projectModel((await editScore(bytes, { edits })).bytes);
  assert.equal(capacity(prior).available - capacity(next).available, 256);
  const ids = next.rs.filter((r) => r.tag === "qSvE" && r.role === 23).map(serial);
  assert(Math.max(...ids) > 255);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(next.find("qSvE", 28).p, prior.find("qSvE", 28).p);
  await assert.rejects(
    editScore(bytes, { edits: [edits[0], { ...edits[1], track: "$later" }] }),
    /Edit 2.*\$later/,
  );
});
test("revision and batch checks stay read-only, pinned to one saved package, with paged differences", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "score-read-"));
  const source = saveFixture(dir),
    e = new Engine(true);
  t.after(() => {
    e.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const inspect = { action: "inspect", source };
  const first = await e.call("logic_score", inspect);
  assert.equal(first.status, "observed", JSON.stringify(first).slice(0, 200));
  assert.match(first.revision, /^[a-f0-9]{64}$/);
  const same = await e.call("logic_score", { ...inspect, ifRevision: first.revision });
  assert(same.unchanged && !same.regions);
  const q = {
    source,
    action: "readBatch",
    expectedDigest: first.digest,
    checks: [{ region: "m24", eventCount: 1 }, { region: "m24", eventCount: 2 }, { region: "m9999" }],
    onlyDifferences: true,
    limit: 1,
  };
  const r = await e.call("logic_score", q);
  assert.equal(r.status, "observed", JSON.stringify(r));
  assert.deepEqual([r.count, r.mismatches, r.unreadable, r.results[0].index, r.nextOffset], [3, 2, 1, 1, 1]);
  const end = await e.call("logic_score", { ...q, offset: r.nextOffset });
  assert.equal(end.results[0].index, 2);
  assert.equal(end.resultsSHA256, r.resultsSHA256);
  assert.equal(end.more, false);
  assert.notEqual((await e.call("logic_score", { ...q, expectedDigest: "0".repeat(64) })).status, "observed");
  assert(validate("logic_score", { ...q, limit: 201 }));
});

test("a changed checkpoint never sends a save and surfaces both package digests", async () => {
  const { projectCommit } = await import("../src/session-project.ts");
  let calls = 0;
  const result = await projectCommit(
    { action: "save", args: { project: "p" }, preview: { sourceDigest: "old" } },
    async (op, a) => {
      assert.equal(a.action, "checkpoint");
      calls++;
      return { status: "verified", checkpoint: "test", sha256: "current" };
    },
    async () => assert.fail("unexpected dispatch"),
    {},
  );
  assert.equal(calls, 1);
  assert.equal(result.saveSent, false);
  assert.equal(result.expectedDigest, "old");
  assert.equal(result.actualDigest, "current");
});
test("unknown routes and orphan stack children stay flagged", async () => {
  const { auditRoutes } = await import("../src/score-safety.ts");
  const m = projectModel(fixture());
  const t = m.tracks[0];
  t.rowRecord.p.writeUInt16LE(1, 14);
  t.strip.p.writeInt16LE(32, 92);
  const result = auditRoutes(m);
  assert.equal(result.verifiedStackChildren, 0);
  assert(result.issues.some((v) => v.track === track && v.reason === "missing_or_ambiguous_bus"));
});
