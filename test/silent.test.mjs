import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "./client.mjs";
import { native } from "../src/bridge.ts";

const mac = { skip: process.platform !== "darwin" };
test("default server refuses foreground, file panels and recording before native UI access", mac, async () => {
  const client = await connect({ env: { LOGIC_PILOT_INTERACTIVE: "0" } });
  try {
    const m = await client.call("mode");
    assert.equal(m.mode, "background");
    assert.equal(m.canActivate, false);
    assert.equal(m.postsGlobalInput, false);
    const project = "p_intentionally_stale",
      window = "w_none",
      confirm = true;
    const attempts = [
      ["project", { action: "activate", window }],
      ["project", { action: "open", project, path: "/nonexistent.mid", confirm }],
      ["project", { action: "new", project, confirm }],
      ["project", { action: "close", project, confirm }],
      ["transport", { action: "play", project }],
      ["transport", { action: "record", project, confirm }],
      ["tracks", { action: "rename", project, name: "irrelevant", track: "t_missing" }],
      ["regions", { action: "rename", project, region: "r_missing", name: "irrelevant" }],
      ["commands", { action: "invoke", project, window, command: "kc_none", confirm }],
      ["commands", { action: "refresh", project, window }],
      ["menu", { action: "invoke", window, project, path: ["unknown", "unknown"], confirm }],
      ["options", { action: "choose", window, project, path: ["unknown"], confirm }],
      ["ui", { action: "raise", ref: "missing", project, confirm }],
      ["ui", { action: "focus", ref: "missing", project, confirm }],
      ["gesture", { action: "click", geometry: "g_invalid", window, project, x: 1, y: 2, confirm }],
      ["key", { key: "f19", window, project, confirm }],
      ["files", { action: "cancel", window, project }],
      ["transfer", { action: "importAudio", project, path: "/nonexistent.wav", confirm }],
      ["bounce", { action: "render", path: "/nonexistent/f.wav", start: 1, end: 2, project, confirm }],
      ["live_midi", { action: "cc", project, confirm, destination: "m_missing", controller: 11, value: 10 }],
    ];
    for (const [op, args] of attempts) {
      const r = await client.call(op, args);
      assert.equal(r.status, "refused", op + " " + args.action);
      assert.equal(r.code, "background_only", op + " " + args.action);
      assert.deepEqual(r.dispatched, []);
    }
  } finally {
    await client.close();
  }
});
test("client arguments cannot opt into foreground mode", mac, async () => {
  const c = await connect({ env: { LOGIC_PILOT_INTERACTIVE: "0" } });
  try {
    for (const extra of [
      { interactive: true },
      { mode: "interactive" },
      { allowForeground: true },
      { env: { LOGIC_PILOT_INTERACTIVE: "1" } },
    ]) {
      const r = await c.call("project", { action: "activate", window: "w_none", ...extra });
      assert.equal(r.code, "invalid_arguments");
      assert.deepEqual(r.dispatched, []);
    }
    assert.equal((await c.call("mode")).mode, "background");
  } finally {
    await c.close();
  }
});
test("offline operations do not depend on a running Logic or UI privileges", mac, async () => {
  const available = await native("mode", {});
  assert.equal(available.status, "observed");
  assert.equal(typeof available.logicRunning, "boolean");
  const ports = await native("live_midi", { action: "ports" });
  assert.equal(ports.status, "observed");
});

