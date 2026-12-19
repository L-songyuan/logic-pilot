import type { Args } from "./catalog.ts";

const defaults = {
  pitch: 15,
  rhythm: 10,
  voices: 15,
  timbre: 20,
  dynamics: 10,
  bass: 10,
  space: 10,
  master: 5,
  listening: 5,
};
const dimensions = Object.keys(defaults);
const threshold = 0.6;
type Metric = { score: number; confidence: number; details?: unknown };
type Issue = Args & { dimension: string; code: string; severity: number };
type Section = { id: string; weight: number; metrics: Record<string, Metric>; issues: Issue[] };
type Cell = { section: string; dimension: string; weight: number; score?: number; confidence: number };

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
function object(v: unknown): Args {
  check(
    v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(v)),
    "Expected an object.",
  );
  return v as Args;
}
function number(v: unknown, name: string, max = 100) {
  check(typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max, `Invalid ${name}.`);
  return v;
}
function positive(v: unknown) {
  const n = number(v, "weight", 1e9);
  check(n >= 1e-9, "Weights must be positive.");
  return n;
}
function label(v: unknown) {
  check(typeof v === "string" && v.trim() && v === v.trim(), "Expected a nonempty identifier.");
  return v.normalize("NFC");
}
function section(input: unknown, keys: string[]): Section {
  const row = object(input),
    metrics: Record<string, Metric> = {};
  for (const [key, value] of Object.entries(object(row.metrics))) {
    check(dimensions.includes(key), "Unknown metric.");
    const v = object(value);
    const score = number(v.score, "score"),
      confidence = number(v.confidence, "confidence", 1);
    if (keys.includes(key)) metrics[key] = { ...v, score, confidence };
  }
  const issues = row.issues === undefined ? [] : row.issues;
  check(Array.isArray(issues), "Invalid issues.");
  const entries = Array.from(issues, (item) => {
    const issue = object(item),
      dimension = label(issue.dimension);
    check(dimensions.includes(dimension), "Unknown issue dimension.");
    if (issue.track !== undefined) {
      if (typeof issue.track === "string") label(issue.track);
      else check(Number.isSafeInteger(issue.track) && Number(issue.track) >= 0, "Invalid issue track.");
    }
    if (issue.at !== undefined) number(issue.at, "at", Number.MAX_SAFE_INTEGER);
    if (issue.atTick !== undefined)
      check(Number.isInteger(number(issue.atTick, "atTick", Number.MAX_SAFE_INTEGER)), "Invalid tick.");
    return { ...issue, dimension, code: label(issue.code), severity: number(issue.severity, "severity") };
  });
  return {
    id: label(row.id),
    weight: positive(row.weight === undefined ? 1 : row.weight),
    metrics,
    issues: entries.filter((i) => keys.includes(i.dimension)),
  };
}

// Score and confidence have different denominators. Unknown cells contribute
// zero confidence and no numeric score. A weak measurement never shrinks its
// intended weight to make a poor musical result look better.
function aggregate(cells: Cell[]) {
  let total = 0,
    measured = 0,
    reliable = 0,
    points = 0,
    confidence = 0;
  let weakest: Cell | null = null;
  for (const c of cells) {
    total += c.weight;
    confidence += c.weight * c.confidence;
    if (c.confidence >= threshold) reliable += c.weight;
    if (!c.confidence || c.score === undefined) continue;
    measured += c.weight;
    points += c.weight * c.score;
    if (!weakest || c.score < weakest.score!) weakest = c;
  }
  return {
    ...(measured ? { score: Math.min(100, points / measured), minimum: weakest!.score } : {}),
    confidence: Math.min(1, confidence / total),
    coverage: reliable / total,
    weakest,
  };
}

function evaluate(a: Args) {
  check(a.scope === "score" || a.scope === "remake", "Choose score or remake.");
  const profile = a.profile === undefined ? "full" : a.profile;
  check(profile === "full" || profile === "focus", "Choose full or focus.");
  const target = number(a.target === undefined ? 90 : a.target, "target");
  const floor = number(a.floor === undefined ? Math.min(75, target) : a.floor, "floor", target);
  const valid = a.scope === "score" ? dimensions.slice(0, 3) : dimensions;
  const given = a.weights === undefined ? {} : object(a.weights);
  check(
    Object.keys(given).every((k) => valid.includes(k)),
    "Invalid dimension for scope.",
  );
  const keys = valid.filter((k) => profile === "full" || Object.hasOwn(given, k));
  check(keys.length, "Select focus dimensions using weights.");
  const weights = Object.fromEntries(
    keys.map((k) => [k, positive(Object.hasOwn(given, k) ? given[k] : defaults[k as keyof typeof defaults])]),
  );
  check(Array.isArray(a.sections) && a.sections.length, "Provide sections.");
  const rows = Array.from(a.sections, (v) => section(v, keys));
  check(new Set(rows.map((row) => row.id)).size === rows.length, "Duplicate section.");
  const priorities: (Issue & { section: string })[] = [];
  const cells: Cell[] = [];
  let gaps = 0,
    belowFloor = 0,
    serious = 0,
    critical = 0;
  const sections = rows.map((row) => {
    for (const issue of row.issues) {
      priorities.push({ ...issue, section: row.id });
      if (issue.severity >= 70) serious++;
      if (issue.severity >= 90) critical++;
    }
    const group = keys.map((dimension) => {
      const value = row.metrics[dimension];
      const cell: Cell = {
        section: row.id,
        dimension,
        weight: row.weight * weights[dimension],
        confidence: value?.confidence ?? 0,
      };
      if (cell.confidence > 0) cell.score = value.score;
      if (cell.confidence < threshold) {
        gaps++;
        priorities.push({
          section: row.id,
          dimension,
          code: cell.confidence ? "low_confidence" : "missing_evidence",
          severity: 85,
        });
      }
      if (cell.score !== undefined && cell.score < floor) {
        belowFloor++;
        priorities.push({
          section: row.id,
          dimension,
          code: "below_floor",
          severity: Math.max(70, 100 - cell.score),
        });
      }
      return cell;
    });
    cells.push(...group);
    return { ...row, ...aggregate(group) };
  });
  const metrics = Object.fromEntries(keys.map((k) => [k, aggregate(cells.filter((c) => c.dimension === k))]));
  const summary = aggregate(cells);
  const eligible = gaps === 0;
  const metTarget =
    eligible && summary.score !== undefined && summary.score >= target && belowFloor === 0 && serious === 0;
  priorities.sort((x, y) => y.severity - x.severity);
  return {
    cells,
    report: {
      scope: a.scope,
      profile,
      fullScope: profile === "full",
      target,
      floor,
      minConfidence: threshold,
      weights,
      ...summary,
      metrics,
      sections,
      eligible,
      metTarget,
      partial: !eligible,
      gaps,
      belowFloor,
      serious,
      critical,
      priorities,
    },
  };
}

