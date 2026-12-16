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
