import { type Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { insist, sha, stable } from "./local.ts";
import { positionTicks, convertEvents, type EventData, type Context } from "./notes.ts";
import { grid, timingFields } from "./note-timing.ts";

type Row = EventData & { event: string };
type Patch = {
  row: number;
  event: string;
  pitch?: number;
  velocity?: number;
  channel?: number;
  tick?: number;
  duration?: number;
};
type Entry = { row: number; pitch: number; velocity: number; channel: number; tick: number; duration: number };
function notes(rows: Row[], ctx: Context): Entry[] {
  insist(
    Array.isArray(rows) &&
      rows.length <= 192 &&
      rows.every((x, i) => x.row === i + 1 && x.event && /^(音符|Note)$/i.test(x.Status)),
    "Expose the exact, note-only Event List in row order.",
  );
  return convertEvents(rows, ctx).notes.map((n, i) => ({
    row: i + 1,
    channel: n.channel,
    velocity: n.velocity,
    pitch: n.pitch,
    tick: Math.round(n.start * 960),
    duration: Math.round(n.duration * 960),
  }));
}

export function planNotes(rows: Row[], patches: Patch[], ctx: Context, endBar?: number) {
  const final = notes(rows, ctx),
    original = structuredClone(final);
  const end = endBar === undefined ? Infinity : positionTicks([endBar, 1, 1, 1], ctx);
  const moves: Array<{ field: string; row: number; expected: number; value: number }> = [];
  const used = new Set<number>();
  // Identity is the original event hash plus its row, never a nearest note.
  // A move cannot cross a neighbour, change chord order or collide, even in
  // an intermediate Logic position/length slider component.
  function fits(n: Entry) {
    if (n.duration < 1 || n.tick < 0 || n.tick + n.duration > end) return false;
    for (const t of final) {
      if (n.row === t.row) continue;
      if (
        n.pitch === t.pitch &&
        n.channel === t.channel &&
        n.tick < t.tick + t.duration &&
        t.tick < n.tick + n.duration
      )
        return false;
      const old = original[n.row - 1],
        other = original[t.row - 1];
      if (Math.sign(old.tick - other.tick) !== Math.sign(n.tick - t.tick)) return false;
      if (old.tick === other.tick && Math.sign(old.pitch - other.pitch) !== Math.sign(n.pitch - t.pitch))
        return false;
    }
    return true;
  }
  for (const p of patches) {
    const i = p.row - 1,
      r = rows[i],
      n = final[i];
    insist(
      n && r.event === p.event && !used.has(p.row),
      "Stale or repeated note. Read the current row and event.",
    );
    used.add(p.row);
    for (const field of ["velocity", "pitch", "channel"] as const) {
      const value = p[field];
      if (value === undefined || value === n[field]) continue;
      moves.push({ row: p.row, field, value, expected: n[field] });
      n[field] = value;
      insist(fits(n), "This field could reorder a chord or overlap another note.");
    }
    if (p.tick === undefined && p.duration === undefined) continue;
    insist(endBar !== undefined && Array.isArray(r.Length), "Timing requires an identified region end.");
    const before = [...r.Position, ...r.Length],
      target = [
        ...grid((p.tick ?? n.tick) / 960, ctx, false),
        ...grid((p.duration ?? n.duration) / 960, ctx, true),
      ];
    const changed = before.map((v, j) => (v === target[j] ? -1 : j)).filter((j) => j >= 0);
    insist(
      changed.length <= 4 && changed.every((j) => Math.abs(before[j] - target[j]) <= 240),
      "Use at most four timing components and 240 increments per component.",
    );
    const path = (v: number[], pending: number[]): number[] | undefined => {
      if (!pending.length) return [];
      for (const j of pending) {
        const next = [...v];
        next[j] = target[j];
        try {
          if (
            !fits({
              ...n,
              tick: positionTicks(next.slice(0, 4), ctx),
              duration: positionTicks(next.slice(4), ctx, true),
            })
          )
            continue;
        } catch {
          continue;
        }
        const tail = path(
          next,
          pending.filter((k) => k !== j),
        );
        if (tail) return [j, ...tail];
      }
    };
    const order = path(before, changed);
    insist(order, "No safe sequence of position and length changes. Use a package version.");
    for (const j of order)
      moves.push({ row: p.row, field: timingFields[j], expected: before[j], value: target[j] });
    n.tick = p.tick ?? n.tick;
    n.duration = p.duration ?? n.duration;
  }
  insist(
    moves.length > 0 &&
      moves.length <= 48 &&
      moves.length * rows.length <= 2304 &&
      moves
        .filter((x) => timingFields.includes(x.field))
        .reduce((n, v) => n + Math.abs(v.value - v.expected), 0) <= 320,
    "Empty or large patch. Limit to 48 fields, 2304 row comparisons and 320 timing increments.",
  );
  return { moves, final, original };
}
export async function patchNotes(a: Args, signal?: AbortSignal, run: typeof native = native): Promise<Outcome> {
  let sent = false;
  try {
    const { project, window, region, regionName, track, originBar, meter, division, bpm } = a;
    const patches = a.patches as Patch[];
    const allowTiming = patches.some((p) => p.tick !== undefined || p.duration !== undefined);
    const ctx = { originBar, meter, division, bpm } as Context;
    const id = { project, window, region, regionName, track, ...ctx, allowTiming };
    const pre = await run("notes", { ...id, action: "previewSync" }, signal, true);
    if (pre.status !== "observed") return pre;
    const { moves, final, original } = planNotes(
      pre.events as Row[],
      patches,
      ctx,
      pre.endBar as number | undefined,
    );
    const plan = "patch_" + sha(stable([id, patches, pre.state, pre.endBar, moves])).slice(0, 40);
    if (a.action === "previewPatch") return { status: "observed", plan, moves, region, rows: final.length };
    insist(
      a.action === "applyPatch" && a.confirm && a.plan === plan,
      "Confirm the exact unchanged event patch.",
    );
    sent = true;
    const out = await run(
      "notes",
      { ...id, action: "applySync", changes: moves, state: pre.state, endBar: pre.endBar, confirm: true },
      signal,
      true,
    );
    if (out.status !== "verified") return out;
    const seen = out.events as Row[];
    insist(
      stable(notes(seen, ctx)) === stable(final),
      "Unexpected event after editing. Reinspect the visible list.",
    );
    const restorePatches = patches
      .toReversed()
      .map((p) => {
        const old = original[p.row - 1],
          row = seen[p.row - 1];
        const inverse: Patch = { row: p.row, event: row.event };
        for (const k of ["pitch", "velocity", "channel", "tick", "duration"] as const)
          if (old[k] !== final[p.row - 1][k]) inverse[k] = old[k];
        return inverse;
      })
      .filter((x) => Object.keys(x).length > 2);
    return {
      status: "verified",
      completed: out.completed,
      region,
      restorePatches,
      interaction: out.interaction,
      inLogic: true,
      savedByLogic: false,
      audioVerified: false,
      evidence: "All exposed notes read back, including unedited fields. Repreview restorePatches to revert.",
    };
  } catch (e) {
    return sent
      ? { status: "partial", code: "note_patch", message: String(e), retryWithoutInspection: false }
      : problem("note_patch", String(e));
  }
}
