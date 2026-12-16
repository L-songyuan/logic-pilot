import { test } from "node:test";
import assert from "node:assert/strict";
import { convertEvents, compareNotes, positionTicks } from "../src/notes.ts";
import { parseStrict, summarize, transform } from "../src/midi.ts";
const ctx = { meter: "4/4", division: 16, originBar: 5, bpm: 96 };
const row = {
  Status: "音符",
  row: 2,
  ChRaw: 2,
  Position: [5, 1, 1, 1],
  Length: [0, 2, 3, 48],
  pitch: 62,
  velocity: 50,
};
test("Logic positions are one-based, lengths are zero-based", () => {
  assert.equal(positionTicks([5, 1, 1, 1], ctx), 0);
  assert.equal(positionTicks([5, 2, 1, 1], ctx), 960);
  assert.equal(positionTicks([0, 2, 3, 48], ctx, true), 2688);
  assert.equal(positionTicks([6, 1, 1, 1], { ...ctx, meter: "6/8" }), 2880);
  assert.equal(positionTicks([5, 1, 1, 7], ctx), 6);
  assert.equal(positionTicks([5, 2, 2, 2], { ...ctx, division: 8 }), 1441);
});
test("zero-length, bad interval and pre-origin positions fail", () => {
  for (const [time, duration] of [
    [[0, 0, 0, 0], true],
    [[4, 1, 1, 1], false],
    [[5, 0, 1, 1], false],
    [[5, 1, 5, 1], false],
    [[5, 1, 1, 241], false],
  ])
    assert.throws(() => positionTicks(time, ctx, duration));
});
test("Event List uses displayed 7-bit velocity and stable MIDI pitch", () => {
  const m = convertEvents(
    [
      row,
      { ...row, Status: "音色", Val: "4" },
      { ...row, Status: "控制", NumRaw: 11, Val: "92" },
      { ...row, Status: "未知" },
    ],
    ctx,
  );
  assert.deepEqual(m.notes, [{ pitch: 62, velocity: 50, start: 0, duration: 2.8, channel: 2 }]);
  assert.equal(m.programs[0].value, 4);
  assert.equal(m.cc[0].controller, 11);
  assert.equal(m.cc[0].value, 92);
  assert.equal(m.ignored.length, 1);
});
test("note equivalence includes channel and duplicate counts, ignores order", () => {
  const a = convertEvents([row], ctx).notes[0],
    b = { ...a, pitch: 63 };
  assert.equal(compareNotes([a, b], [b, a]).equal, true);
  assert.equal(compareNotes([a, a], [a]).equal, false);
  assert.equal(compareNotes([a], [{ ...a, channel: 1 }]).equal, false);
  assert.equal(compareNotes([a], [{ ...a, pitch: a.pitch + 12 }]).equal, false);
});
test("Logic SMF zero-length notes are distinguished from missing note-offs", () => {
  const raw = Buffer.from("4d546864000000060000000101e04d54726b0000000c00903c6000803c0000ff2f00", "hex");
  const d = parseStrict(raw),
    t = summarize(d).tracks[0];
  assert.equal(t.zeroLength, 1);
  assert.equal(t.zeroLengthExamples[0].pitch, 60);
  assert.equal(t.unpaired, 0);
  assert.equal(t.notes, 0);
  assert.throws(() => transform(d, { transpose: 1 }), /zero-length/);
});
