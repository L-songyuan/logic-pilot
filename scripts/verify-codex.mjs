#!/usr/bin/env node
// Read-only integration probe. A fresh app-server instance lists the installed
// catalog and reads a resource. No model, conversation turn or UI editing.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const proc = spawn("codex", ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "pipe"], cwd: root });
const pending = new Map();
let serial = 0,
  err = "";
const lines = createInterface({ input: proc.stdout });
proc.stderr.on("data", (d) => {
  err = (err + d.toString()).slice(-500);
});
lines.on("line", (raw) => {
  let r;
  try {
    r = JSON.parse(raw);
  } catch {
    return;
  }
  const responder = pending.get(r.id);
  if (!responder) return;
  clearTimeout(responder.timer);
  pending.delete(r.id);
  if (r.error) responder.reject(new Error(r.error.message));
  else responder.resolve(r.result);
});
proc.on("error", (e) => {
  for (const r of pending.values()) {
    clearTimeout(r.timer);
    r.reject(e);
  }
  pending.clear();
});
proc.on("exit", () => {
  for (const r of pending.values()) {
    clearTimeout(r.timer);
    r.reject(new Error("App server exited. " + err));
  }
  pending.clear();
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Timeout for " + method));
    }, 45000);
    pending.set(id, { resolve, reject, timer });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
try {
  await send("initialize", {
    clientInfo: { name: "logic_pilot_check", title: "Logic Pilot Verification", version: "1.0.0" },
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\n");
  const inventory = await send("mcpServerStatus/list", { serverName: "logic-pilot" });
  const server = inventory.data.find((s) => s.name === "logic-pilot");
  assert.ok(server, "Logic Pilot not discovered. Install before testing.");
  assert.ok(!server.toolsError, server.toolsError || "Tool discovery failed");
  const names = Object.keys(server.tools);
  for (const required of [
    "logic_state",
    "logic_midi",
    "logic_surface",
    "logic_au",
    "logic_midi_fx",
    "logic_synth",
    "logic_vital",
    "logic_sync",
    "logic_progress",
    "logic_arrange",
    "logic_automation",
    "logic_curve",
  ]) {
    assert.ok(names.includes(required), "Missing tool " + required);
  }
  for (const uri of [
    "logicpilot://surface",
    "logicpilot://au",
    "logicpilot://midi_fx",
    "logicpilot://synths",
    "logicpilot://progress",
    "logicpilot://mode",
  ]) {
    const res = await send("mcpServer/resource/read", { server: "logic-pilot", uri });
    const data = JSON.parse(res.contents[0].text);
    assert.equal(data.status, "observed", uri + " " + data.code);
    if (uri === "logicpilot://mode") {
      assert.ok(data.readActions.surface.includes("compare"));
      assert.ok(data.readActions.au.includes("list"));
      assert.ok(data.readActions.synth.includes("inspectPreset"));
      assert.ok(data.readActions.vital.includes("refine"));
      assert.ok(data.backgroundActions.synth.includes("apply"));
    }
  }
  const resource = await send("mcpServer/resource/read", { server: "logic-pilot", uri: "logicpilot://health" });
  const health = JSON.parse(resource.contents[0].text);
  const skills = await send("skills/list", { cwds: [root], forceReload: true });
  const skill = skills.data?.[0]?.skills.find(
    (s) => s.name === "logic-pro" || s.name === "logic-pilot:logic-pro",
  );
  const result = {
    server: server.name,
    version: server.serverInfo?.version,
    tools: names.length,
    resources: server.resources.length,
    health: health.status,
    logic: health.version,
    gui: health.guiResponding,
    windowsAccessible: health.windowsAccessible,
    guiIssue: health.guiIssue,
    skill: skill?.name,
    enabled: skill?.enabled,
  };
  console.log(JSON.stringify(result));
  assert.equal(health.status, "observed");
  assert.ok(skill?.name, "Codex did not discover the operator skill.");
  assert.notEqual(skill?.enabled, false);
  const expected = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (result.version) assert.equal(result.version, expected.version);
} finally {
  proc.stdin.end();
  lines.close();
  proc.kill("SIGTERM");
}
