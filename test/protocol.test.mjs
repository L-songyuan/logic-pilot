import { test, after } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect } from "./client.mjs";
import { descriptors, safe, validate } from "../src/catalog.ts";
import { Engine, native } from "../src/engine.ts";

const dir = await mkdtemp(join(tmpdir(), "lp-mcp-"));
after(() => rm(dir, { recursive: true, force: true }));
const song = JSON.parse(await readFile(new URL("../examples/pilot.mid.json", import.meta.url)));
test("catalog is unique, all inputs closed, and every schema compiles", () => {
  const names = new Set();
  for (const tool of descriptors) {
    assert.match(tool.name, /^logic_[a-z_]+$/);
    assert.ok(!names.has(tool.name));
    names.add(tool.name);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(validate(tool.name, { unexpected: "value" }));
    const actions = tool.inputSchema.properties.action?.enum;
    if (actions) assert.equal(new Set(actions).size, actions.length);
  }
});
test("invalid arguments never reach the native bridge", async () => {
  const e = new Engine();
  for (const [name, a] of [
    ["logic_unknown", {}],
    ["logic_state", { path: "bad" }],
    ["logic_key", { key: "a", code: 5, window: "w", confirm: true }],
    ["logic_ui", { ref: "w", action: "arbitrary" }],
    ["logic_tracks", { action: "volume", value: "-3" }],
    ["logic_transport", { action: "tempo", bpm: 0 }],
    ["logic_live_midi", { action: "notes", notes: [{ pitch: 155 }] }],
    ["logic_screen", { textOnly: true }],
    ["logic_screen", { crop: [0, 1, 42] }],
    ["logic_gesture", { action: "click", confirm: true, window: "w", fractionX: -1 }],
    ["logic_batch", { action: "preview", project: "p", changes: [{ track: "t", field: "mute", target: 0 }] }],
    ["logic_midi", { ...song, ppq: 9601 }],
    [
      "logic_midi",
      { action: "compose", tracks: [{ name: "x", notes: [{ start: -1, duration: 1, pitch: 40 }] }] },
    ],
    ["logic_plugins", { action: "view" }],
    ["logic_menu", { action: "invoke", path: "File > Save" }],
  ]) {
    const r = await e.call(name, a);
    assert.equal(r.code, "invalid_arguments", name + " " + JSON.stringify(a));
    assert.deepEqual(r.dispatched, []);
  }
});
test("read-only rejects all write-capable routes before UI access", async () => {
  const e = new Engine(true);
  for (const [name, args] of [
    ["project", { action: "activate" }],
    ["transport", { action: "play" }],
    ["midi", song],
    ["live_midi", { action: "release" }],
    ["files", { action: "cancel", window: "w" }],
    ["tracks", { action: "rename" }],
    ["options", { action: "list", window: "w" }],
    ["plugins", { action: "set" }],
    ["commands", { action: "refresh" }],
    ["menu", { action: "invoke" }],
    ["regions", { action: "select" }],
  ]) {
    assert.equal((await e.call("logic_" + name, args)).code, "read_only");
  }
  assert.equal(safe("logic_commands", { action: "search" }), true);
  assert.equal(safe("logic_tracks", { action: "list" }), true);
  assert.equal(safe("logic_package", {}), true);
});
test("cancellation and shutdown prevent later writes", async () => {
  const aborted = AbortSignal.abort();
  const e = new Engine();
  assert.equal((await e.call("logic_project", { action: "new" }, aborted)).code, "cancelled");
  assert.equal((await native("project", { action: "new" }, aborted)).code, "cancelled");
  const delayed = e.call("logic_midi", { ...song, output: join(dir, "later.mid") });
  e.stopped = true;
  assert.equal((await delayed).code, "cancelled");
  await assert.rejects(readFile(join(dir, "later.mid")), (e) => e.code === "ENOENT");
});
test("standard SDK negotiates from a different working dir, tools/resources/prompts enumerate", async () => {
  const c = await connect({ cwd: dir });
  try {
    assert.equal(c.client.getServerVersion().name, "logic-pilot");
    await c.client.ping();
    const tools = await c.client.listTools();
    assert.deepEqual(
      tools.tools.map((t) => t.name),
      descriptors.map((t) => t.name),
    );
    assert.ok((await c.client.listResources()).resources.some((x) => x.uri === "logicpilot://tracks"));
    const p = await c.client.listPrompts();
    assert.ok(p.prompts.length >= 2);
    for (const prompt of p.prompts)
      assert.equal((await c.client.getPrompt({ name: prompt.name })).messages[0].role, "user");
    await assert.rejects(c.client.readResource({ uri: "file:///etc/hosts" }));
    await assert.rejects(c.client.getPrompt({ name: "constructor" }));
    assert.equal(c.log(), "");
  } finally {
    await c.close();
  }
});
test("SDK returns actionable tool errors without closing the connection", async () => {
  const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1" } });
  try {
    const r = await c.client.callTool({ name: "logic_tracks", arguments: { action: "volume", value: 3 } });
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.code, "read_only");
    assert.equal((await c.call("nonexistent")).code, "invalid_arguments");
    assert.equal((await c.call("transport", { action: "seek", bar: 0 })).code, "invalid_arguments");
    await c.client.ping();
  } finally {
    await c.close();
  }
});
test("SDK concurrent requests produce coherent files, no reordering inside one client", async () => {
  const c = await connect();
  try {
    const path = join(dir, "sdk test.mid");
    const tasks = [
      c.call("midi", { ...song, output: path }),
      c.call("midi", { action: "read", path }),
      c.call("midi", { ...song, output: path }),
    ];
    const [first, read, duplicate] = await Promise.all(tasks);
    assert.equal(first.status, "verified");
    assert.equal(read.totalNotes, 20);
    assert.equal(duplicate.status, "refused");
    assert.match(duplicate.message, /exist/i);
    assert.equal((await c.call("midi", { action: "read", path, limit: 5, offset: 2 })).notes.length, 5);
    const out = await c.call("midi", {
      action: "transform",
      path,
      output: join(dir, "transposed.mid"),
      transpose: 2,
      trackIndex: 2,
    });
    assert.equal(out.notes[0].pitch, 64);
  } finally {
    await c.close();
  }
});
test(
  "read-only health resource and driver port list work without opening Logic",
  { skip: process.platform !== "darwin" },
  async () => {
    const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1" } });
    try {
      const resource = await c.client.readResource({ uri: "logicpilot://health" });
      const h = JSON.parse(resource.contents[0].text);
      assert.equal(h.status, "observed");
      assert.equal(h.readOnly, true);
      assert.equal(h.bundle, "com.apple.logic10");
      const ports = await c.call("live_midi", { action: "ports" });
      for (const p of ports.inputs) assert.match(p.name, /Logic Pro/i);
    } finally {
      await c.close();
    }
  },
);

