import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import assert from "node:assert/strict";
import { connect } from "./client.mjs";

const c = await connect();
const remote = process.argv.includes("--oop");
const baseline = await c.call("midi_fx", { action: "list" });
const known = new Set(baseline.instances.map((x) => x.instance));
const env = { ...process.env };
if (remote) env.LP_MIDI_TEST_OOP = "1";
else delete env.LP_MIDI_TEST_OOP;
const host = spawn(".build/MIDIFXHost", ["test"], { env, stdio: ["ignore", "pipe", "inherit"] });
const finished = once(host, "exit");
const stream = createInterface({ input: host.stdout });
let state;
stream.on("line", (line) => {
  state = JSON.parse(line);
});
let id;
const read = (instance) => c.call("midi_fx", { action: "read", instance });
try {
  try {
    for (let i = 0; i < 600 && !state && !host.signalCode && host.exitCode === null; i++) await pause(25);
    assert.ok(state && state.pid === host.pid, "isolated MIDI host");
    const data = await c.call("midi_fx", { action: "list" });
    const mine = data.instances.filter(
      (x) =>
        !known.has(x.instance) &&
        [941, 942].includes(x.parameters.tag) &&
        (remote ? x.pid !== host.pid : x.pid === host.pid),
    );
    assert.equal(mine.length, 2);
    const a = mine.find((x) => x.parameters.tag === 941),
      b = mine.find((x) => x.parameters.tag === 942);
    assert.ok(a && b && a.outputConnected && b.outputConnected);
    id = a.instance;
    assert.ok(!(await c.call("au", { action: "list" })).instances.some((x) => x.pid === host.pid));
    const before = await read(id);
    assert.equal(before.parameters.transpose, 0);
    assert.equal(before.parameters.velocity, 100);
    assert.equal(before.render.recording, 0);
    const protectedInstance = await read(b.instance);
    assert.ok(
      protectedInstance.render.recording === 1 &&
        before.render.eventsIn > 0 &&
        protectedInstance.render.eventsIn > 0,
    );
    assert.equal(before.render.rejectedInputs, 0);
    assert.equal(before.render.overruns, 0);
    const next = await c.call("midi_fx", {
      action: "wait",
      instance: id,
      afterSequence: before.sequence,
      timeoutMs: 500,
    });
    assert.equal(next.advanced, true);
    assert.ok(next.render.eventsOut > before.render.eventsOut);
    for (const [parameter, expected, value, pitch, velocity] of [
      ["transpose", 0, 7, 67, 88],
      ["velocity", 100, 50, 67, 44],
      ["transpose", 7, -12, 48, 44],
      ["velocity", 50, 200, 48, 127],
      ["transpose", -12, 0, 60, 127],
      ["velocity", 200, 100, 60, 88],
    ]) {
      const result = await c.call("midi_fx", {
        action: "set",
        instance: id,
        expectedTag: 941,
        parameter,
        expected,
        value,
        confirm: true,
      });
      assert.equal(result.status, "verified", JSON.stringify(result));
      for (let i = 0; i < 30 && (state.pitch !== pitch || state.velocity !== velocity); i++) await pause(20);
      assert.deepEqual([state.pitch, state.velocity, state.other], [pitch, velocity, 60]);
      const first = await read(id),
        second = await read(b.instance);
      assert.equal(first.render.held, 0);
      assert.equal(first.parameters[parameter], value);
      assert.equal(second.parameters.transpose, 0);
      assert.equal(second.parameters.velocity, 100);
    }
    for (const [target, expectedTag, expected, code] of [
      [id, 1, 0, "au_tag_changed"],
      [id, 941, 2, "changed"],
      [b.instance, 942, 0, "recording"],
    ]) {
      const refused = await c.call("midi_fx", {
        action: "set",
        instance: target,
        parameter: "transpose",
        value: 4,
        expectedTag,
        expected,
        confirm: true,
      });
      assert.equal(refused.code, code, JSON.stringify(refused));
      assert.equal((await read(target)).parameters.transpose, 0);
    }
    const rename = await c.call("midi_fx", {
      action: "set",
      instance: id,
      parameter: "tag",
      value: 944,
      expectedTag: 941,
      expected: 941,
      confirm: true,
    });
    assert.equal(rename.actual, 944);
    assert.equal((await read(b.instance)).parameters.tag, 942);
  } finally {
    if (host.exitCode === null) host.kill("SIGTERM");
    await finished;
    stream.close();
  }
  for (let i = 0; i < 30; i++) {
    const status = await read(id);
    if (status.code === "offline") break;
    await pause(80);
  }
  assert.equal((await read(id)).code, "offline");
  console.log(
    (remote ? "AUHostingService" : "Private") +
      " MIDI FX host and MCP passed. Two isolated instances, six signal changes, sample offsets, note releases, parameter guards, recording refusal and disposal verified.",
  );
} finally {
  await c.close();
}
