import type { Args } from "./catalog.ts";
import { type Context, type EventData, type LiveNote, positionTicks } from "./notes.ts";
import { insist, stable } from "./local.ts";

type Visible = LiveNote & { row: number };
type Move = { row: number; field: string; expected: number; value: number };
export const timingFields = [
  "positionBars",
  "positionBeats",
  "positionDivisions",
  "positionTicks",
  "lengthBars",
  "lengthBeats",
  "lengthDivisions",
  "lengthTicks",
];
const ticks = (n: number) => Math.round(960 * n);
export function grid(n: number, ctx: Context, duration: boolean) {
  const [top, bottom] = ctx.meter.split("/").map(Number),
    beat = 3840 / bottom,
    bar = top * beat,
    division = 3840 / ctx.division;
  const t = ticks(n),
    off = duration ? 0 : 1;
  insist(beat % division === 0, "Timing edits need a subdivision that divides each beat.");
  const parts = [
    Math.floor(t / bar) + (duration ? 0 : ctx.originBar),
    Math.floor((t % bar) / beat) + off,
    Math.floor((t % beat) / division) + off,
    (t % division) + off,
  ];
  insist(positionTicks(parts, ctx, duration) === t, "Use an exact Logic time grid.");
  return parts;
}
const cells = (n: LiveNote, ctx: Context) => [...grid(n.start, ctx, false), ...grid(n.duration, ctx, true)];
const order = (a: LiveNote, b: LiveNote) => a.start - b.start;

// Align by unique chronological position in a single line. Never match a
// moved note by nearest neighbour or assume displayed rows are in SMF order.
export function timingNotes(
  base: LiveNote[],
  target: LiveNote[],
  current: Visible[],
  events: EventData[],
  ctx: Context,
  endBar: number,
  keep: boolean,
) {
  const [source, goal, live] = [
    [...base].sort(order),
    [...target].sort(order),
    [...current].sort(order),
  ] as const;
  const [top, bottom] = ctx.meter.split("/").map(Number),
    end = ((endBar - ctx.originBar) * top * 3840) / bottom;
  insist(
    Number.isSafeInteger(end) &&
      end > 0 &&
      source.length > 0 &&
      source.length === goal.length &&
      source.length === live.length &&
      live.length === events.length,
    "Need an unchanged number of notes and a known whole-bar region end.",
  );
  const fits = (n: LiveNote, prev?: LiveNote, next?: LiveNote) =>
    ticks(n.start) >= 0 &&
    ticks(n.duration) > 0 &&
    ticks(n.start) + ticks(n.duration) <= end &&
    (!prev || ticks(prev.start) + ticks(prev.duration) <= ticks(n.start)) &&
    (!next || ticks(n.start) + ticks(n.duration) <= ticks(next.start));
  for (const list of [source, goal, live]) {
    insist(
      list.every((n, i) => fits(n, list[i - 1], list[i + 1])),
      "Timing sync requires non-overlapping, monophonic notes inside the region.",
    );
  }
  const final = current.map((n) => ({ ...n })),
    moves: Move[] = [],
    conflicts: Args[] = [];
  const ordered = [...final].sort(order);
  for (let i = 0; i < source.length; i++) {
    const a = source[i],
      b = goal[i],
      c = live[i],
      f = ordered[i],
      e = events[c.row - 1];
    insist(
      e?.row === c.row && stable(cells(c, ctx)) === stable([...e.Position, ...e.Length]),
      "Noncanonical note position or length.",
    );
    insist(
      a.channel === b.channel &&
        a.channel === c.channel &&
        a.pitch === b.pitch &&
        a.pitch === c.pitch &&
        a.velocity === b.velocity,
      "Change timing separately. Preserve voice order, pitch and channel.",
    );
    const changed = (["start", "duration"] as const).filter(
      (k) => ticks(a[k]) !== ticks(b[k]) && ticks(b[k]) !== ticks(c[k]),
    );
    if (!changed.length) continue;
    if (changed.some((k) => ticks(a[k]) !== ticks(c[k]))) {
      conflicts.push({ row: c.row, old: a, current: c, target: b });
      continue;
    }
    const wanted = { ...c };
    for (const k of changed) wanted[k] = b[k];
    const start = cells(c, ctx),
      stop = cells(wanted, ctx);
    const changedCells = timingFields.flatMap((_, j) => (start[j] === stop[j] ? [] : [j]));
    insist(
      changedCells.length <= 4 &&
        changedCells.every((j) => Math.abs(stop[j] - start[j]) <= 240 && Math.max(stop[j], start[j]) <= 9999),
      "Move up to four time fields per note and 240 steps per field.",
    );
    // Search for a component order whose every slider step is positive and
    // remains strictly between neighbours. No temporary zero-length notes.
    function path(values: number[], pending: number[]): number[] | undefined {
      if (!pending.length) return [];
      for (const j of pending) {
        const edit = values.slice();
        edit[j] = stop[j];
        let note;
        try {
          note = {
            ...c,
            start: positionTicks(edit.slice(0, 4), ctx) / 960,
            duration: positionTicks(edit.slice(4), ctx, true) / 960,
          };
        } catch {
          continue;
        }
        if (!fits(note, ordered[i - 1], ordered[i + 1])) continue;
        const tail = path(
          edit,
          pending.filter((n) => n !== j),
        );
        if (tail) return [j, ...tail];
      }
    }
    const steps = path(start, changedCells);
    insist(steps, "Cannot safely change these fields without passing another event. Split this revision.");
    for (const j of steps)
      moves.push({ row: c.row, field: timingFields[j], expected: start[j], value: stop[j] });
    f.start = wanted.start;
    f.duration = wanted.duration;
  }
  insist(
    moves.length <= 12 && moves.reduce((sum, m) => sum + Math.abs(m.value - m.expected), 0) <= 320,
    "Limit a timing batch to 12 fields and 320 slider steps.",
  );
  return { moves, conflicts, allowed: !conflicts.length || keep, final };
}
