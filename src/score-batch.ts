import type { Args } from "./catalog.ts";
import { sha, stable, insist } from "./local.ts";
import { effectName, type Score, type RecordData } from "./score-format.ts";
import { selectTrack, slotOf, fields } from "./score-plugins.ts";
import { storedProgram } from "./score-presets.ts";

// One digest-pinned package, one parse. An unreadable target is never a match.
export function batchRead(m: Score, a: Args) {
  const queries = a.checks as Args[];
  insist(
    Array.isArray(queries) && queries.length > 0 && queries.length <= 1024,
    "Specify 1–1024 event or stored parameter checks.",
  );
  const clips = new Map(m.clips.map((c) => [c.id, c]));
  const cache = new Map<RecordData, Map<string | number, number>>();
  const rows = queries.map((q, index) => {
    try {
      if (q.region !== undefined) {
        insist(
          q.track === undefined &&
            q.slot === undefined &&
            q.index === undefined &&
            q.field === undefined &&
            q.expected === undefined,
          "Separate region and parameter requests.",
        );
        const c = clips.get(String(q.region));
        insist(c?.words && c.events && !c.protected, "No readable MIDI region with this ID.");
        const digest = sha(c.events.p),
          count = c.words.length;
        return {
          index,
          region: c.id,
          count,
          digest,
          matched:
            (q.eventCount === undefined || q.eventCount === count) &&
            (q.digest === undefined || q.digest === digest),
        };
      }
      insist(
        q.eventCount === undefined &&
          q.track &&
          q.slot !== undefined &&
          (q.index !== undefined) !== (q.field !== undefined),
        "Specify track, slot and exactly one parameter index or field.",
      );
      const t = selectTrack(m, q.track);
      const hits = t.plugins.filter((p) => p.p[4] === 1 && effectName(p) && slotOf(t, p) === q.slot);
      insist(hits.length === 1, "Missing or ambiguous parameter slot.");
      const r = hits[0];
      if (!cache.has(r)) {
        const table = new Map<string | number, number>();
        if (["Alchemy", "Vital", "Pilot Rack"].includes(effectName(r)!)) {
          for (const v of storedProgram(r))
            if (typeof v.raw === "number") table.set(v.field, table.has(v.field) ? NaN : v.raw);
        } else fields(r).values.forEach((v, i) => table.set(i, v));
        cache.set(r, table);
      }
      const key = (q.index ?? q.field) as number | string;
      const value = cache.get(r)!.get(key);
      insist(
        typeof value === "number" && Number.isFinite(value),
        "Unmapped, ambiguous or non-finite parameter.",
      );
      const digest = sha(r.p);
      return {
        index,
        track: t.id,
        slot: q.slot,
        parameter: key,
        raw: value,
        digest,
        matched:
          (q.digest === undefined || q.digest === digest) &&
          (q.expected === undefined || Math.abs(value - Number(q.expected)) <= 1e-5),
      };
    } catch (e) {
      return { index, matched: false, error: String(e).slice(0, 192) };
    }
  });
  const differences = rows.filter((row) => !row.matched);
  const output = a.onlyDifferences ? differences : rows;
  const offset = Number(a.offset ?? 0),
    limit = Number(a.limit ?? 200);
  const page = output.slice(offset, offset + limit);
  return {
    count: rows.length,
    resultsSHA256: sha(stable(rows)),
    mismatches: differences.length,
    unreadable: rows.filter((x) => "error" in x).length,
    offset,
    results: page,
    more: offset + page.length < output.length,
    nextOffset: offset + page.length < output.length ? offset + page.length : undefined,
    scope:
      "Zero-based check index. An unqualified check tests readability only. Event count and digest refer to the whole stored MIDI stream. Parameter values use raw units.",
  };
}
