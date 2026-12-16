import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeMidi } from "midi-file";
import { compose } from "../src/midi.ts";
import { syncNotes, diffNotes } from "../src/note-sync.ts";
import { validate } from "../src/catalog.ts";
import { liveCommand } from "../src/progress.ts";
import { Engine } from "../src/engine.ts";
const root = mkdtempSync(join(tmpdir(), "note-delta-"));
after(() => rmSync(root, { recursive: true, force: true }));
const n = (start, pitch, velocity, duration = 1, channel = 1) => ({
  start,
  pitch,
  velocity,
  duration,
  channel,
});
const base = [n(0, 51, 50), n(1, 65, 90)];
const rows = (notes) => notes.map((note, i) => ({ ...note, row: i + 1 }));
const file = (name, notes) => {
  const path = join(root, name + ".mid");
  writeFileSync(path, Buffer.from(writeMidi(compose({ tracks: [{ name: "fixture", notes }], bpm: 120 }))));
  return path;
};
test("three-way note review preserves hand edits and identifies conflicts without chord guesses", () => {
  const actual = rows([n(0, 51, 63), base[1]]);
  const goal = [n(0, 51, 30), n(1, 67, 88)];
  const result = diffNotes(base, goal, actual, false);
  assert.equal(result.allowed, false);
  assert.equal(result.conflicts.length, 1);
  const safe = diffNotes(base, goal, actual, true);
  assert.equal(safe.allowed, true);
  assert.deepEqual(safe.final, rows([actual[0], goal[1]]));
  assert.deepEqual(
    safe.moves.map((m) => m.field),
    ["velocity", "pitch"],
  );
  const chord = [n(0, 62, 60), n(0, 73, 90)];
  assert.throws(() => diffNotes(chord, [n(0, 63, 60), chord[1]], rows(chord), false), /pair|simultaneous/);
  const vel = diffNotes(chord, [n(0, 62, 72), chord[1]], rows([...chord].reverse()), false);
  assert.equal(vel.moves[0].row, 2);
  for (const edits of [
    [base[0]],
    [n(0, 51, 50, 2), base[1]],
    [n(0.05, 51, 50), base[1]],
    [n(0, 51, 50, 1, 2), base[1]],
  ])
    assert.throws(() => diffNotes(base, edits, rows(base), false));
  const overlapping = [n(0, 50, 50, 2), n(1, 55, 70)];
  assert.throws(
    () => diffNotes(overlapping, [n(0, 55, 50, 2), n(1, 60, 70)], rows(overlapping), false),
    /temporarily overlap/,
  );
  const many = Array.from({ length: 13 }, (_, i) => n(i, 72, 80));
  assert.throws(
    () =>
      diffNotes(
        many,
        many.map((t) => ({ ...t, velocity: 70 })),
        rows(many),
        false,
      ),
    /12/,
  );
});
test("MIDI file pair through a simulated event list rejects stale plans, requires silence and verifies the entire final note set", async () => {
  const a = {
    project: "p",
    track: "t",
    region: "r",
    window: "w",
    regionName: "fixture",
    originBar: 2,
    division: 16,
    meter: "4/4",
    bpm: 120,
    path: file("base", base),
    targetPath: file("next", [base[0], n(1, 67, 81)]),
    trackIndex: 2,
  };
  let state = "s1",
    writes = 0,
    inject = false;
  const events = base.map((n, i) => ({
    row: i + 1,
    Status: "Note",
    ChRaw: 1,
    pitch: n.pitch,
    velocity: n.velocity,
    Position: [2, i + 1, 1, 1],
    Length: [0, 1, 0, 0],
  }));
  const run = async (op, args, signal, cooperate) => {
    assert.equal(op, "notes");
    assert.equal(cooperate, true);
    if (args.action === "previewSync") return { status: "observed", events: structuredClone(events), state };
    assert.equal(args.action, "applySync");
    assert.equal(args.state, state);
    writes++;
    const out = structuredClone(events);
    for (const change of args.changes) {
      assert.equal(change.expected, out[change.row - 1][change.field]);
      out[change.row - 1][change.field] = change.value;
    }
    if (inject) out[0].Length = [0, 2, 0, 0];
    return { status: "verified", completed: args.changes.length, events: out };
  };
  const call = async (action, extra = {}) => syncNotes({ ...a, action, ...extra }, undefined, run);
  assert.equal(liveCommand("notes", "applySync"), true);
  const p = await call("previewSync");
  assert.equal(p.status, "observed", p.message);
  assert.equal(p.moves.length, 2);
  state = "s2";
  assert.equal((await call("applySync", { plan: p.plan, confirm: true })).status, "refused");
  assert.equal(writes, 0);
  const { plan } = await call("previewSync");
  assert.equal((await call("applySync", { plan, confirm: true })).status, "verified");
  inject = true;
  const unexpected = await call("applySync", { plan, confirm: true });
  assert.equal(unexpected.status, "partial");
  assert.equal(unexpected.retryWithoutInspection, false);
  const changed = await syncNotes({ ...a, action: "previewSync" }, undefined, async () => ({
    status: "refused",
    code: "revision_window",
  }));
  assert.equal(changed.code, "revision_window");
  assert.ok(validate("logic_notes", { ...a, action: "applySync", confirm: true }));
  assert.equal(
    (await new Engine(true).call("logic_notes", { ...a, action: "applySync", confirm: true, plan })).code,
    "read_only",
  );
});

test("Exact nondecimal ticks round-trip without masking a real one-tick discrepancy", async () => {
  const { sameGrid } = await import("../src/note-sync.ts");
  const base = { channel: 1, row: 1, velocity: 42, pitch: 42, start: 486 / 960, duration: 247 / 960 };
  const smf = { ...base, duration: 0.25729167 };
  assert(sameGrid([base], [smf]));
  assert(!sameGrid([base], [{ ...smf, duration: 248 / 960 }]));
  assert(!sameGrid([base], [{ ...smf, velocity: 41 }]));
});
