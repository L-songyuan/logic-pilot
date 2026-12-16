import { test } from "node:test";
import assert from "node:assert/strict";
import { Engine } from "../src/engine.ts";
import { descriptors, safe, validate } from "../src/catalog.ts";
import { connect } from "./client.mjs";

test("synth editor commands require a live target, and offline edits are bounded", async () => {
  const base = { project: "p_a", window: "w_a", instrument: "retro", stripName: "Test" };
  const request = { name: "Cutoff", ref: "w_a/0/abc", expected: 50, unit: "hz", value: 1000 };
  for (const [tool, args] of [
    ["synth", { action: "snapshot", instrument: "alchemy" }],
    ["synth", { action: "preview", ...base, changes: [{ ...request, ref: undefined }] }],
    ["synth", { action: "apply", ...base, changes: [request], confirm: true }],
    ["synth", { action: "parameters", instrument: "other" }],
    ["synth", { action: "parameters", instrument: "vital", view: "surface" }],
    ["vital", { action: "export", confirm: true }],
    ["vital", { action: "export", snapshot: "test" }],
    ["vital", { action: "render", directory: "/tmp/ignore" }],
    ["vital", { action: "render", controls: { attackMs: -1 } }],
    ["vital", { action: "render", controls: { unison: 9 } }],
    ["vital", { action: "render", controls: { secondSemitones: 0.1 } }],
    ["vital", { action: "render", notes: [{ pitch: 60, durationMs: 1, startMs: -1 }] }],
    ["vital", { action: "refine" }],
    ["vital", { action: "refine", targetPeakDbFS: 1 }],
    ["vital", { action: "render", targetCentroidHz: 555 }],
    ["vital", { action: "render", instrument: "external", path: "/tmp/user.wav" }],
    ["vital", { action: "render", fullState: { payload: 1 } }],
    ["vital", { action: "render", changes: [{ name: "Volume", normalized: 0.4 }] }],
  ]) {
    assert.ok(validate("logic_" + tool, args), tool + JSON.stringify(args));
  }
  const ro = new Engine(true);
  for (const [tool, args] of [
    ["synth", { ...base, action: "apply", changes: [request], plan: "fake", confirm: true }],
    ["vital", { action: "export", snapshot: "fake", confirm: true }],
    ["project", { action: "save", project: "fake", session: "fake", checkpoint: "fake", confirm: true }],
    [
      "history",
      {
        action: "undo",
        project: "fake",
        session: "fake",
        ticket: "fake",
        expectedTitle: "Undo",
        confirm: true,
        confirmLast: true,
      },
    ],
    [
      "history",
      {
        action: "redo",
        project: "fake",
        session: "fake",
        ticket: "fake",
        expectedTitle: "Redo",
        confirm: true,
        confirmLast: true,
      },
    ],
  ]) {
    const r = await ro.call("logic_" + tool, args);
    assert.equal(r.code, "read_only");
    assert.deepEqual(r.dispatched, []);
  }
});
test("every instrument action is classified without enabling arbitrary plug-ins", async () => {
  for (const name of ["logic_synth", "logic_vital"]) {
    const t = descriptors.find((t) => t.name === name);
    const fields = t.inputSchema.properties;
    assert.ok(!fields.path && !fields.url && !fields.code && !fields.shell);
    for (const action of fields.action.enum)
      assert.equal(safe(name, { action }), !["apply", "export"].includes(action));
  }
});
test(
  "local synth inventory, read-only instrument catalogs and eight mapping slots",
  { skip: process.platform !== "darwin" },
  async () => {
    const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1", LOGIC_PILOT_INTERACTIVE: "0" } });
    try {
      const mode = await c.call("mode");
      assert.equal(mode.mode, "background");
      for (const op of ["synth", "vital", "history", "project"]) {
        const { tools } = await c.client.listTools();
        const m = tools.find((t) => t.name === "logic_" + op)._meta["local.logicpilot/mode"];
        assert.deepEqual(m.direct.toSorted(), mode.backgroundActions[op].toSorted());
      }
      const inventory = await c.client.readResource({ uri: "logicpilot://synths" });
      const list = JSON.parse(inventory.contents[0].text);
      assert.deepEqual(
        list.instruments.map((x) => x.instrument),
        ["alchemy", "retro", "vital"],
      );
      for (const t of list.instruments.filter((t) => t.detected && t.instrument !== "vital")) {
        const params = await c.call("synth", {
          action: "parameters",
          instrument: t.instrument,
          query: "截止",
          limit: 1,
        });
        assert.equal(params.status, "observed");
        assert.equal(params.catalog, t.catalog);
        assert.equal(params.total, t.surfaceEntries);
        assert.ok(params.parameters[0].name.toLowerCase().includes("cutoff"));
        const presets = await c.call("synth", { action: "presets", instrument: t.instrument, limit: 2 });
        assert.equal(presets.total, t.presetFiles);
        const absent = await c.call("synth", {
          action: "inspectPreset",
          instrument: t.instrument,
          preset: "preset_not_a_path",
        });
        assert.equal(absent.code, "preset_missing");
        const map = await c.call("synth", { action: "bindings", instrument: t.instrument });
        assert.equal(map.slots.length, 8);
        assert.ok(map.slots.every((s, i) => s.cc === 102 + i && s.slot === i + 1 && s.channel === 16));
      }
      for (const [q, key] of [
        ["合成器", "synth"],
        ["Retro Synth", "synth"],
        ["Vital 音色设计", "vital"],
      ]) {
        const hints = await c.call("find", { query: q, toolsOnly: true, limit: 1 });
        assert.equal(hints.tools[0].name, "logic_" + key);
      }
    } finally {
      await c.close();
    }
  },
);
test(
  "guarded save and history never fall back to the Edit or File menus",
  { skip: process.platform !== "darwin" },
  async () => {
    const c = await connect({ env: { LOGIC_PILOT_INTERACTIVE: "0" } });
    try {
      const r = await c.call("project", { action: "save", project: "invalid" });
      assert.equal(r.code, "save_guard");
      assert.deepEqual(r.dispatched, []);
      for (const action of ["undo", "redo"]) {
        const blocked = await c.call("history", { action, project: "invalid" });
        assert.equal(blocked.status, "refused");
        assert.deepEqual(blocked.dispatched, []);
      }
    } finally {
      await c.close();
    }
  },
);

