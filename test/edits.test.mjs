import { test } from "node:test";
import assert from "node:assert/strict";
import { Engine } from "../src/engine.ts";
import { EditReceipts } from "../src/edits.ts";
import { validate } from "../src/catalog.ts";
import { stamp } from "../src/progress.ts";
import { connect } from "./client.mjs";

const operation = { project: "p", track: "t", expectedName: "Keys", region: "r", operation: "trimEnd", bar: 7 };
const mapped = {
  ...operation,
  bar: undefined,
  operation: "duplicate",
  route: "assignment",
  destination: "m",
  binding: "token",
  expectedTitle: "Repeat Regions/Cells/Events",
  learned: true,
};
delete mapped.bar;

test("named edits, input readiness and history layout pairs require precise parameters", () => {
  for (const a of [
    { ...operation, action: "apply", plan: "p" },
    { ...operation, action: "preview", region: "" },
    { ...operation, action: "preview", bar: 0 },
    { ...operation, action: "preview", operation: "duplicateTrack" },
    { ...operation, action: "preview", operation: "moveToPlayhead" },
    { ...mapped, action: "preview", learned: false },
    { ...mapped, action: "apply", plan: "p", confirm: true, operation: "split" },
    { project: "p", action: "preview", operation: "captureMIDI", track: "t", expectedName: "Keys" },
    { project: "p", action: "restore", receipt: "x", confirm: true, bar: 5 },
    { project: "p", action: "restore", receipt: "x", confirm: true, expectedLayout: "forged" },
  ])
    assert.ok(validate("logic_edit", a), JSON.stringify(a));
  assert.equal(validate("logic_edit", { ...operation, action: "preview" }), undefined);
  assert.equal(validate("logic_edit", { ...mapped, action: "preview" }), undefined);
  assert.ok(validate("logic_history", { action: "undo", expectedLayout: "layout_test" }));
  assert.ok(validate("logic_mapping", { action: "learn", command: "record", learning: true, confirm: true }));
  for (const action of ["monitor", "arm", "power", "freeze", "protect"]) {
    const request = {
      action,
      project: "p",
      track: "t",
      expectedName: "Keys",
      expectedEnabled: false,
      enabled: true,
      confirm: true,
    };
    assert.ok(validate("logic_tracks", { ...request, confirm: false }));
    if (["monitor", "arm"].includes(action)) {
      assert.ok(validate("logic_tracks", request));
      assert.ok(validate("logic_tracks", { ...request, allowInput: true }));
    }
    assert.equal(validate("logic_tracks", { ...request, allowInput: true, allowSound: true }), undefined);
  }
});
test("new write routes never bypass the read-only server", async () => {
  const e = new Engine(true);
  for (const [name, a] of [
    ["edit", { ...operation, action: "apply", plan: "fake", confirm: true }],
    ["edit", { project: "p", action: "restore", receipt: "token", confirm: true }],
    [
      "mapping",
      {
        action: "learn",
        project: "p",
        operation: "duplicate",
        destination: "m",
        expectedTitle: "X",
        learning: true,
        confirm: true,
      },
    ],
    [
      "mapping",
      {
        action: "attest",
        project: "p",
        operation: "duplicate",
        destination: "m",
        expectedTitle: "X",
        learned: true,
        confirm: true,
      },
    ],
    [
      "tracks",
      {
        project: "p",
        action: "arm",
        expectedName: "x",
        track: "t",
        enabled: true,
        expectedEnabled: false,
        allowInput: true,
        allowSound: true,
        confirm: true,
      },
    ],
    ["surface", { project: "p", session: "x", action: "createMarker", bar: 1, beat: 1, confirm: true }],
  ]) {
    const r = await e.call("logic_" + name, a);
    assert.equal(r.code, "read_only", JSON.stringify(r));
    assert.deepEqual(r.dispatched, []);
  }
});
test("restore receipts are scoped, opaque and never replayed after an ambiguous write", async () => {
  let calls = 0;
  const editor = new EditReceipts(async (op, a) => {
    calls++;
    assert.equal(op, "edit");
    if (a.action === "restore") {
      assert.equal(a.fromBar, 5);
      assert.equal(a.toBar, 9);
      return { status: "unverified", retryWithoutInspection: false };
    }
    return { status: "verified", _restore: { project: "p", fromBar: 5, toBar: 9 } };
  });
  const r = await editor.run({ action: "apply" });
  assert.ok(r.receipt);
  assert.ok(!("_restore" in r));
  const a = { action: "restore", project: "p", receipt: r.receipt, confirm: true };
  assert.equal((await editor.run({ ...a, project: "q" })).status, "refused");
  assert.equal((await new EditReceipts().run(a)).status, "refused");
  assert.equal((await editor.run(a)).status, "unverified");
  assert.equal((await editor.run(a)).code, "restore_receipt");
  assert.equal(calls, 2);
});
test("solo-induced mute flashes do not look like a hand edit; actual faders and solo remain guarded", () => {
  const s = {
    status: "observed",
    project: "p",
    active: false,
    omittedTrackCount: 0,
    omittedRegionCount: 0,
    regions: [],
    transport: { record: false, play: false },
    tracks: [{ solo: true }, { solo: false, mute: false, pan: -5 }],
  };
  const state = () => stamp(s, "p").hash,
    first = state();
  s.tracks[1].mute = true;
  assert.equal(state(), first);
  s.tracks[1].pan = 0;
  assert.notEqual(state(), first);
  s.tracks[1].pan = -5;
  s.tracks[0].solo = false;
  const released = state();
  assert.notEqual(released, first);
  s.tracks[1].mute = false;
  assert.notEqual(state(), released);
});
test(
  "MCP discovery distinguishes MIDI learning, background edits and the interactive menu route",
  { skip: process.platform !== "darwin" },
  async () => {
    const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1" } });
    try {
      const r = await c.call("mapping", { action: "catalog" });
      assert.equal(r.assignments.length, 11);
      assert.equal(r.automaticallyLearned, false);
      assert.deepEqual(
        r.assignments.map((x) => x.controller),
        Array.from({ length: 11 }, (_, i) => i + 102),
      );
      assert.ok(r.assignments.every((x) => x.channel === 15 && x.value === 127));
      const tools = (await c.client.listTools()).tools;
      const scope = (name) => tools.find((t) => t.name === "logic_" + name)._meta["local.logicpilot/mode"];
      assert.deepEqual(scope("edit").direct, ["apply", "restore"]);
      assert.ok(scope("tracks").direct.includes("protect"));
      assert.ok(scope("tracks").interactive.includes("rename"));
      assert.ok(scope("surface").direct.includes("nextMarker"));
    } finally {
      await c.close();
    }
  },
);