export function fidelityScore(a: Args) {
  return evaluate(a).report;
}

// Recompute from per-section evidence. Never trust supplied totals or flags.
function evaluation(v: unknown) {
  const input = object(v);
  const result = evaluate(input);
  for (const key of ["score", "eligible", "confidence", "metTarget"] as const)
    check(input[key] === result.report[key], "Use an unchanged fidelity report.");
  return result;
}
export function iterationDecision(a: Args) {
  const count = (key: string, fallback: number, minimum = 1) => {
    const n = number(a[key] === undefined ? fallback : a[key], key, Number.MAX_SAFE_INTEGER - 1);
    check(Number.isInteger(n) && n >= minimum, `Invalid ${key}.`);
    return n;
  };
  const round = count("round", 1),
    stale = count("stale", 0, 0),
    maxRounds = count("maxRounds", 8),
    patience = count("patience", 2);
  const minGain = number(a.minGain === undefined ? 0.5 : a.minGain, "minGain");
  const current = evaluation(a.current),
    now = current.report;
  const best = a.best === undefined ? undefined : evaluation(a.best);
  function result(decision: "keep" | "revert" | "review", reason: string, evidence: Args = {}) {
    const next = decision === "keep" ? 0 : stale + 1;
    const metTarget = decision === "keep" && now.metTarget;
    const stopReason = metTarget
      ? "target"
      : round >= maxRounds
        ? "max_rounds"
        : next >= patience
          ? "stalled"
          : undefined;
    return {
      decision,
      reason,
      stale: next,
      stop: !!stopReason,
      stopReason,
      metTarget,
      needsEvidence: now.partial,
      ...evidence,
    };
  }
  if (!best) return now.eligible ? result("keep", "baseline") : result("review", "insufficient_evidence");
  const previous = best.report;
  if (
    now.scope !== previous.scope ||
    now.profile !== previous.profile ||
    now.target !== previous.target ||
    now.floor !== previous.floor ||
    JSON.stringify(now.weights) !== JSON.stringify(previous.weights) ||
    now.sections.length !== previous.sections.length
  )
    return result("review", "different_scope");
  const byId = new Map(previous.sections.map((s) => [s.id, s]));
  if (now.sections.some((s) => s.weight !== byId.get(s.id)?.weight))
    return result("review", "different_sections");
  let gain = 0,
    weight = 0,
    total = 0,
    lost = false,
    regression = false;
  for (const c of current.cells) {
    total += c.weight;
    const prior = byId.get(c.section)!.metrics[c.dimension];
    if (!prior || prior.confidence < threshold) continue;
    if (c.confidence < threshold) {
      lost = true;
      continue;
    }
    const diff = c.score! - prior.score;
    if (diff <= -5 || (c.score! < now.floor && diff < 0)) regression = true;
    gain += diff * c.weight;
    weight += c.weight;
  }
  // A newly missing part in the bridge must not cancel an equally severe
  // problem fixed in the verse. Compare serious issues in their own section.
  for (const row of now.sections) {
    const peaks = new Map<string, number>();
    for (const issue of byId.get(row.id)!.issues)
      peaks.set(issue.dimension, Math.max(issue.severity, peaks.get(issue.dimension) ?? 0));
    if (row.issues.some((i) => i.severity >= 70 && i.severity > (peaks.get(i.dimension) ?? 0)))
      regression = true;
  }
  const evidence = { commonCoverage: weight / total, ...(weight ? { gain: gain / weight } : {}) };
  if (lost) return result("review", "lost_evidence", evidence);
  if (regression || now.serious > previous.serious || now.critical > previous.critical)
    return result("revert", "local_regression", evidence);
  if (weight < total / 2) return result("review", "insufficient_common_evidence", evidence);
  gain /= weight;
  if (gain < 0 || (previous.metTarget && !now.metTarget)) return result("revert", "regression", evidence);
  if (now.metTarget) return result("keep", "target", evidence);
  if (
    (gain > 0 && gain >= minGain) ||
    now.gaps < previous.gaps ||
    now.serious < previous.serious ||
    now.belowFloor < previous.belowFloor
  )
    return result("keep", now.partial ? "partial_progress" : "improved", evidence);
  return result("review", "insufficient_gain", evidence);
}
