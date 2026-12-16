import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import assert from "node:assert/strict";
import { connect } from "./client.mjs";

const c = await connect();
async function test(remote) {
  const base = await c.call("au", { action: "list" });
  const ids = new Set(base.instances.map((t) => t.instance));
  const child = spawn(".build/PilotAUHost", ["30"], {
    env: { ...process.env, ...(remote ? { LP_TEST_REMOTE: "1" } : {}) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let last;
  const reader = createInterface({ input: child.stdout });
  reader.on("line", (line) => {
    last = JSON.parse(line);
  });
  const checked = once(child, "exit");
  const testIDs = [];
  try {
    for (let i = 0; i < 200 && !last && child.exitCode === null; ++i) await pause(50);
    assert.ok(last, "Test AU host failed to start.");
    const created = (await c.call("au", { action: "list" })).instances.filter((x) => !ids.has(x.instance));
    const selected = created.filter((x) => [931, 932].includes(x.parameters.tag));
    assert.equal(selected.length, 2, "Only the two new test instances can be targeted.");
    const stereo = selected.find((t) => t.parameters.tag === 932),
      mono = selected.find((t) => t.parameters.tag === 931);
    assert.ok(stereo && mono);
    testIDs.push(stereo.instance, mono.instance);
    assert.ok(remote ? stereo.pid !== child.pid : stereo.pid === child.pid);
    const read = async (instance) => c.call("au", { action: "read", instance });
    const before = await read(stereo.instance);
    assert.ok(before.freshRender);
    assert.equal(before.render.channels, 2);
    assert.equal(before.render.rate, 48000);
    assert.equal(before.render.tempo, 120);
    assert.equal(before.render.meterTop, 4);
    assert.equal(before.render.playing, 1);
    assert.equal(before.render.loopLeft, 8);
    assert.equal(before.render.loopRight, 24);
    assert.equal(before.render.recording, 0);
    assert.equal(before.render.correlation, -1);
    const next = await c.call("au", {
      action: "wait",
      instance: stereo.instance,
      afterSequence: before.sequence,
      timeoutMs: 1500,
    });
    assert.ok(next.advanced && next.sequence > before.sequence);
    const meter = await c.call("au", { action: "meter", instance: stereo.instance, durationMs: 320 });
    assert.ok(meter.advanced && meter.sampledBlocks >= 2);
    assert.ok(Math.abs(meter.linear.outPeakL - 0.25) < 0.000001);
    assert.equal(meter.dBFS.outPeakL, -12.04);
    assert.ok(Math.abs(meter.linear.rmsL - 0.25 / Math.sqrt(2)) < 0.004);
    assert.equal(meter.minimumBlockCorrelation, -1);
    const unchanged = await c.call("au", {
      action: "set",
      instance: stereo.instance,
      parameter: "trim",
      expectedTag: 932,
      expected: 0,
      value: 0,
      confirm: true,
    });
    assert.equal(unchanged.changed, false);
    for (const [parameter, expected, value, left, right] of [
      ["trim", 0, -6.0206, 0.125, 0.125],
      ["trim", -6.0206, 0, 0.25, 0.25],
      ["width", 100, 0, 0, 0],
      ["width", 0, 100, 0.25, 0.25],
      ["balance", 0, 100, 0, 0.25],
      ["balance", 100, 0, 0.25, 0.25],
    ]) {
      const out = await c.call("au", {
        action: "set",
        confirm: true,
        parameter,
        expected,
        value,
        instance: stereo.instance,
        expectedTag: 932,
      });
      assert.equal(out.status, "verified", JSON.stringify(out));
      let ok = false;
      for (let i = 0; i < 30 && !ok; i++) {
        await pause(25);
        ok = Math.abs(last?.left - left) < 1e-6 && Math.abs(last?.right - right) < 1e-6;
      }
      assert.ok(ok, "Host output did not change as expected for " + parameter);
      const x = await read(stereo.instance),
        other = await read(mono.instance);
      assert.ok(Math.abs(x.render.outPeakL - left) < 1e-6);
      assert.ok(Math.abs(x.render.outPeakR - right) < 1e-6);
      assert.equal(x.render.smoothingFrames, 0);
      assert.equal(other.parameters.trim, 0);
      assert.equal(other.render.outPeakL, 0.25);
      assert.equal(last.other, 0.25);
    }
    for (const [expected, expectedTag, value, code] of [
      [-5, 932, -1, "changed"],
      [0, 902, -1, "au_tag_changed"],
      [0, 932, 28, "au_parameter"],
    ]) {
      const rejected = await c.call("au", {
        action: "set",
        instance: stereo.instance,
        parameter: "trim",
        confirm: true,
        expected,
        expectedTag,
        value,
      });
      assert.equal(rejected.code, code, JSON.stringify(rejected));
      assert.equal((await read(stereo.instance)).parameters.trim, 0);
    }
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await checked;
    reader.close();
  }
  for (let i = 0; i < 30; i++) {
    if (!(await c.call("au", { action: "list" })).instances.some((t) => testIDs.includes(t.instance))) break;
    await pause(100);
  }
  const stale = await c.call("au", { action: "read", instance: testIDs[0] });
  assert.equal(stale.code, "offline");
  console.log(
    (remote ? "Apple AUHostingService" : "In-process AudioComponent") +
      " — transport, 2 instances, 6 signal changes, guards and disposal verified",
  );
}
try {
  await test(false);
  await test(true);
} finally {
  await c.close();
}
