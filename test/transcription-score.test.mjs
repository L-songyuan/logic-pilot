import { test } from "node:test";
import assert from "node:assert/strict";
import { fidelityScore, iterationDecision } from "../src/transcription-score.ts";

const names = "pitch rhythm voices timbre dynamics bass space master listening".split(" ");
const metric = (score, confidence = 1) => ({ score, confidence });
const part = (id, score = 95, extra = {}) => ({
  id,
  metrics: Object.fromEntries(names.map((k) => [k, metric(score)])),
  issues: [],
  ...extra,
});
const report = (sections, rest = {}) => fidelityScore({ scope: "score", sections, ...rest });
const decide = (current, best, args = {}) => iterationDecision({ current, best, ...args });

test("scope selects the evidence and preserves section and dimension weights", () => {
  const a = part("a", 100);
  a.metrics.pitch = metric(60);
  const b = part("b", 80, { weight: 3 });
  const result = report([a, b], { scope: "remake" });
  assert.deepEqual(Object.keys(result.metrics), names);
  assert.deepEqual(Object.values(result.weights), [15, 10, 15, 20, 10, 10, 10, 5, 5]);
  assert.equal(result.metrics.pitch.score, 75);
  assert.equal(result.score, 83.5);
  assert.equal(result.minimum, 60);
  assert.equal(result.weakest.section, "a");
  assert.equal(result.sections[0].score, 94);
  const score = report([a]);
  assert.deepEqual(Object.keys(score.metrics), names.slice(0, 3));
  assert.equal(score.score, 85);
  assert.equal(report([a], { weights: { pitch: 25 } }).score, 80);
  assert.equal(a.metrics.pitch.score, 60);
});

test("confidence and coverage prevent silence or isolated anchors from passing", () => {
  const blank = report([{ id: "empty", metrics: {}, issues: [] }]);
  assert.equal("score" in blank, false);
  assert.equal(blank.confidence, 0);
  assert.equal(blank.weakest, null);
  const a = part("sparse", 99);
  a.metrics.voices = metric(98, 0.2);
  a.metrics.pitch = metric(30, 0);
  const r = report([a]);
  assert.equal(r.gaps, 2);
  assert.equal(r.eligible, false);
  assert.equal(r.partial, true);
  assert.equal(r.metTarget, false);
  assert.equal(r.coverage, 0.25);
  assert.equal(r.confidence, 0.325);
  assert.deepEqual(
    r.priorities.map((i) => i.code),
    ["missing_evidence", "low_confidence"],
  );
});

test("short section below floor or a severe issue defeats a high average", () => {
  const a = part("fill", 95);
  a.metrics.rhythm = metric(74);
  const r = report([a, part("long", 100, { weight: 1000 })]);
  assert.ok(r.score > 99);
  assert.equal(r.metTarget, false);
  assert.equal(r.belowFloor, 1);
  const issue = { dimension: "voices", code: "missing_part", severity: 95, at: 1.2, atTick: 240, track: "t" };
  const high = report([part("a", 99, { issues: [issue] })]);
  assert.equal(high.critical, 1);
  assert.equal(high.serious, 1);
  assert.equal(high.metTarget, false);
  assert.deepEqual(high.priorities[0], { ...issue, section: "a" });
});

test("focus uses only explicitly selected dimensions and cannot replace a full evaluation", () => {
  const r = report([part("a")], { scope: "remake", profile: "focus", weights: { bass: 1 } });
  assert.deepEqual(Object.keys(r.metrics), ["bass"]);
  assert.equal(r.fullScope, false);
  assert.equal(r.metTarget, true);
  assert.equal(decide(r, report([part("a")], { scope: "remake" })).reason, "different_scope");
});

