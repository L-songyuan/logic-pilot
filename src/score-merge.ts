import { insist, stable } from "./local.ts";
import { reviseWord, type Event, type Word } from "./score-events.ts";

// Align performance messages by musical identity. An edit that changes a key
// (pitch/time/channel) becomes a removal and an addition. Link the pair only
// when the old value was untouched, never infer identity by row index.
function key(e: Event) {
  return [e.type, e.tick, e.channel, e.pitch ?? e.controller ?? ""].join("/");
}
function map(words: Word[]) {
  const dict = new Map(words.map((w) => [key(w.event), w]));
  insist(dict.size === words.length, "Ambiguous simultaneous events at the same channel, pitch or controller.");
  return dict;
}
export function reconcile(base: Word[], current: Word[], proposed: Word[], keepManual: boolean) {
  const b = map(base),
    live = map(current),
    next = map(proposed);
  const conflicts: string[] = [],
    changes: Word[] = [],
    kept = new Set<string>();
  const same = (x?: Word, y?: Word) => stable(x?.event) === stable(y?.event);
  // Moving an event and modifying it manually cannot safely be separated
  // without a DAW event ID. Avoid leaving a duplicate in that case.
  const ambiguous = new Set<string>();
  for (const [k, old] of b) {
    if (
      (!live.has(k) && !same(next.get(k), old) && next.has(k)) ||
      (!next.has(k) && !same(live.get(k), old) && live.has(k))
    )
      ambiguous.add(old.event.type);
    if (!live.has(k) && !next.has(k)) {
      const additions = (m: Map<string, Word>) =>
        [...m]
          .filter(([id, w]) => !b.has(id) && w.event.type === old.event.type)
          .map(([id]) => id)
          .sort();
      if (stable(additions(next)) !== stable(additions(live))) ambiguous.add(old.event.type);
    }
  }
  for (const k of new Set([...b.keys(), ...live.keys(), ...next.keys()])) {
    const old = b.get(k),
      now = live.get(k),
      wanted = next.get(k),
      type = (old ?? now ?? wanted)!.event.type;
    if (same(old, wanted) || same(now, wanted)) {
      if (now) changes.push(now);
      if (!same(now, old)) kept.add(k);
    } else if (ambiguous.has(type)) {
      conflicts.push(k);
      if (now) changes.push(now);
    } else if (same(old, now)) {
      if (wanted) changes.push(now ? reviseWord(now, wanted.event) : wanted);
    } else if (old && now && wanted) {
      const e = { ...now.event };
      for (const field of ["duration", "velocity", "value"] as const) {
        const x = old.event[field],
          y = now.event[field],
          z = wanted.event[field];
        if (x === z || z === y) continue;
        if (x === y) e[field] = z;
        else conflicts.push(k + "/" + field);
      }
      changes.push(reviseWord(now, e));
      kept.add(k);
    } else {
      conflicts.push(k);
      if (now) changes.push(now);
    }
  }
  insist(
    keepManual || !conflicts.length,
    "Concurrent edits: " + conflicts.slice(0, 10).join(", ") + ". Review before preserving conflicts.",
  );
  const sorted = changes.sort((x, y) => x.event.tick - y.event.tick);
  const end = new Map<string, number>();
  for (const { event: e } of sorted)
    if (e.type === "note") {
      const k = e.channel + "/" + e.pitch;
      insist(e.tick >= (end.get(k) ?? 0), "Merge would create a same-pitch overlap.");
      end.set(k, e.tick + e.duration!);
    }
  return { words: sorted, conflicts, manualEvents: kept.size };
}