test("invalid control-surface and bridge writes are rejected before native dispatch", async () => {
  const { Engine } = await import("../src/engine.ts");
  const engine = new Engine(false);
  const base = { session: "offline", confirm: true, project: "p_unrelated" };
  const instance = "au-0000000000000000";
  for (const [op, args] of [
    ["surface", { action: "start" }],
    ["surface", { action: "disconnect", confirm: true }],
    ["surface", { action: "save", ...base }],
    ["surface", { action: "play", ...base }],
    ["surface", { action: "mute", ...base, bank: "b", strip: 1, expectedLabel: "Bass", track: "t" }],
    ["surface", { action: "bank", ...base, bank: "b" }],
    ["surface", { action: "fader", ...base, strip: 1, bank: "b", expectedLabel: "Bass", track: "t", raw: 12 }],
    [
      "surface",
      { action: "solo", ...base, strip: 9, bank: "b", expectedLabel: "Bass", enabled: true, track: "t" },
    ],
    ["surface", { action: "status", rawMidi: [144, 80, 127] }],
    ["midi_fx", { action: "read", instance }],
    [
      "midi_fx",
      {
        action: "set",
        instance: "mf-0000000000000000",
        parameter: "transpose",
        value: 25,
        expected: 0,
        expectedTag: 0,
        confirm: true,
      },
    ],
    [
      "midi_fx",
      {
        action: "set",
        instance: "mf-0000000000000000",
        parameter: "velocity",
        value: 100,
        expected: 80,
        confirm: true,
      },
    ],
    ["au", { action: "read", instance: "mf-0000000000000000" }],
    ["au", { action: "read", instance: "../surface" }],
    ["au", { action: "set", parameter: "trim", value: 1, instance, confirm: true }],
    ["au", { action: "set", parameter: "trim", value: 1, instance, expected: 0 }],
    ["au", { action: "set", parameter: "bypass", value: 1, instance, expected: 0, confirm: true }],
    ["au", { action: "wait", instance, timeoutMs: 8001 }],
    ["au", { action: "meter", instance, durationMs: 90 }],
  ]) {
    const reply = await engine.call("logic_" + op, args);
    assert.equal(reply.code, "invalid_arguments", JSON.stringify(args));
    assert.deepEqual(reply.dispatched, []);
  }
});

test("read-only mode covers every optional hardware and audio mutation", async () => {
  const { Engine } = await import("../src/engine.ts");
  const { descriptors, safe } = await import("../src/catalog.ts");
  const e = new Engine(true);
  for (const [name, read] of [
    ["logic_au", ["list", "read", "wait", "meter"]],
    ["logic_surface", ["status", "compare"]],
    ["logic_midi_fx", ["list", "read", "wait"]],
  ]) {
    const all = descriptors.find((t) => t.name === name).inputSchema.properties.action.enum;
    assert.deepEqual(
      all.filter((action) => safe(name, { action })),
      read,
    );
    for (const action of all.filter((action) => !read.includes(action))) {
      const a =
        name === "logic_surface"
          ? {
              action,
              project: "p_stale",
              session: "stale",
              ticket: "p_expired",
              bank: "b_old",
              strip: 1,
              bar: 1,
              beat: 1,
              track: "t_x",
              enabled: true,
              expectedLabel: "Bass",
              expectedDisplay: "0",
              steps: 1,
              expectedValue: 0,
              window: "w_target",
              ref: "p1",
              plugin: "Retro Synth",
              stripName: "Bass",
              raw: 11000,
              expectedRaw: 11001,
              direction: "left",
              confirm: true,
              checkpoint: "none",
              allowSound: true,
            }
          : name === "logic_midi_fx"
            ? {
                action,
                instance: "mf-0000000000000000",
                parameter: "velocity",
                expected: 100,
                value: 77,
                expectedTag: 0,
                confirm: true,
              }
            : {
                action,
                instance: "au-0000000000000000",
                parameter: "width",
                expected: 100,
                value: 90,
                confirm: true,
              };
      const reply = await e.call(name, a);
      assert.equal(reply.code, "read_only", action);
      assert.deepEqual(reply.dispatched, []);
    }
  }
});

test("optional resources work without loading a plug-in or starting ports", mac, async () => {
  const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1", LOGIC_PILOT_INTERACTIVE: "0" } });
  try {
    const m = await c.call("mode");
    const inventory = (await c.client.listTools()).tools;
    for (const [key, action] of [
      ["midi_fx", "list"],
      ["au", "list"],
      ["surface", "status"],
    ]) {
      const tool = inventory.find((t) => t.name === "logic_" + key);
      const policy = tool._meta["local.logicpilot/mode"];
      assert.ok(policy.read.includes(action));
      assert.deepEqual(policy.read.toSorted(), m.readActions[key].toSorted());
      assert.deepEqual(policy.direct.toSorted(), m.backgroundActions[key].toSorted());
      const response = await c.client.readResource({ uri: "logicpilot://" + key });
      const data = JSON.parse(response.contents[0].text);
      assert.equal(data.status, "observed");
      if (key === "surface") {
        assert.equal(typeof data.linkFresh, "boolean");
        if (!data.active) assert.equal(data.linkFresh, false);
      } else {
        assert.equal(data.count, data.instances.length);
      }
    }
  } finally {
    await c.close();
  }
});
