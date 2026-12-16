import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeMidi } from "midi-file";
import { compose, summarize, parseStrict } from "../src/midi.ts";
import {
  arrangeNotes,
  editLayout,
  baseLayout,
  frameAt,
  validateLayout,
  valueAt,
  layoutXML,
} from "../src/layout.ts";
import { validate } from "../src/catalog.ts";
import { Engine } from "../src/engine.ts";
import { connect } from "./client.mjs";
const dir = mkdtempSync(join(tmpdir(), "arrangement tests-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const project = () => ({
  rate: 48000,
  format: 1,
  name: "Example",
  tracks: [{ name: "合成贝斯", gainDb: 0, frames: 192000 }],
});
const notes = [
  { pitch: 48, start: 0, duration: 4, velocity: 95 },
  { pitch: 60, start: 5, duration: 2, velocity: 64 },
];
const source = (bpm = 120) => Buffer.from(writeMidi(compose({ bpm, tracks: [{ name: "Bass", notes }] })));
test("clip editing is frame based, preserves a sustained split and reconstructs note copies", () => {
  const p = project(),
    layout = editLayout(p, {
      edits: [
        { op: "split", clip: "c1", atBeat: 2, newId: "b" },
        { op: "duplicate", clip: "c1", newId: "after", atBeat: 8 },
      ],
    });
  assert.equal(layout.clips[0].frames, 48000);
  assert.equal(layout.clips[1].source, 48000);
  assert.equal(
    valueAt(
      [
        { frame: 0, value: 4 },
        { frame: 11, value: -18 },
      ],
      4,
    ),
    -4,
  );
  const m = arrangeNotes(p, layout, source());
  const parts = summarize(parseStrict(m.bytes));
  assert.equal(parts.totalNotes, 3);
  assert.equal(parts.tracks[1].unpaired, 0);
  assert.deepEqual(
    parts.notes.map((n) => [n.start, n.duration]),
    [
      [0, 4],
      [5, 2],
      [8, 2],
    ],
  );
  assert.throws(() => arrangeNotes(p, layout, source(90)), /tempo/);
  const xml = layoutXML(p, layout, (s) => s);
  assert.equal((xml.match(/asset-clip ref/g) || []).length, 3);
  const second = editLayout(
    { ...p, layout },
    {
      edits: [
        { op: "trim", clip: "b", trimStartBeats: 1, trimEndBeats: 1 },
        { op: "move", clip: "after", atBeat: 12 },
        { op: "insert", track: 1, newId: "c", atBeat: 15, sourceBeat: 2, durationBeats: 2 },
      ],
    },
  );
  assert.equal(second.clips[1].source, 72000);
  assert.equal(second.clips[1].at, 72000);
  assert.equal(second.clips[1].frames, 96000);
  assert.equal(second.clips[2].at, 288000);
  assert.equal(second.clips.length, 4);
  assert.equal(layout.clips.length, 3);
  assert.equal(frameAt(4, 44100, 120), 88200);
});
test("invalid or ambiguous offline edits never target the original", () => {
  const p = project();
  for (const edits of [
    [{ op: "remove", clip: "c1" }],
    [{ op: "move", clip: "missing", atBeat: 99 }],
    [{ op: "split", clip: "c1", atBeat: 8, newId: "b" }],
    [{ op: "duplicate", clip: "c1", atBeat: 1, newId: "b" }],
    [{ op: "duplicate", clip: "c1", atBeat: 8, newId: "c1" }],
    [{ op: "trim", clip: "c1", trimEndBeats: 8 }],
    [{ op: "insert", atBeat: 8, sourceBeat: 0, durationBeats: 9, track: 1, newId: "b" }],
  ])
    assert.throws(() => editLayout(p, { edits }));
  for (const points of [
    [{ beat: 1, value: 2 }],
    [
      { beat: 1, value: 0 },
      { beat: 1, value: 1 },
    ],
    [{ beat: 15, value: 1 }],
  ]) {
    assert.throws(() => editLayout(p, { curves: [{ parameter: "pan", track: 1, points }] }));
  }
  assert.throws(() =>
    validateLayout(p, {
      ...baseLayout(p, 120),
      clips: [{ track: 1, id: '"/><marker', at: 0, frames: 1, source: 0 }],
    }),
  );
});
test(
  "FCPXML, MIDI, immutable source, envelope boundaries and tamper detection",
  { skip: process.platform !== "darwin" },
  async () => {
    const c = await connect();
    try {
      const f = join(dir, "music.wav"),
        m = join(dir, "orig.mid");
      const buf = Buffer.alloc(44 + 192000 * 2);
      buf.write("RIFF");
      buf.writeUInt32LE(buf.length - 8, 4);
      buf.write("WAVEfmt ", 8);
      buf.writeUInt32LE(16, 16);
      buf.writeUInt16LE(1, 20);
      buf.writeUInt16LE(1, 22);
      buf.writeUInt32LE(48000, 24);
      buf.writeUInt32LE(96000, 28);
      buf.writeUInt16LE(2, 32);
      buf.writeUInt16LE(16, 34);
      buf.write("data", 36);
      buf.writeUInt32LE(buf.length - 44, 40);
      writeFileSync(f, buf);
      writeFileSync(m, source());
      const args = {
        directory: join(dir, "A"),
        name: "Demo",
        tracks: [{ role: "bass", path: f }],
        midiPath: m,
      };
      const draft = await c.call("sync", { ...args, action: "preview" });
      const staged = await c.call("sync", { ...args, action: "stage", plan: draft.plan, confirm: true });
      assert.equal(staged.status, "verified", JSON.stringify(staged));
      const spec = {
        source: args.directory,
        directory: join(dir, "B"),
        edits: [{ clip: "c1", op: "split", atBeat: 2, newId: "b" }],
        curves: [
          {
            track: 1,
            parameter: "volume",
            points: [
              { beat: 0, value: -10 },
              { beat: 4, value: -6 },
            ],
          },
          {
            track: 1,
            parameter: "pan",
            points: [
              { beat: 1, value: -1 },
              { beat: 3, value: 1 },
            ],
          },
          {
            track: 1,
            parameter: "macro",
            slot: 1,
            points: [
              { beat: 0, value: 0 },
              { beat: 4, value: 1 },
            ],
          },
        ],
      };
      const preview = await c.call("arrange", { ...spec, action: "preview" });
      assert.equal(preview.status, "observed", JSON.stringify(preview));
      assert.equal(preview.midiNotes, 2);
      assert.equal(preview.macroMessages, 128);
      const stale = await c.call("arrange", {
        ...spec,
        name: "other",
        action: "commit",
        plan: preview.plan,
        confirm: true,
      });
      assert.equal(stale.status, "refused");
      assert.ok(!existsSync(spec.directory));
      const done = await c.call("arrange", { ...spec, action: "commit", plan: preview.plan, confirm: true });
      assert.equal(done.status, "verified", JSON.stringify(done));
      assert.equal(done.inLogic, false);
      const report = await c.call("automation", { action: "inspect", path: done.timeline });
      assert.equal(report.lanes, 4);
      assert.equal(report.keyframes, 11);
      assert.deepEqual(
        report.automation.map((x) => x.points.length),
        [2, 3, 3, 3],
      );
      const gain = report.automation.filter((r) => r.kind === "volume");
      assert.equal(gain[0].points.at(-1).value, -8);
      assert.equal(gain[1].points[0].value, -8);
      const same = await c.call("automation", {
        action: "compare",
        path: done.timeline,
        otherPath: done.timeline,
      });
      assert.equal(same.sameNumericPoints, true);
      const delta = await c.call("automation", {
        action: "compare",
        path: done.timeline,
        otherPath: staged.timeline,
      });
      assert.equal(delta.sameNumericPoints, false);
      const performance = summarize(parseStrict(readFileSync(done.midiPath)), { limit: 256 });
      assert.ok(performance.channelEvents.every((e) => e.channel === 16 && e.controllerType === 102));
      assert.deepEqual(readFileSync(join(spec.directory, "Source.mid")), readFileSync(staged.midi));
      const next = await c.call("arrange", { action: "inspect", source: spec.directory });
      assert.equal(next.clips.length, 2);
      writeFileSync(join(spec.directory, "Source.mid"), Buffer.from([1, 2, 3]));
      assert.equal((await c.call("arrange", { action: "inspect", source: spec.directory })).status, "refused");
      assert.deepEqual(readFileSync(f), buf);
      assert.deepEqual(readFileSync(m), source());
    } finally {
      await c.close();
    }
  },
);
test("relative hardware rotations, generic edits and live curves need evidence", () => {
  for (const [name, a] of [
    ["surface", { action: "instrumentStep", steps: 1 }],
    ["surface", { action: "panStep", steps: 0 }],
    ["plugins", { action: "apply", plugin: "unknown" }],
    ["curve", { action: "apply", instance: "au-0000000000000000", parameter: "trim" }],
    ["live_midi", { action: "targetRamp", durationMs: 100, targets: [{ slot: 1, from: 0, to: 1 }] }],
  ]) {
    assert.ok(validate("logic_" + name, a));
  }
});

