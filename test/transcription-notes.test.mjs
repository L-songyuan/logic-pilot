import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeMidi } from "midi-file";
import { compose } from "../src/midi.ts";
import { sha } from "../src/local.ts";
import { projectModel } from "../src/score-format.ts";
import { transcriptionNotes } from "../src/transcription-notes.ts";
import { fixture, track } from "./score-fixtures.mjs";

// Entirely synthetic scores. No native bridge, audio output, or user sessions.
function files(t) {
  const root = mkdtempSync(join(tmpdir(), "lp-note-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let i = 0;
  return (parts, ppq = 960, alter = (m) => m) => {
    const path = join(root, "score" + i++ + ".mid");
    const tracks = parts.map(([name, notes]) => ({
      name,
      notes: notes.map(({ pitch, tick, duration = 120, velocity = 80, channel = 1 }) => ({
        pitch,
        start: tick / 960,
        duration: duration / 960,
        velocity,
        channel,
      })),
    }));
    writeFileSync(path, Buffer.from(writeMidi(alter(compose({ tracks, ppq })))));
    return path;
  };
}
const line = Array.from({ length: 24 }, (_, i) => ({ tick: i * 480, pitch: 60 + (i % 7) }));
const anchor = (n, track = "Keys") => ({ ...n, track });
const evaluate = (midiPath, anchors, args = {}) => transcriptionNotes({ midiPath, anchors, ...args });

test("960 PPQ normalization, Unicode part mapping and expression scores", async (t) => {
  const save = files(t),
    referenceMidi = save([["钢琴", line]], 480),
    midiPath = save([["Keys", line]]);
  const args = { midiPath, referenceMidi, trackMap: [{ reference: "钢琴", candidate: "midi:2" }] };
  const exact = await transcriptionNotes(args);
  assert.equal(exact.summary.matched, line.length);
  assert.equal(exact.summary.completeReference, true);
  assert.equal(exact.tracks[0].track, "midi:2");
  assert.deepEqual(exact.issues, []);
  for (const value of Object.values(exact.metrics)) {
    assert.equal(value.score, 100);
    assert.equal(value.confidence, 1);
  }
  const moved = line.map((n) => ({ ...n, tick: n.tick + 30, duration: 60, velocity: 35 }));
  const shifted = await transcriptionNotes({ ...args, midiPath: save([["Keys", moved]]) });
  assert.equal(shifted.summary.comparisonDigest, exact.summary.comparisonDigest);
  assert.notEqual(shifted.summary.candidateDigest, exact.summary.candidateDigest);
  assert.equal(shifted.metrics.pitch.score, 100);
  assert(shifted.metrics.rhythm.score < 80);
  assert.equal(shifted.metrics.rhythm.details.meanAbsoluteTicks, 30);
  assert(shifted.issues.some((i) => i.code === "onset_offset" && i.offsetTicks === 30));
  const strict = await transcriptionNotes({ ...args, tolerance: 0 });
  assert.notEqual(strict.summary.comparisonDigest, exact.summary.comparisonDigest);
});

test("one-to-one pairs include unisons and mixed tolerance windows without counting unsampled extras", async (t) => {
  const save = files(t);
  const midiPath = save([
    ["Keys", [{ tick: 10, pitch: 64, duration: 10 }, { tick: 50, pitch: 64, duration: 10 }, ...line.slice(3)]],
  ]);
  const anchors = [
    anchor({ tick: 10, pitch: 64, tolerance: 80 }),
    anchor({ tick: 10, pitch: 64, tolerance: 0 }),
    anchor({ tick: 50, pitch: 64, tolerance: 0 }),
  ];
  const x = await evaluate(midiPath, anchors);
  assert.deepEqual([x.summary.matched, x.summary.missing, x.summary.extra, x.summary.unchecked], [2, 1, 0, 21]);
  assert(!x.issues.some((i) => i.code === "extra_note"));
  assert(x.metrics.pitch.confidence < 0.6);
  const all = await evaluate(midiPath, anchors, { completeReference: true });
  assert.equal(all.summary.extra, 21);
  assert(all.metrics.pitch.score < 20);
  assert(all.metrics.voices.score < 20);
  assert(all.metrics.rhythm.score < 20);
  assert(all.issues.some((i) => i.code === "extra_note"));
});

test("wrong chord tone, wrong channel, missing voice and added tracks have distinct diagnostics", async (t) => {
  const save = files(t);
  const triad = [60, 64, 67].map((pitch) => anchor({ tick: 0, pitch, channel: 1 }));
  const midiPath = save([
    [
      "Keys",
      [
        { tick: 0, pitch: 60 },
        { tick: 0, pitch: 65 },
        { tick: 0, pitch: 67, channel: 2 },
      ],
    ],
    ["FX", [{ tick: 4200, pitch: 72 }]],
  ]);
  const r = await evaluate(midiPath, [...triad, anchor({ tick: 5000, pitch: 48 }, "Bass")], {
    completeReference: true,
  });
  assert.equal(r.metrics.pitch.details.chordOnsets, 1);
  assert.equal(r.metrics.pitch.details.completeChords, 0);
  assert.equal(r.metrics.rhythm.details.onsetPairs, 3);
  assert.equal(r.metrics.voices.details.assigned, 1);
  assert.equal(r.summary.missing, 2);
  assert.equal(r.summary.extra, 2);
  for (const code of ["pitch_difference", "channel_difference", "unmapped_voice", "extra_voice"])
    assert(
      r.issues.some((x) => x.code === code),
      code,
    );
  assert(r.weakSpans.some((x) => x.fromTick === 3840));
  const wrong = await evaluate(midiPath, [anchor({ pitch: 60, tick: 0 }, "FX")]);
  assert.equal(wrong.metrics.pitch.score, 100);
  assert.equal(wrong.metrics.voices.score, 0);
  assert.equal(wrong.issues.find((x) => x.code === "voice_difference").candidateTrack, "midi:2");
});

test("a sparse anchor sample cannot certify a dense stack", async (t) => {
  const save = files(t),
    a = line.map((n) => anchor(n));
  const path = save(Array.from({ length: 16 }, (_, i) => [i ? "layer-" + i : "Keys", line]));
  const spot = await evaluate(path, a);
  assert.equal(spot.metrics.pitch.score, 100);
  assert(spot.metrics.voices.confidence < 0.2);
  const all = await evaluate(path, a, { completeReference: true });
  assert(all.metrics.pitch.score < 15 && all.metrics.voices.score < 15);
  assert(all.issues.length <= 24 && all.summary.issueCount > all.issues.length);
});

test("native score uses the absolute region offset, loop boundaries and track UUID", async () => {
  const raw = fixture(),
    m = projectModel(raw);
  const r = await transcriptionNotes(
    { anchors: [{ track, tick: 0, pitch: 60, velocity: 48, duration: 240, channel: 1 }] },
    m,
  );
  assert.equal(r.summary.candidateDigest, sha(raw));
  assert.equal(r.summary.matched, 1);
  assert.equal(r.metrics.voices.score, 100);
  assert(r.metrics.voices.confidence < 0.6);
  const c = m.clips[0];
  c.start = 300;
  c.length = 960;
  c.placement[13] |= 2;
  c.placement.writeUInt32LE(2500, 28);
  const x = await transcriptionNotes(
    { anchors: [300, 1260, 2220].map((tick) => anchor({ tick, pitch: 60 })), fromTick: 1260, toTick: 2220 },
    m,
  );
  assert.deepEqual([x.summary.referenceNotes, x.summary.candidateNotes, x.summary.matched], [1, 1, 1]);
  c.trim = 24;
  await assert.rejects(transcriptionNotes({ anchors: [anchor(line[0])] }, m), /trimmed/);
});

test("no self-comparison, unknown mapping, bogus inputs, unpaired releases, or invented evidence", async (t) => {
  const save = files(t),
    midiPath = save([["Keys", line]]);
  const noRef = await transcriptionNotes({ midiPath });
  assert.deepEqual(noRef.metrics, {});
  await assert.rejects(transcriptionNotes({ midiPath, referenceMidi: midiPath }), /itself/);
  await assert.rejects(transcriptionNotes({ midiPath, referenceMidi: save([["Keys", line]]) }), /identical/);
  await assert.rejects(
    evaluate(midiPath, [anchor(line[0])], { trackMap: [{ reference: "Keys", candidate: "unknown" }] }),
    /one-to-one/,
  );
  await assert.rejects(evaluate(midiPath, [{ track: "K", tick: -1, pitch: 90 }]), /Invalid/);
  await assert.rejects(evaluate(midiPath, [anchor(line[0])], { fromTick: 2, toTick: 2 }), /Invalid/);
  const broken = save([["Keys", line]], 960, (m) => {
    m.tracks[1] = m.tracks[1].filter((e) => e.type !== "noteOff");
    return m;
  });
  await assert.rejects(evaluate(broken, [anchor(line[0])]), /Unclosed/);
  await assert.rejects(transcriptionNotes({ midiPath }, undefined, AbortSignal.abort()), {
    name: "AbortError",
  });
});

test("a full reference supports thin and rest windows, but added notes still fail", async (t) => {
  const save = files(t);
  const referenceMidi = save([["Keys", line]], 480),
    midiPath = save([["Keys", line]]);
  for (const [fromTick, toTick, total] of [
    [0, 480, 1],
    [0, 1440, 3],
    [150, 460, 0],
  ]) {
    const reading = await transcriptionNotes({ referenceMidi, midiPath, fromTick, toTick });
    assert.equal(reading.summary.noOnsets, total === 0);
    assert.equal(reading.summary.matched, total);
    for (const metric of Object.values(reading.metrics)) {
      assert.equal(metric.score, 100);
      assert(metric.confidence >= 0.6);
    }
  }
  const crowded = save([["Keys", [...line, { tick: 240, pitch: 67 }]]]);
  const error = await transcriptionNotes({ referenceMidi, midiPath: crowded, fromTick: 150, toTick: 460 });
  assert.equal(error.summary.extra, 1);
  assert.equal(error.metrics.pitch.score, 0);
  const sampled = await evaluate(
    midiPath,
    line.map((n) => anchor(n)),
    { fromTick: 150, toTick: 460 },
  );
  assert.deepEqual(sampled.metrics, {});
});

test("unison expression follows mapped voices even when tracks are reordered", async (t) => {
  const save = files(t);
  const response = line.map((n) => ({ ...n, velocity: 124, duration: 320 }));
  const referenceMidi = save([
    ["Keys", line],
    ["Pad", response],
  ]);
  const midiPath = save([
    ["Pad", response],
    ["Keys", line],
  ]);
  const r = await transcriptionNotes({ midiPath, referenceMidi });
  assert.equal(r.metrics.rhythm.score, 100);
  assert.equal(r.metrics.voices.score, 100);
  assert.equal(r.summary.matched, 48);
  const path = save([
    [
      "Keys",
      [
        { tick: 70, duration: 10, pitch: 60 },
        { tick: 100, pitch: 60 },
      ],
    ],
  ]);
  const matched = await evaluate(path, [anchor({ tick: 100, pitch: 60 })]);
  assert.equal(matched.metrics.rhythm.details.meanAbsoluteTicks, 0);
  assert.equal(matched.summary.unchecked, 1);
});
