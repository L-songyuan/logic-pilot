import { test, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wave, sine } from "./studio-fixtures.mjs";
import { native } from "../src/engine.ts";
const dir = mkdtempSync(join(tmpdir(), "Logic Pilot reference "));
after(() => rmSync(dir, { force: true, recursive: true }));
const mac = { skip: process.platform !== "darwin" };
const inspect = async (path, extra = {}) => {
  const result = await native("reference", { action: "inspect", path, ...extra });
  assert.equal(result.status, "observed", JSON.stringify(result).slice(0, 200));
  return result.analysis;
};
test("known C, Am, F, G triads with piano-like harmonics and uncertain key handling", mac, async () => {
  const chords = [
    [60, 64, 67],
    [57, 60, 64],
    [53, 57, 60],
    [55, 59, 62],
  ];
  const f = wave(dir, "triads", 8, (t) => {
    let out = 0;
    for (const note of chords[Math.floor(t / 2)]) {
      const phase = 2 * Math.PI * 440 * 2 ** ((note - 69) / 12) * t;
      out += 0.12 * (Math.sin(phase) + 0.3 * Math.sin(2 * phase) + 0.18 * Math.sin(3 * phase));
    }
    return out * (0.65 + 0.35 * Math.exp(-3 * (t % 2)));
  });
  const report = await inspect(f);
  assert.deepEqual(
    report.harmony.chords.map((c) => c.chord),
    ["C", "Am", "F", "G"],
  );
  assert.deepEqual(
    report.harmony.chords.map((c) => c.from),
    [0, 2, 4, 6],
  );
  assert.ok(report.harmony.key.candidates.slice(0, 2).some((c) => c.name === "C major"));
  assert.ok(report.timeline.reviewWindows.length >= 1);
  const one = await inspect(f, { seconds: 1.8 });
  assert.equal(one.harmony.key.reliable, false);
  assert.ok(Math.abs(report.spectrum.bands.reduce((s, b) => s + b.percent, 0) - 100) < 0.01);
});
test("120, 96 and 153 BPM pulse references are resolved at 44.1/48 kHz", mac, async () => {
  for (const [bpm, rate] of [
    [120, 48000],
    [96, 44100],
    [153, 48000],
  ]) {
    const file = wave(
      dir,
      "pulse" + bpm,
      9,
      (t) => {
        const phase = t % (60 / bpm);
        return phase < 0.065 ? Math.sin(phase * 2 * Math.PI * 1280) * 0.6 * Math.exp(-phase * 78) : 0;
      },
      { rate, channels: 1 },
    );
    const { rhythm: r } = await inspect(file);
    assert.ok(Math.abs(r.bpm - bpm) < 1, JSON.stringify(r));
    assert.ok(r.onsets >= 12);
    assert.ok(r.candidates.length > 0);
  }
});
test(
  "antiphase bass is present in the spectrum, flagged in mono, and never classified as a triad",
  mac,
  async () => {
    const signal = sine(90, 0.2);
    const path = wave(dir, "opposite", 3, (t, c) => signal(t) * (c ? -1 : 1));
    const high = wave(dir, "higher", 2, sine(1400));
    const result = await native("reference", { action: "compare", path, otherPath: high });
    assert.equal(result.status, "observed");
    const a = result.analysis,
      b = result.reference;
    assert.equal(a.seconds, 2);
    assert.ok(a.spectrum.lowSideEnergyRatio > 0.999);
    assert.ok(a.checks.includes("check_low_end_in_mono"));
    assert.equal(a.levels.stereoCorrelation, -1);
    assert.ok(a.spectrum.bands[1].percent > 99);
    assert.ok(Math.abs(a.spectrum.powerCentroidHz - 90) < 1);
    assert.ok(b.spectrum.bands[4].percent > 99);
    assert.ok(a.harmony.chords.every((c) => c.chord === "?"));
    assert.ok(result.difference.bands.find((s) => s.name === "bass").percentPointDelta > 98);
    assert.equal(result.difference.correlation, -2);
  },
);
test("silence, steady pitch and out-of-range windows do not invent a beat, notes or level", mac, async () => {
  const silent = wave(dir, "silent", 3, () => 0);
  const empty = await inspect(silent);
  assert.equal(empty.levels.integratedLUFS, undefined);
  assert.equal(empty.rhythm.bpm, undefined);
  assert.deepEqual(empty.harmony.key.candidates, []);
  assert.deepEqual(empty.timeline.reviewWindows, []);
  assert.equal(empty.spectrum.powerCentroidHz, undefined);
  assert.ok(empty.harmony.chords.every((s) => s.chord === "?"));
  const tone = await inspect(wave(dir, "tone", 6, sine(440)));
  assert.equal(tone.rhythm.bpm, undefined, JSON.stringify(tone.rhythm));
  assert.equal(tone.harmony.key.reliable, false);
  const denied = await native("reference", { action: "inspect", path: silent, start: 10 });
  assert.equal(denied.status, "refused");
});
