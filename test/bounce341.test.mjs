import { strict as assert } from "node:assert";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { native } from "../src/bridge.ts";
import { safe, validate } from "../src/catalog.ts";

const path = "/tmp/example.wav";
const save = { action: "save", window: "w_a", path, confirm: true };
const render = { action: "render", project: "p_b", start: 1, end: 3, path, confirm: true };

test("export tracking is optional and only status is a read", () => {
  for (const [tool, args] of [
    ["logic_files", save],
    ["logic_bounce", render],
  ]) {
    assert.equal(validate(tool, args), undefined);
    assert.equal(validate(tool, { ...args, expectedFrames: 12_000_000, deadlineSeconds: 900 }), undefined);
    assert.ok(validate(tool, { ...args, expectedFrames: 1.5 }));
    assert.ok(validate(tool, { ...args, deadlineSeconds: 0 }));
    assert.equal(safe(tool, args), false);
  }
  const status = { action: "status", bounceId: "abc" };
  assert.equal(validate("logic_bounce", status), undefined);
  assert.equal(safe("logic_bounce", status), true);
  assert.ok(validate("logic_bounce", { ...status, path }));
  assert.ok(validate("logic_bounce", { action: "status" }));
  assert.ok(validate("logic_bounce", { ...render, bounceId: "abc" }));
});

test("post-handoff timeout, cancellation and bridge exit retain the receipt without killing or replaying", async (t) => {
  // Simulate the private duplex channel, never launch a native process.
  const children = [];
  const stub = t.mock.method(childProcess, "spawn", () => {
    const child = new EventEmitter();
    const pipe = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdio = [child.stdin, child.stdout, child.stderr, pipe];
    child.kill = () => assert.fail("Killed after handoff");
    child.unref = () => {};
    child.stdin.end = (input) => {
      child.request = JSON.parse(input);
    };
    pipe.end = (value) => {
      child.ack = value;
    };
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const [op, args, event] of [
      ["files", save, "timeout"],
      ["bounce", render, "abort"],
      ["files", save, "exit"],
    ]) {
      const controller = new AbortController();
      const result = native(op, args, controller.signal);
      const child = children.at(-1);
      assert.equal(child.request.permissionPipe, false);
      child.stdio[3].emit("data", Buffer.from("B"));
      assert.equal(child.ack, "Y");
      if (event === "timeout") t.mock.timers.tick(4000);
      else if (event === "abort") controller.abort();
      else child.emit("close", 1);
      const out = await result;
      assert.equal(out.status, "uncertain");
      assert.equal(out.bounceId, child.request.args._bounceId);
      assert.match(out.bounceId, /^[a-f0-9-]{36}$/);
      assert.equal(out.retryWithoutInspection, false);
      assert.equal(args._bounceId, undefined);
    }
    assert.equal(children.length, 3);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});