test("reject malformed evidence, weights, targets, identifiers and iteration limits", () => {
  for (const weights of [
    { pitch: 0 },
    { voices: -1 },
    { rhythm: NaN },
    { foo: 1 },
    { pitch: "1" },
    { bass: 1 },
    null,
  ])
    assert.throws(() => report([part("a")], { weights }));
  for (const arg of [{ profile: "focus" }, { scope: "foo" }, { target: 101 }, { target: 75, floor: 77 }])
    assert.throws(() => report([part("a")], arg));
  for (const sections of [
    [],
    [part("a"), part("a")],
    [part("")],
    [part("x", Infinity)],
    [part("x", NaN)],
    [part("x", -1)],
    [part("x", 90, { weight: 0 })],
    [{ id: "x", metrics: { pitch: metric(100, 1.1) } }],
    [{ id: "x", metrics: { unknown: metric(99) } }],
  ])
    assert.throws(() => report(sections));
  for (const bad of [{ at: -1 }, { atTick: 2.5 }, { severity: 101 }, { dimension: "wrong" }, { code: "" }])
    assert.throws(() =>
      report([part("x", 90, { issues: [{ dimension: "pitch", severity: 80, code: "late", ...bad }] })]),
    );
  const r = report([part("a")]);
  for (const arg of [{ round: 0 }, { stale: 0.5 }, { maxRounds: null }, { patience: 0 }, { minGain: -1 }])
    assert.throws(() => decide(r, undefined, arg));
  assert.throws(() => decide({ ...r, score: 100 }));
});

test("iteration compares the same cells even when sections move and guards regressions", () => {
  const best = report([part("a", 85), part("b", 87)]);
  const newer = report([part("b", 90), part("a", 86)]);
  assert.equal(decide(newer, best).decision, "keep");
  assert.equal(decide(best, newer).decision, "revert");
  const a = part("a", 99);
  a.metrics.voices = metric(79);
  assert.equal(decide(report([a, part("b", 99)]), best).reason, "local_regression");
  assert.equal(decide(report([a]), best).decision, "review");
  assert.equal(
    decide(report([part("a", 99), part("b", 99, { weight: 2 })]), best).reason,
    "different_sections",
  );
});

test("partial improvement is provisional and dropping evidence never earns a gain", () => {
  const partial = (n) => report([{ id: "a", metrics: { pitch: metric(n), rhythm: metric(n) } }]);
  const r = decide(partial(94), partial(80));
  assert.equal(r.decision, "keep");
  assert.equal(r.metTarget, false);
  assert.equal(r.needsEvidence, true);
  assert.equal(r.commonCoverage, 0.625);
  assert.equal(decide(partial(99), report([part("a", 80)])).reason, "lost_evidence");
  assert.equal(decide(partial(99)).decision, "review");
  const tiny = report([{ id: "a", metrics: { pitch: metric(90) } }]);
  assert.equal(decide(partial(99), tiny).reason, "insufficient_common_evidence");
});

test("target, round budget and patience stop independently", () => {
  const a = report([part("a", 85)]),
    b = report([part("a", 85.1)]),
    hit = report([part("a", 90)]);
  assert.equal(decide(hit, a).stopReason, "target");
  assert.equal(decide(b, a, { round: 3, maxRounds: 3 }).stopReason, "max_rounds");
  assert.equal(decide(b, a, { stale: 1 }).stopReason, "stalled");
  assert.equal(decide(a, a, { minGain: 0 }).stale, 1);
  assert.equal(decide(a).stop, false);
  assert.equal(decide(b, a, { stale: 1, minGain: 0.01 }).stale, 0);
});

test("a severe defect in another section cannot hide behind a repair elsewhere", () => {
  const issues = [{ dimension: "voices", code: "missing_part", severity: 86, track: "t" }];
  const before = report([part("a", 80, { issues }), part("b", 80)]);
  const after = report([part("a", 97), part("b", 97, { issues })]);
  const result = decide(after, before);
  assert.equal(result.decision, "revert");
  assert.equal(result.reason, "local_regression");
});