test("read-only protects staged clip changes, active lanes, controller macros and general plug-in batches", async () => {
  const e = new Engine(true);
  for (const [name, args] of [
    [
      "arrange",
      {
        action: "commit",
        source: "/tmp/source",
        directory: "/tmp/other",
        plan: "fake",
        confirm: true,
        edits: [{ op: "remove", clip: "c1" }],
      },
    ],
    [
      "curve",
      {
        action: "apply",
        expected: 0,
        expectedTag: 777,
        revision: 1,
        points: [],
        parameter: "trim",
        instance: "au-0000000000000000",
        confirm: true,
        plan: "fake",
      },
    ],
    [
      "plugins",
      {
        action: "apply",
        window: "w",
        project: "p",
        plugin: "Test",
        stripName: "Track",
        confirm: true,
        plan: "none",
        changes: [{ name: "Drive", ref: "r", unit: "raw", value: 2, expected: 0 }],
      },
    ],
    [
      "live_midi",
      {
        action: "targetRamp",
        expectedName: "Test",
        track: "t",
        destination: "m",
        project: "p",
        allowSound: true,
        confirm: true,
        learned: true,
        targets: [{ slot: 1, from: 0, to: 1 }],
        durationMs: 200,
      },
    ],
  ]) {
    const r = await e.call("logic_" + name, args);
    assert.equal(r.code, "read_only", JSON.stringify(r));
    assert.deepEqual(r.dispatched, []);
  }
});
