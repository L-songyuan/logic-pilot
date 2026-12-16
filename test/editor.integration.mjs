import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { connect } from "./client.mjs";
const first = await connect(),
  second = await connect();
const remote = process.argv.includes("--oop");
const before = await first.call("au", { action: "list" });
const known = new Set(before.instances.map((t) => t.instance));
const host = spawn(".build/panel-test", remote ? ["--oop"] : [], { stdio: ["pipe", "pipe", "inherit"] });
host.stdin.on("error", (err) => {
  if (err.code !== "EPIPE") throw err;
});
const reader = createInterface({ input: host.stdout });
const lines = reader[Symbol.asyncIterator]();
const done = once(host, "exit");
const timer = setTimeout(() => host.kill(), 20000);
async function next(message) {
  if (message) host.stdin.write(message + "\n");
  const line = await lines.next();
  assert.ok(!line.done, "Editor host exited");
  return JSON.parse(line.value);
}
try {
  const ready = await next();
  assert.equal(ready.pid, host.pid);
  const live = (await first.call("au", { action: "list" })).instances.filter(
    (x) => !known.has(x.instance) && [917, 918].includes(x.parameters.tag),
  );
  assert.equal(live.length, 2);
  const main = live.find((x) => x.parameters.tag === 917);
  assert.ok(main.progressUI && main.activityUI);
  assert.ok(remote ? main.pid !== host.pid : main.pid === host.pid);
  if (!remote) await next("idle");
  const call = (action, rest = {}) => first.call("progress", { action, ...rest });
  await call("begin", { title: "工程同步 · 校验版本", total: 5, note: "准备核对" });
  await call("update", { done: 1, note: "核对工程与轨道身份" });
  await first.call("mapping", { action: "catalog" });
  await call("update", { done: 2, note: "核对目标片段范围" });
  const bind = { instance: main.instance, expectedTag: 917, confirm: true };
  const bad = await call("bind", { ...bind, expectedTag: 918 });
  assert.equal(bad.code, "au_tag_changed");
  const attached = await call("bind", bind);
  assert.equal(attached.status, "verified", JSON.stringify(attached));
  const editor = async (message, revision) => {
    let packet = await next(message);
    let sample = await second.call("au", { action: "read", instance: main.instance });
    for (let n = 0; remote && sample.editorReadRevision !== revision && n < 8; n++) {
      packet = await next("read");
      sample = await second.call("au", { action: "read", instance: main.instance });
    }
    assert.equal(sample.progressRevision, revision);
    assert.equal(sample.editorReadRevision, revision, JSON.stringify(sample));
    if (!remote) assert.equal(packet.revision, revision);
    return packet;
  };
  await editor("read", 1);
  const other = await second.call("au", {
    action: "read",
    instance: live.find((x) => x.parameters.tag === 918).instance,
  });
  assert.equal(other.progressRevision, 0);
  await second.call("progress", { action: "begin", total: 1, title: "Other job" });
  const busy = await second.call("progress", { action: "bind", ...bind });
  assert.equal(busy.code, "progress_busy");
  const changed = await call("update", {
    done: 3,
    note: "已完成声像核对，保留手动调整",
    versionLabel: "候选 B",
    listeningNote: "已听完副歌，保留较宽的声像",
    trackStatus: [
      { name: "清澈短拨弦", note: "已核对音符与自动化" },
      { name: "复古合成贝斯", note: "已保留手动调整" },
      { name: "柔和键盘", note: "正在检查混响发送" },
      { name: "人声与采样", note: "等待试听" },
    ],
  });
  assert.equal(changed.displayResult.status, "verified");
  const data = await editor("draw", 2);
  const status = await call("status");
  assert.equal(status.editor.upToDate, true);
  assert.equal(status.paused, "");
  assert.equal(status.editor.activityUI, true);
  if (!remote) {
    assert.ok(data.left > 0.34 && data.right < 0.24 && data.other === 0);
    assert.equal(data.progress.done, 3);
    assert.equal(data.progress.total, 5);
    assert.equal(data.progress.title, "工程同步 · 校验版本");
    assert.equal(data.progress.recent.length, 4);
    assert.equal(data.progress.recent[1].result, "observed");
    assert.equal(data.progress.recent[1].action, "控制器映射 · 读取命令目录");
    assert.equal(data.progress.recent[3].result, "milestone");
    await editor("history", 2);
    await editor("tracks", 2);
    for (const [button, command] of ["pause", "continue", "takeover", "compare", "restore"].entries()) {
      await editor("user" + (button + 1), 2);
      const pending = await call("status");
      assert.equal(pending.editorRequest?.command, command);
      assert.equal(pending.paused, "editor_" + command);
    }
    assert.equal(data.revision, 2);
    assert.equal(data.progress.project, undefined);
  }
  await call("pause");
  const stopped = await editor("reopen", 3);
  if (!remote) {
    assert.equal(stopped.progress.paused, "manual");
    await editor("paused", 3);
  }
  await editor("recreate", 3);
  await call("update", { done: 4, note: "重新加载视图后核对状态" });
  const fresh = await editor("read", 4);
  if (!remote) assert.equal(fresh.progress.done, 4);
  await call("finish", { note: "本轮检查结束" });
  const received = await editor("done", 5);
  if (!remote) assert.equal(received.progress.finished, true);
  const nextBind = await second.call("progress", { action: "bind", ...bind });
  assert.equal(nextBind.status, "verified");
  await second.call("progress", { action: "unbind" });
  const end = await first.call("au", { action: "read", instance: main.instance });
  assert.deepEqual(end.parameters, main.parameters);
  console.log(
    remote ? "AUHostingService" : "Isolated AU",
    "Cocoa editor, no mix controls, audio integrity, progress after reopen and recreation, ID guard, lease and release passed.",
  );
} finally {
  if (host.exitCode === null && !host.stdin.destroyed) host.stdin.end("exit\n");
  const [code] = await done;
  clearTimeout(timer);
  reader.close();
  await first.close();
  await second.close();
  assert.equal(code, 0, "Editor test host did not close normally.");
}
