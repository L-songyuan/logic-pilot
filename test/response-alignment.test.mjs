import { test } from "node:test";
import assert from "node:assert/strict";
import { alignTakes } from "../src/response-alignment.ts";

function noise(i) {
  let x = Math.imul(i ^ 0x51bff4, 0x7feb352d);
  x = Math.imul(x ^ (x >>> 16), 0x846ca68b);
  return (x ^ (x >>> 16)) >> 18;
}

function take(fn, sampleRate = 8000, frames = sampleRate) {
  const bytes = Buffer.alloc(44 + 4 * frames);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 4, 28);
  bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(4 * frames, 40);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(fn(i));
    bytes.writeInt16LE(v, 44 + 4 * i);
    bytes.writeInt16LE(-v, 46 + 4 * i);
  }
  return { bytes, meta: { frames, sampleRate } };
}

test("one signed shift per stereo take preserves gain changes and local edits", () => {
  const taps = [
    take(noise),
    take((i) => 0.6 * noise(i - 110) + (i > 2500 && i < 5500 ? noise(i + 99072) : 0)),
    take((i) => noise(i + 19)),
  ];
  const before = taps.map((t) => Buffer.from(t.bytes));
  const result = alignTakes(taps);
  assert.equal(result.accepted, true);
  assert.deepEqual(result.offsets, [0, 110, -19]);
  assert.equal(result.commonFrames, 8000 - 129);
  assert.ok(result.confidence > 0.7 && result.confidence <= 1);
  assert.deepEqual(
    taps.map((t) => t.bytes),
    before,
  );
});

test("unchanged and maximum-length high-rate recordings", () => {
  const a = take(noise);
  assert.equal(alignTakes([a, a, a]).commonFrames, 8000);
  const high = (fn) => take(fn, 192000, 8 * 192000);
  const result = alignTakes([high(noise), high((i) => noise(i - 7001)), high((i) => noise(i - 4531))]);
  assert.deepEqual(result.offsets, [0, 7001, 4531]);
});

test("low level, DC, periodic peaks, unrelated audio and missing repeat anchors stay unaligned", () => {
  for (const fn of [
    () => 0,
    () => 500,
    (i) => noise(i) / 2000,
    (i) => 9000 * Math.sin((2 * Math.PI * i) / 40),
  ]) {
    const a = take(fn);
    assert.equal(alignTakes([a, a, a]).accepted, false);
  }
  const a = take(noise),
    other = take((i) => noise(i + 99999));
  for (const taps of [
    [a, other, a],
    [a, a, other],
    [a, take((i) => (i < 2500 ? noise(i) : 0)), a],
  ]) {
    assert.equal(alignTakes(taps).accepted, false);
  }
});

test("reject boundary, excessive pairwise span, changing offsets and incompatible grids", () => {
  const a = take(noise);
  for (const taps of [
    [a, take((i) => noise(i - 320)), a],
    [a, take((i) => noise(i + 300)), take((i) => noise(i - 100))],
    [a, take((i) => noise(i - (i < 4000 ? 30 : 110))), a],
    [a, take(noise, 16000), a],
    [a, a],
    [a, { ...a, bytes: a.bytes.subarray(1) }, a],
  ]) {
    const result = alignTakes(taps);
    assert.equal(result.accepted, false);
    assert.deepEqual(result.offsets, [0, 0, 0]);
    assert.equal(result.commonFrames, 0);
  }
});
