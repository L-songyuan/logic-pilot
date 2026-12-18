import { list } from "./compact.ts";
import type { Args } from "./catalog.ts";
import type { Outcome } from "./bridge.ts";

// A session step can contain up to 32 individual writes. Only propose a
// reversal if the fresh value still agrees with the post-write observation.
export function batchRecovery(moves: Args[], out: Outcome, snapshot?: Outcome) {
  const results = list(out.results),
    tracks = list(snapshot?.tracks);
  const attempted = Number.isSafeInteger(out.attempted)
    ? Math.max(results.length, Number(out.attempted))
    : results.length;
  const verified: Args[] = [],
    review: Args[] = [],
    unsent: Args[] = [],
    changes: Args[] = [];
  for (const [i, m] of moves.entries()) {
    const base = {
      index: i + 1,
      track: m.track,
      name: m.name,
      field: m.field,
      before: m.before,
      requested: m.target,
    };
    if (i >= attempted) {
      unsent.push(base);
      continue;
    }
    const r = results[i],
      found = tracks.filter((t) => t.track === m.track && t.name === m.name);
    const row = found.length === 1 ? found[0] : undefined;
    const actual = row?.[m.field === "volume" ? "volumeDb" : String(m.field)];
    const observed = r?.observedValue ?? (m.field === "pan" ? r?.actualPan : r?.actual);
    const certain =
      !!row &&
      !!r &&
      r.track === m.track &&
      actual !== undefined &&
      observed === actual &&
      typeof m.before === typeof actual &&
      (typeof actual === "boolean" || typeof actual === "number");
    const matched =
      certain &&
      r.status === "verified" &&
      (m.field === "volume" ? Math.abs(Number(actual) - Number(m.target)) <= 0.051 : actual === m.target);
    const detail = { ...base, observed, current: actual, changed: certain ? actual !== m.before : undefined };
    if (matched) verified.push(detail);
    else review.push(detail);
    if (certain && actual !== m.before)
      changes.unshift({
        track: m.track,
        expectedName: m.name,
        field: m.field,
        expected: actual,
        target: m.before,
      });
  }
  return { verified, review, unsent, attempted, changes };
}
