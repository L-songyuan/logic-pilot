import type { Args } from "./catalog.ts";
import type { Score } from "./score-format.ts";

// Independent, producer-supplied anchors. Counts computed from a candidate
// MIDI file cannot catch omissions in the original transcription.
export function checkAnchors(m: Score, rows: Args[]) {
  type Event = { tick: number; channel: number; id: number };
  const events = new Map<string, Event[]>();
  const uncertain = new Set<string>();
  let next = 0;
  for (const c of m.clips) {
    if (!c.seq) continue;
    if (c.trim || c.protected || c.placement[13] & 2) {
      uncertain.add(c.track.id);
      continue;
    }
    for (const w of c.words ?? []) {
      const e = w.event;
      if (e.type !== "note") continue;
      const key = c.track.id + "/" + e.pitch;
      const target = events.get(key) ?? [];
      target.push({ tick: c.start + e.tick, channel: e.channel!, id: next++ });
      events.set(key, target);
    }
  }
  const used = new Set<number>(),
    unmatched: Args[] = [];
  const sorted = rows
    .map((r, index) => ({ index, r }))
    .sort(
      (a, b) =>
        Number(!a.r.channel) - Number(!b.r.channel) ||
        Number(a.r.tick) + Number(a.r.tolerance ?? 0) - Number(b.r.tick) - Number(b.r.tolerance ?? 0),
    );
  for (const { index, r } of sorted) {
    const choices = events.get(r.track + "/" + String(r.pitch)) ?? [];
    let first: Event | undefined;
    for (const e of choices) {
      if (
        used.has(e.id) ||
        (r.channel !== undefined && e.channel !== r.channel) ||
        Math.abs(e.tick - Number(r.tick)) > Number(r.tolerance ?? 0)
      )
        continue;
      if (!first || e.tick < first.tick) first = e;
    }
    if (first) used.add(first.id);
    else
      unmatched.push({
        index,
        track: r.track,
        tick: r.tick,
        pitch: r.pitch,
        reason: uncertain.has(String(r.track)) ? "check_playback" : "missing_anchor",
      });
  }
  return {
    declared: rows.length,
    matched: used.size,
    unmatched: unmatched.length,
    differences: unmatched.slice(0, 64),
    scope:
      "User or model supplied reference anchors. One stored onset per anchor. Trimmed/looped material needs direct listening.",
  };
}
