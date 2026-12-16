import { createHash } from "node:crypto";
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
    stdio: ["pipe", "pipe", "inherit"],
  });
  let last;
  const reader = createInterface({ input: child.stdout });
  reader.on("line", (line) => {
    last = JSON.parse(line);
  });
  child.stdin.on("error", (e) => {
    if (e.code !== "EPIPE") throw e;
  });
  const checked = once(child, "exit");
  let complete = false;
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
    const curve = (args) => c.call("curve", { instance: stereo.instance, parameter: "trim", ...args });
    const lane = await curve({ action: "read" });
    assert.equal(lane.status, "observed", JSON.stringify(lane));
    const spec = {
      revision: lane.revision,
      expected: 0,
      expectedTag: 932,
      points: [
        { beat: 0, value: -6.0206 },
        { beat: 999, value: -6.0206 },
      ],
    };
    const plan = await curve({ ...spec, action: "preview" });
    assert.equal(plan.status, "observed", JSON.stringify(plan));
    const applied = await curve({ ...spec, action: "apply", plan: plan.plan, confirm: true });
    assert.equal(applied.armed, true, JSON.stringify(applied));
    await pause(350);
    assert.ok(Math.abs(last.left - 0.125) < 0.00001 && last.other === 0.25, "AU level follows lane");
    const reread = await curve({ action: "read" });
    assert.equal(reread.activeOnLastBlock, true);
    assert.equal((await read(stereo.instance)).parameters.trim, 0);
    assert.equal(
      (await curve({ ...spec, action: "apply", plan: plan.plan, confirm: true })).code,
      "curve_stale",
    );
    const identity = {
      instance: stereo.instance,
      expectedPID: stereo.pid,
      expectedTag: 932,
      action: "sample",
      durationMs: 500,
      allowCapture: true,
      confirm: true,
    };
    const ready = await c.call("sample", { instance: stereo.instance, action: "status" });
    assert.equal(ready.ready, true, JSON.stringify(ready));
    for (const change of [
      { expectedTag: 931 },
      { expectedPID: 1 },
      { allowCapture: false },
      { confirm: false },
      { durationMs: 399 },
    ]) {
      const result = await c.call("sample", { ...identity, ...change });
      assert.equal(result.status, "refused", JSON.stringify(result));
    }
    const request = () => c.client.callTool({ name: "logic_sample", arguments: identity });
    const received = await request();
    const facts = received.structuredContent;
    assert.equal(facts.status, "verified", JSON.stringify(facts));
    assert.equal(facts.frames, 24000);
    assert.equal(facts.bufferReleased, true);
    assert.equal(facts.preview.stereoCorrelation, -1);
    assert.equal(received.content.length, 2);
    assert.equal(received.content[1].mimeType, "audio/wav");
    assert.deepEqual(facts, JSON.parse(received.content[0].text));
    const bytes = Buffer.from(received.content[1].data, "base64");
    assert.equal(createHash("sha256").update(bytes).digest("hex"), facts.sha256);
    assert.equal(bytes.length, 44 + 4 * 24000);
    for (let i = 0; i < 24000; i++) {
      const expected = Math.round(4096 * Math.sin((2 * Math.PI * i) / 48));
      assert.ok(Math.abs(bytes.readInt16LE(44 + 4 * i) - expected) <= 1);
      assert.ok(Math.abs(bytes.readInt16LE(46 + 4 * i) + expected) <= 1);
    }
    const poll = await connect();
    const pending = request();
    try {
      let active = false;
      for (let i = 0; i < 35; i++) {
        const signal = await poll.call("au", { action: "read", instance: stereo.instance });
        if (signal.sampling) {
          active = true;
          break;
        }
        await pause(10);
      }
      assert.ok(active, "one active request");
      child.stdin.write("S");
      const denied = await pending;
      assert.equal(
        denied.structuredContent.code,
        "sample_interrupted",
        JSON.stringify(denied.structuredContent),
      );
      assert.equal(denied.content.length, 1);
      assert.equal((await read(stereo.instance)).sampling, false);
    } finally {
      await poll.close();
    }
    // Change only this test host's callback. No speaker, recording or Logic transport.
    for (const [mode, level, active] of [
      ["S", 0.25, false],
      ["P", 0.125, true],
      ["R", 0.25, false],
      ["P", 0.125, true],
    ]) {
      child.stdin.write(mode);
      let found = false;
      for (let i = 0; i < 40; i++) {
        await pause(35);
        if (Math.abs(last.left - level) > 1e-5) continue;
        const readback = await read(stereo.instance);
        if (
          readback.render.playing === Number(mode !== "S") &&
          readback.render.recording === Number(mode === "R") &&
          (await curve({ action: "read" })).activeOnLastBlock === active
        ) {
          found = true;
          break;
        }
      }
      assert.ok(found, "host state and curve gating " + mode);
      assert.equal(last.other, 0.25);
      if (mode !== "P") assert.equal((await c.call("sample", identity)).code, "sample_unavailable");
      if (mode === "R")
        assert.equal(
          (await curve({ ...spec, revision: reread.revision, action: "preview" })).code,
          "recording",
        );
    }
    const clear = { ...spec, revision: reread.revision, points: [] };
    const reset = await curve({ ...clear, action: "preview" });
    assert.equal((await curve({ ...clear, action: "apply", plan: reset.plan, confirm: true })).armed, false);
    await pause(350);
    assert.equal(last.left, 0.25);
    assert.equal(last.other, 0.25);
    complete = true;
  } finally {
    // Never interrupt an in-flight AUHostingService render with SIGTERM.
    if (child.exitCode === null && !child.stdin.destroyed) child.stdin.end("Q");
    const deadline = setTimeout(() => child.kill("SIGKILL"), 5000);
    const [code, signal] = await checked;
    clearTimeout(deadline);
    reader.close();
    if (complete) assert.ok(code === 0 && !signal, "Unexpected test host exit: " + code + "/" + signal);
  }
  for (let i = 0; i < 30; i++) {
    if (!(await c.call("au", { action: "list" })).instances.some((t) => testIDs.includes(t.instance))) break;
    await pause(100);
  }
  const stale = await c.call("au", { action: "read", instance: testIDs[0] });
  assert.equal(stale.code, "offline");
  console.log(
    (remote ? "Apple AUHostingService" : "In-process AudioComponent") +
      " — transport, 2 instances, 6 signal changes, PCM excerpt, stop/record gating, guards and disposal verified",
  );
}
try {
  await test(false);
  if (!process.env.LP_TEST_LOCAL) await test(true);
} finally {
  await c.close();
}
