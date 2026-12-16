import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { readFile } from "node:fs/promises";
import { writeMidi } from "midi-file";
import { compose, parseStrict, summarize } from "../src/midi.ts";
import { connect } from "./client.mjs";

const script = await readFile(new URL("../assets/PilotTargets.js", import.meta.url), "utf8");
test("Scripter maps only CC 102–109 on channel 16", () => {
  const sent = [],
    passthrough = [];
  class ControlChange {
    constructor(channel, number, value) {
      Object.assign(this, { channel, number, value });
    }
    send() {
      passthrough.push(this);
    }
  }
  class TargetEvent {
    send() {
      sent.push([this.target, this.value]);
    }
  }
  const context = { ControlChange, TargetEvent };
  runInNewContext(script, context, { timeout: 1000 });
  assert.equal(context.PluginParameters.length, 8);
  for (let n = 0; n < 8; n++) context.HandleMIDI(new ControlChange(16, n + 102, n === 0 ? 0 : 127));
  assert.equal(sent[0][0], "Pilot 1");
  assert.equal(sent[0][1], 0);
  assert.equal(sent[7][0], "Pilot 8");
  assert.equal(sent[7][1], 1);
  for (const e of [
    new ControlChange(1, 102, 60),
    new ControlChange(16, 11, 90),
    new ControlChange(16, 110, 1),
    {
      send() {
        passthrough.push(this);
      },
    },
  ])
    context.HandleMIDI(e);
  assert.equal(passthrough.length, 4);
  assert.equal(sent.length, 8);
});
test("MCP serves the same fixed, non-executing resource", async () => {
  const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1" } });
  try {
    const r = await c.client.readResource({ uri: "logicpilot://scripter" });
    assert.equal(r.contents[0].text, script);
    assert.equal(r.contents[0].mimeType, "text/javascript");
  } finally {
    await c.close();
  }
});
test("automatic CC curves round-trip with the correct channel, endpoint and timing", async () => {
  const song = JSON.parse(await readFile(new URL("../examples/自动化曲线.json", import.meta.url)));
  const x = summarize(parseStrict(Buffer.from(writeMidi(compose(song)))), { limit: 300 });
  assert.equal(x.totalNotes, 0);
  assert.ok(x.channelEvents.every((e) => e.controllerType === 102 && e.channel === 16));
  assert.equal(x.channelEvents[0].value, 19);
  assert.equal(x.channelEvents.at(-1).beat, 16);
  assert.equal(x.channelEvents.at(-1).value, 19);
  assert.equal(Math.max(...x.channelEvents.map((x) => x.value)), 86);
  const step = summarize(
    compose({
      tracks: [
        { name: "pedal", curves: [{ controller: 64, start: 0, end: 2, from: 127, to: 0, shape: "hold" }] },
      ],
    }),
  );
  assert.deepEqual(
    step.channelEvents.map((e) => e.value),
    [127, 0],
  );
});
test("a target curve cannot also be a raw CC curve or exceed normalized bounds", () => {
  const make = (c) =>
    compose({ tracks: [{ name: "test", curves: [{ start: 0, end: 1, from: 0, to: 1, ...c }] }] });
  assert.throws(() => make({ target: 1, controller: 10 }), /exactly/);
  assert.throws(() => make({ target: 1, channel: 10 }), /16/);
  assert.throws(() => make({ target: 1, to: 127 }), /range/);
  assert.throws(() => make({ controller: 11, end: 0 }), /timing/);
});