test("Vital phrase applies conductor tempo changes, absolute beat windows and channel selection", async () => {
  const { vitalPhrase } = await import("../src/midi.ts");
  const song = {
    header: { format: 1, numTracks: 2, ticksPerBeat: 480 },
    tracks: [
      [
        { type: "setTempo", microsecondsPerBeat: 500000, deltaTime: 0 },
        { type: "setTempo", microsecondsPerBeat: 1000000, deltaTime: 480 },
      ],
      [
        { type: "noteOn", channel: 0, noteNumber: 60, velocity: 85, deltaTime: 0 },
        { type: "controller", channel: 0, controllerType: 16, value: 127, deltaTime: 24 },
        { type: "programChange", channel: 0, programNumber: 3, deltaTime: 0 },
        { type: "sysEx", data: [1, 2], deltaTime: 0 },
        { type: "noteOn", channel: 1, noteNumber: 64, velocity: 76, deltaTime: 216 },
        { type: "noteOff", channel: 0, noteNumber: 60, velocity: 0, deltaTime: 480 },
        { type: "noteOff", channel: 1, noteNumber: 64, velocity: 0, deltaTime: 240 },
      ],
    ],
  };
  const all = vitalPhrase(song, { trackIndex: 2 });
  assert.deepEqual(all.notes, [
    { pitch: 60, startMs: 0, durationMs: 1000, velocity: 85 },
    { pitch: 64, startMs: 250, durationMs: 1250, velocity: 76 },
  ]);
  assert.equal(all.sourceMidi.ignoredMessages, 3);
  const cut = vitalPhrase(song, { trackIndex: 2, midiChannel: 2, fromBeat: 0.75, toBeat: 1.25 });
  assert.deepEqual(cut.notes, [{ pitch: 64, startMs: 0, durationMs: 375, velocity: 76 }]);
  assert.equal(cut.sourceMidi.trimmed, 1);
  assert.throws(() => vitalPhrase(song, { trackIndex: 1 }), /No notes/);
  assert.throws(() => vitalPhrase(song, { trackIndex: 3 }), /1-based/);
  assert.throws(() => vitalPhrase(song, { trackIndex: 2, fromBeat: 2, toBeat: 1 }), /later/);
  const conflict = structuredClone(song);
  conflict.tracks[0].push({ type: "setTempo", microsecondsPerBeat: 123456, deltaTime: 0 });
  assert.throws(() => vitalPhrase(conflict, { trackIndex: 2 }), /Conflicting/);
  assert.ok(validate("logic_vital", { action: "render", trackIndex: 2 }));
  assert.ok(validate("logic_vital", { action: "render", midiPath: "/tmp/x.mid" }));
  assert.ok(
    validate("logic_vital", {
      action: "render",
      midiPath: "/tmp/x.mid",
      trackIndex: 1,
      notes: [{ pitch: 60, startMs: 2, durationMs: 400 }],
    }),
  );
});
