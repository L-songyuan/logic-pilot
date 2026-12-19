#!/usr/bin/env node
// Read-only integration probe. A fresh app-server instance lists the installed
// catalog and reads a resource. No model, conversation turn or UI editing.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { wave, sine } from "../test/studio-fixtures.mjs";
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
    "logic_diagnostics",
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
    "logic_sample",
    "logic_rack",
    "logic_patch",
    "logic_hear",
    "logic_ear",
    "logic_match",
    "logic_listen",
    "logic_reference",
    "logic_mix",
    "logic_edit",
    "logic_mapping",
    "logic_template",
    "logic_workspace",
    "logic_score",
    "logic_master",
    "logic_session",
    "logic_dictionary",
    "logic_production",
    "logic_transcription",
  ]) {
    assert.ok(names.includes(required), "Missing tool " + required);
  }
  for (const [tool, action] of [
    ["logic_session", "pulse"],
    ["logic_bounce", "status"],
    ["logic_master", "recover"],
    ["logic_production", "storage"],
    ["logic_production", "previewArchive"],
    ["logic_production", "previewCleanup"],
    ["logic_production", "previewRestore"],
    ["logic_score", "readBatch"],
    ["logic_master", "prepare"],
    ["logic_production", "probe"],
    ["logic_production", "certify"],
    ...["offer", "route", "plan", "spot", "measure", "review", "decide", "delivery", "stop", "export"].map(
      (action) => ["logic_transcription", action],
    ),
    ["logic_dictionary", "operations"],
    ["logic_hear", "localFile"],
  ]) {
    const schema = server.tools[tool].inputSchema;
    assert(schema.properties.action.enum.includes(action), "Missing " + tool + " " + action);
  }
  assert(server.tools.logic_progress.inputSchema.properties.goal);
  assert(server.tools.logic_progress.inputSchema.properties.iterationMode);
  assert(server.tools.logic_progress.inputSchema.properties.choiceId);
  assert(server.tools.logic_master.inputSchema.properties.extendEndTick);
  assert(server.tools.logic_snapshot.inputSchema.properties.ifRevision);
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
      assert.ok(data.readActions.listen.includes("blind"));
      assert.ok(data.readActions.reference.includes("compare"));
      assert.deepEqual(data.readActions.sample, ["status"]);
      assert.ok(data.backgroundActions.mix.includes("render"));
      assert.ok(data.readActions.mix.includes("suggest"));
      assert.ok(data.readActions.hear.includes("status"));
      assert.ok(data.backgroundActions.hear.includes("audition"));
      assert.ok(data.backgroundActions.hear.includes("forget"));
      assert.ok(data.backgroundActions.rack.includes("restore"));
      assert.ok(data.readActions.ear.includes("challenge"));
      assert.ok(data.readActions.match.includes("fit"));
      assert.ok(data.backgroundActions.workspace.includes("restore"));
      assert.ok(data.backgroundActions.score.includes("commit"));
      assert.ok(data.backgroundActions.master.includes("apply") && data.readActions.master.includes("status"));
      assert.ok(data.backgroundActions.project.includes("authorizeSwitch"));
      assert(!data.backgroundActions.master.includes("authorize"));
      assert(!data.readActions.master.includes("authorization"));
      assert(server.tools.logic_project.inputSchema.properties.userAuthorized);
      assert(server.tools.logic_project.inputSchema.properties.allowedPaths);
      assert(server.tools.logic_session.inputSchema.properties.userAuthorized);
      assert.ok(data.readActions.score.includes("verifyVersion"));
      assert.ok(data.readActions.score.includes("readBatch"));
      assert.ok(data.readActions.diagnostics.includes("summary"));
      assert.ok(data.backgroundActions.hear.includes("localFile"));
      assert.ok(data.readActions.session.includes("delta"));
      assert.ok(data.backgroundActions.session.includes("commit"));
      assert.ok(data.backgroundActions.hear.includes("auditionSet"));
      assert.ok(data.backgroundActions.notes.includes("applyPatch"));
      assert.ok(data.backgroundActions.transport.includes("seekTick"));
      assert.ok(data.readActions.production.includes("audit"));
      assert.ok(data.readActions.dictionary.includes("effects"));
      assert.ok(
        data.readActions.dictionary.includes("operations") && data.readActions.dictionary.includes("presets"),
      );
      assert.ok(
        data.backgroundActions.production.includes("probe") &&
          data.backgroundActions.production.includes("certify"),
      );
      assert.ok(data.backgroundActions.master.includes("prepare"));
      assert.ok(data.readActions.template.includes("inspect"));
      assert.ok(data.readActions.template.includes("previewDirect"));
      assert.ok(data.backgroundActions.template.includes("createDirect"));
      assert.ok(data.backgroundActions.notes.includes("applySync"));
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
  // Opt-in transport probe: an ephemeral thread with no turn, using
  // synthetic tones only. No prompt, account data or user media is needed.
  if (process.argv.includes("--audio")) {
    const tmp = mkdtempSync(join(tmpdir(), "logicpilot-client-check-"));
    try {
      const session = await send("thread/start", { cwd: root, ephemeral: true });
      const threadId = session.thread.id;
      const path = wave(tmp, "test", 6, sine(997, 0.065));
      const b = wave(tmp, "mono", 6, sine(1015, 0.13), { channels: 1 });
      const params = { threadId, server: "logic-pilot", tool: "logic_listen" };
      const result = await send("mcpServer/tool/call", {
        ...params,
        arguments: { action: "preview", clips: [{ path }, { path: b }], seconds: 6, includeAudio: true },
      });
      assert.ok(!result.isError);
      assert.equal(result.structuredContent?.matched, true);
      assert.equal(result.content.length, 3);
      for (const [i, part] of result.content.slice(1).entries()) {
        assert.equal(part.type, "audio");
        assert.equal(part.mimeType, "audio/wav");
        assert.equal(
          createHash("sha256").update(Buffer.from(part.data, "base64")).digest("hex"),
          result.structuredContent.clips[i].sha256,
        );
      }
      assert.equal(result.structuredContent._clips, undefined);
      console.log("App server received both WAVs with verified SHA-256. No model invoked.");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
} finally {
  proc.stdin.end();
  lines.close();
  proc.kill("SIGTERM");
}
