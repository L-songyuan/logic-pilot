import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wave, sine } from "./studio-fixtures.mjs";
import { verifyDelivery } from "../src/transcription-delivery.ts";
import { sha } from "../src/local.ts";

// Small local WAVs exercise file identity. Every native call is simulated,
// including all measurements and the longer-than-ten-minute test timeline.
function fixture(t, seconds = 2.3) {
  const dir = mkdtempSync(join(tmpdir(), "lp-delivery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const referencePath = wave(dir, "reference", 6, sine(330), { rate: 8000 });
  const path = wave(dir, "render", seconds, sine(220), { rate: 8000 });
  const rate = 8000,
    frames = Math.round(seconds * rate),
    fileBytes = statSync(path).size;
  const args = {
    bounceId: "test-job",
    referencePath,
    referenceDigest: sha(readFileSync(referencePath)),
    afterMs: 100,
    alignmentMs: 25,
    sections: [
      { id: "intro", fromTick: 3840, toTick: 5760, referenceStart: 2, seconds: 1 },
      { id: "answer", fromTick: 5760, toTick: 7680, referenceStart: 3, seconds: 1 },
    ],
  };
  const receipt = {
    status: "verified",
    phase: "completed",
    stable: true,
    bounceId: args.bounceId,
    startedAtMs: 101,
    path,
    fileBytes,
    audio: { path, duration: seconds, frames, sampleRate: rate, channels: 2, fileBytes },
  };
  const calls = [];
  const run = (overrides = {}, signal) =>
    verifyDelivery(args, signal, async (op, a) => {
      calls.push({ op, ...a });
      if (op === "bounce" && a.action === "status") return overrides.poll?.(receipt, calls) ?? receipt;
      if (op === "audio" && a.action === "analyze") {
        const a1 = {
          ...receipt.audio,
          status: "observed",
          completeWindow: true,
          start: Math.floor(a.start * rate) / rate,
          seconds: Math.floor(a.seconds * rate) / rate,
          silent: false,
          samplePeakDbFS: a.bins ? -1 : -85,
          estimatedTruePeakDbTP: a.bins ? -0.9 : -84,
          samplesAtOrAboveFullScale: 0,
          integratedLUFS: -14,
          peakEnvelope: Array(500).fill(0.1),
        };
        return overrides.analyze?.(a1, a) ?? a1;
      }
      assert.equal(op, "transcriptionAudio");
      assert.equal(a.action, "compare");
      assert.equal(a.candidatePath, path);
      assert.equal(a.referencePath, referencePath);
      const result = {
        status: "observed",
        inputs: {
          candidateRate: rate,
          candidateChannels: 2,
          candidateStart: a.candidateStart,
          referenceRate: rate,
          referenceStart: a.referenceStart,
          seconds: a.seconds,
        },
        alignment: { offsetMs: 10, accepted: true, commonSeconds: a.seconds - 0.01 },
        measurements: { levelDeltaDb: -1.7 },
        metrics: { master: { score: 88, confidence: 1 }, dynamics: { score: 92, confidence: 0.95 } },
        issues: [],
        timeline: [],
      };
      return overrides.compare?.(result, a) ?? result;
    });
  return { args, receipt, path, calls, run };
}

test("delivery binds time, receipt and file hashes, without certifying a live take or launching another bounce", async (t) => {
  const { run, calls, path } = fixture(t);
  const r = await run({
    compare: (data) => ({
      ...data,
      issues: [{ dimension: "space", at: 1.1, code: "stereo_width", delta: 0.23, severity: 80 }],
    }),
  });
  assert.equal(r.status, "verified", JSON.stringify(r));
  assert.equal(r.fileVerified, true);
  assert.equal(r.sourceVerified, false);
  assert.equal(r.productionAccepted, false);
  assert.equal(r.retryWithoutInspection, false);
  assert.equal(r.candidateDigest, sha(readFileSync(path)));
  assert.equal(r.checks.integratedLUFS, -14);
  assert.equal(r.comparison.metrics.master.score, 88);
  assert.equal(r.issues[0].section, "answer");
  assert.equal(r.issues[0].at, 1.11);
  assert.equal(r.issues[0].referenceAt, 3.1);
  assert.equal(r.issues[0].blocking, false);
  assert.deepEqual(
    calls.map((x) => x.action),
    ["status", "analyze", "analyze", "compare", "status"],
  );
  assert.deepEqual(
    calls.filter((x) => x.action === "compare").map((x) => [x.referenceStart, x.candidateStart, x.seconds]),
    [[2, 0, 2]],
  );
});

test("pending, unstable, wrong-ID and stale receipts never reach a decoder", async (t) => {
  for (const patch of [
    { status: "unverified", phase: "rendering" },
    { stable: false },
    { bounceId: "wrong" },
    { startedAtMs: 100 },
    { startedAtMs: undefined },
    { startedAtMs: Date.now() + 30000 },
  ]) {
    const f = fixture(t);
    Object.assign(f.receipt, patch);
    const result = await f.run();
    assert.notEqual(result.status, "verified");
    assert.equal(result.retryWithoutInspection, false);
    assert.deepEqual(
      f.calls.map((x) => x.action),
      ["status"],
    );
  }
});

test("unacceptable level, clipped samples, abrupt termination and incomplete measurements block verification", async (t) => {
  for (const [patch, code] of [
    [{ samplesAtOrAboveFullScale: 1 }, "full_scale_samples"],
    [{ estimatedTruePeakDbTP: 1.4 }, "true_peak_over"],
    [{ silent: true }, "silent_export"],
    [{ samplePeakDbFS: -5 }, "abrupt_end"],
    [{ integratedLUFS: undefined }, "unmeasurable_loudness"],
  ]) {
    const f = fixture(t);
    const out = await f.run({ analyze: (data) => ({ ...data, ...patch }) });
    assert.equal(out.status, "unverified");
    assert(out.issues.some((i) => i.blocking && i.code === code));
  }
  const f = fixture(t);
  assert.equal((await f.run({ analyze: (d) => ({ ...d, completeWindow: false }) })).status, "refused");
  const gap = await f.run({ compare: (d) => ({ ...d, timeline: [{ at: 1.2, end: 1.9, levelDeltaDb: -50 }] }) });
  assert.equal(gap.issues[0].section, "answer");
  assert.equal(gap.status, "unverified");
  assert.notEqual(
    (await f.run({ compare: () => ({ status: "refused", code: "comparison_range" }) })).status,
    "verified",
  );
});

test("missing frames, excessive tails, changed files, a copied reference and interruption never pass", async (t) => {
  const short = fixture(t, 1.999875);
  assert.equal((await short.run()).issues[0].missingFrames, 1);
  assert.equal((await fixture(t, 13).run()).issues[0].code, "long_tail");
  const a = fixture(t);
  a.args.referenceDigest = "0".repeat(64);
  assert.equal((await a.run()).code, "delivery_reference");
  const b = fixture(t);
  writeFileSync(b.path, readFileSync(b.args.referencePath));
  assert.equal((await b.run()).code, "delivery_self");
  const c = fixture(t);
  const changed = await c.run({
    compare: (d) => {
      const bytes = readFileSync(c.path);
      bytes[80] ^= 4;
      writeFileSync(c.path, bytes);
      return d;
    },
  });
  assert.equal(changed.code, "delivery_changed");
  const d = fixture(t);
  assert.equal(
    (await d.run({ poll: (receipt, calls) => (calls.length > 1 ? { ...receipt, stable: false } : receipt) }))
      .code,
    "delivery_changed",
  );
  const e = fixture(t);
  assert.equal((await e.run({}, AbortSignal.abort())).code, "cancelled");
  assert.equal(e.calls.length, 0);
});

test("long timelines preserve absolute reference offsets and accumulate candidate offsets across bounded windows", async (t) => {
  const f = fixture(t);
  f.args.sections = [
    { id: "a", fromTick: 100, toTick: 200, referenceStart: 35, seconds: 450 },
    { id: "b", fromTick: 200, toTick: 300, referenceStart: 485, seconds: 150 },
    { id: "c", fromTick: 300, toTick: 400, referenceStart: 635, seconds: 10 },
  ];
  f.receipt.audio.duration = 610;
  f.receipt.audio.frames = 610 * 8000;
  const result = await f.run();
  assert.equal(result.status, "verified", JSON.stringify(result));
  assert.equal(result.checks.meterWindows, 2);
  assert.equal(result.checks.integratedLUFS, undefined);
  assert.deepEqual(
    f.calls
      .filter((x) => x.op === "transcriptionAudio")
      .map((x) => [x.referenceStart, x.candidateStart, x.seconds]),
    [
      [35, 0, 600],
      [635, 600, 10],
    ],
  );
  assert.equal(result.comparison.metrics.dynamics.seconds, 610);
});

test("consecutive short gaps accumulate without joining gaps across healthy windows", async (t) => {
  const f = fixture(t);
  const timeline = Array.from({ length: 6 }, (_, i) => ({
    at: i / 10,
    end: (i + 1) / 10,
    levelDeltaDb: -40 - i,
  }));
  const gap = await f.run({ compare: (r) => ({ ...r, timeline }) });
  assert.equal(gap.status, "unverified");
  assert.deepEqual([gap.issues[0].seconds, gap.issues[0].referenceAt, gap.issues[0].deltaDb], [0.6, 2, -45]);
  timeline[3].levelDeltaDb = 1;
  assert.equal((await f.run({ compare: (r) => ({ ...r, timeline }) })).status, "verified");
});