test("tool-only discovery ranks background and live controls without opening the DAW", async () => {
  const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1" } });
  try {
    for (const [query, tool, readAction] of [
      ["跨会话恢复进度", "workspace", "check"],
      ["复用工程模板", "template", "preview"],
      ["音符同步", "notes", "previewSync"],
      ["后台拆分片段", "edit", "inspect"],
      ["控制器命令映射", "mapping", "catalog"],
      ["参考曲分析", "reference", "inspect"],
      ["等响度盲听", "listen", "preview"],
      ["分轨混音", "mix", "preview"],
      ["插件取样", "sample", "status"],
      ["后台保存工程", "surface", "compare"],
      ["静默地保存", "surface", "status"],
      ["后台另存为", "project", null],
      ["Mackie Control", "surface", "status"],
      ["MIDI FX", "midi_fx", "list"],
      ["实时移调", "midi_fx", "read"],
      ["离线移调", "midi", "read"],
      ["Pilot Bridge", "au", "list"],
      ["实时电平", "au", "meter"],
      ["立体声宽度", "au", "read"],
      ["并轨", "bounce", "inspect"],
      ["交互模式", "mode", "call"],
    ]) {
      const r = await c.call("find", { query, toolsOnly: true, visible: true, includeLibrary: true, limit: 1 });
      assert.equal(r.tools[0].name, "logic_" + tool, query);
      if (readAction) assert.ok(r.tools[0].readActions.includes(readAction), query);
      assert.ok(!r.tools[0].readActions.includes("set") && !r.tools[0].readActions.includes("save"));
      assert.ok(!r.menu && !r.library && !r.commands && !r.inspect);
    }
  } finally {
    await c.close();
  }
});
