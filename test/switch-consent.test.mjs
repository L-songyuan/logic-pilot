// No app is launched. Simulate a private child pipe, including stale frames
// and revocation between request and dispatch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { SwitchConsent } from "../src/switch-consent.ts";

const q = {
  kind: "switch",
  pid: 42,
  project: "p_" + "1".repeat(20),
  source: "/Music/原始工程.logicx",
  target: "/Music/试奏.logicx",
  digest: "a".repeat(64),
};
const reload = { ...q, kind: "reload", target: q.source };
const revised = { ...reload, project: "p_" + "2".repeat(20), digest: "b".repeat(64) };

function fixture() {
  const panels = [];
  const gate = new SwitchConsent(() => {
    const child = Object.assign(new EventEmitter(), {
      pid: 123 + panels.length,
      exitCode: null,
      signalCode: null,
      killed: false,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    child.stdin.once("data", (buffer) => (child.scope = JSON.parse(buffer)));
    child.send = (event, props = {}) =>
      child.stdout.write(JSON.stringify({ pid: child.pid, id: child.scope.id, event, ...props }) + "\n");
    child.show = () => child.send("window", { visible: true, key: false, reason: "shown" });
    child.grant = (mode = "once") => {
      child.show();
      child.send("approved", { mode });
    };
    panels.push(child);
    return child;
  });
  return { gate, panels };
}
test("a single destination requires a live user decision and can be consumed exactly once", async () => {
  const { gate, panels } = fixture();
  assert(!gate.consume(q));
  const prompt = await gate.request(q);
  assert.equal(prompt.consent, "pending");
  assert(!("id" in prompt));
  const [child] = panels;
  assert.equal(child.scope.target, q.target);
  assert(!gate.consume({ ...q, allowSwitch: true, confirm: true }));
  assert.equal((await gate.request(q)).consent, "pending");
  assert.equal((await gate.request(reload)).code, "consent_busy");
  assert.equal(panels.length, 1);
  child.send("approved", { mode: "once" });
  assert(!gate.consume(q));
  child.show();
  child.send("approved", { mode: "task" });
  child.send("approved", { mode: "once", id: "stale" });
  child.send("approved", { mode: "once", pid: 100 });
  assert(!gate.consume(q));
  child.send("approved", { mode: "once" });
  assert.equal(gate.status().consent, "approved");
  const first = gate.status();
  first.scope.target = "/Music/some-other.logicx";
  assert(gate.consume(q));
  assert(child.stdin.writableEnded);
  child.grant();
  assert(!gate.consume(q));
  assert.equal(gate.status().consent, "consumed");
});

test("approval does not authorize a changed PID, target, source, version digest or project", async () => {
  for (const change of [
    { pid: 9 },
    { target: "/tmp/c.logicx" },
    { source: "/tmp/d.logicx" },
    { digest: revised.digest },
    { project: revised.project },
    reload,
  ]) {
    const { gate, panels } = fixture();
    await gate.request(q);
    panels[0].grant();
    assert(!gate.consume({ ...q, ...change }));
    assert(!gate.consume(q));
  }
});
test("only the explicit task option tolerates a new project key or digest at the same master path", async () => {
  const { gate, panels } = fixture();
  await gate.request(reload);
  panels[0].grant();
  assert(!gate.consume(revised));
  await gate.request(reload);
  panels[1].grant("task");
  panels[1].grant("once");
  assert(gate.consume(reload));
  assert(gate.consume(revised));
  panels[1].send("revoked");
  assert(!gate.consume(revised));
  for (const changed of [q, { ...reload, pid: 100 }, { ...reload, source: q.target, target: q.target }]) {
    await gate.request(reload);
    panels.at(-1).grant("task");
    assert(!gate.consume(changed));
  }
  gate.shutdown();
});

test("closing, terminating, revoking or expiring invalidates stale decisions", async (t) => {
  const { gate, panels } = fixture();
  t.mock.method(Date, "now", () => 1000);
  await gate.request(q);
  const [first] = panels;
  first.grant();
  Date.now.mock.mockImplementation(() => 121001);
  assert(!gate.consume(q));
  assert.equal(gate.status().consent, "expired");
  await gate.request(reload);
  first.grant();
  assert(!gate.consume(reload));
  panels[1].grant("task");
  assert(gate.consume(reload));
  Date.now.mock.mockImplementation(() => 121001 + 12 * 3600 * 1000);
  assert(!gate.consume(reload));
  for (const stop of [
    (p) => p.send("denied"),
    (p) => p.send("dismissed"),
    (p) => p.emit("close"),
    (p) => p.stdin.end(),
    (p) => (p.exitCode = 1),
    (p) => p.emit("error", Error("exit")),
    () => gate.revoke(),
    () => gate.shutdown(),
  ]) {
    await gate.request(q);
    const panel = panels.at(-1);
    panel.grant();
    stop(panel);
    assert(!gate.consume(q));
  }
});

test("reject noncanonical or deceptive paths and mismatched request kind before spawning", async () => {
  const { gate, panels } = fixture();
  for (const change of [
    { target: q.source },
    { kind: "reload" },
    { pid: 0 },
    { project: "" },
    { digest: "" },
    ...[
      "relative.logicx",
      "/tmp/../foo.logicx",
      "/tmp/\u202eabc.logicx",
      "/tmp/\nname.logicx",
      "/tmp/loop.wav",
    ].map((target) => ({ target })),
  ]) {
    assert.equal((await gate.request({ ...q, ...change })).code, "consent_scope");
  }
  assert.equal(panels.length, 0);
});
