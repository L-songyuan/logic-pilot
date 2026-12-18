import type { Args } from "./catalog.ts";
import type { Outcome } from "./bridge.ts";
import { insist, stable, sha } from "./local.ts";
import {
  bindings,
  byLink,
  clipEdit,
  equivalent,
  observe,
  type Link,
  type Live,
  type Move,
  type Driver,
  type Values,
} from "./workspace-model.ts";

export type Inverse = {
  id: string;
  before: Values;
  target: Values;
  field: Move["field"];
  fromBar?: number;
  toBar?: number;
  operation?: string;
  expectedLayout?: string;
  resultLayout?: string;
};
type Rollback = {
  track: string;
  region: string;
  operation: string;
  fromBar: number;
  toBar: number;
  expectedLayout: string;
  resultLayout: string;
};
export type ProgressUpdate = (note: string) => Promise<void>;
const pick = (links: Link[], id: string) => {
  const link = links.find((row) => row.id === id);
  insist(link, "Unbound workspace id.");
  return link;
};
export function selected(s: Live, l: Link) {
  const ref = byLink(s, l);
  return (
    ref.track.selected === true &&
    ref.region?.selected === true &&
    s.tracks.filter((t) => t.selected).length === 1 &&
    s.regions.filter((r) => r.selected).length === 1
  );
}
function selection(s: Live) {
  const tracks = s.tracks.filter((t) => t.selected),
    regions = s.regions.filter((r) => r.selected);
  insist(
    tracks.length === 1 && regions.length === 1 && regions[0].track === tracks[0].track,
    "Automatic selection needs an unambiguous single track and region to return to.",
  );
  return bindings(s, [{ id: "initial", track: tracks[0].track, region: regions[0].region }])[0];
}
// Ignore only the focus/selection shift we initiated, the intended controls
// and volatile solo-induced LEDs. Unexpected edits invalidate the next step.
function material(s: Live, allowed: Move[], links: Link[]) {
  const ignore = new Map<string, Set<string>>(),
    clips = new Set<string>();
  for (const change of allowed) {
    const v = byLink(s, pick(links, change.id));
    const ref = String(v.track.track);
    const skip = ignore.get(ref) ?? new Set<string>();
    if (change.field === "volumeDb") {
      skip.add("volumeDb");
      skip.add("volume");
    } else if (change.field === "pan") {
      skip.add("pan");
      skip.add("panDisplay");
    } else clips.add(String(v.region?.region));
    ignore.set(ref, skip);
  }
  const solo = s.tracks.some((t) => t.solo === true);
  const tracks = s.tracks.map((t) =>
    Object.fromEntries(
      Object.entries(t).filter(
        ([key]) =>
          key !== "selected" &&
          !(key === "mute" && solo && t.solo !== true) &&
          !ignore.get(String(t.track))?.has(key),
      ),
    ),
  );
  const regions = s.regions
    .filter((r) => !clips.has(String(r.region)))
    .map(({ selected, index, region, ...row }) => row);
  return sha(
    stable({
      project: s.project,
      path: s.path,
      identity: s.identity,
      clock: s.clock,
      tracks,
      regions,
      tempo: s.tempo,
      meter: s.meter,
    }),
  );
}
export function covers(values: Values, move: Move) {
  if (clipEdit(move.field)) return values.from === move.target.from && values.to === move.target.to;
  return equivalent(
    move.field,
    values[move.field as "volumeDb" | "pan"],
    move.target[move.field as "volumeDb" | "pan"],
  );
}
function mixSpec(live: Live, links: Link[], changes: Move[]) {
  return changes.map((t) => {
    const l = pick(links, t.id),
      ref = byLink(live, l),
      field = t.field as "volumeDb" | "pan";
    return {
      track: ref.track.track,
      expectedName: l.name,
      expected: t.before[field],
      target: t.target[field],
      field: field === "pan" ? "pan" : "volume",
    };
  });
}
function clipSpec(live: Live, l: Link, t: Move): Args {
  const r = byLink(live, l);
  return {
    project: live.project,
    track: r.track.track,
    expectedName: l.name,
    region: r.region?.region,
    operation: t.field === "move" ? "moveToBar" : t.field,
    bar: t.value,
  };
}

export function selectionPlan(live: Live, links: Link[], moves: Move[], auto: boolean) {
  const clips = moves.filter((t) => clipEdit(t.field));
  const need = clips.filter((m) => !selected(live, pick(links, m.id)));
  if (!need.length) return { required: [] as string[], auto: false, original: undefined };
  const ids = need.map((t) => t.id);
  if (!auto) return { required: ids, auto: false, original: undefined };
  return { required: ids, auto: true, original: selection(live) };
}
export function inverseMoves(rows: Inverse[], live: Live, links: Link[]): Move[] {
  return [...rows].reverse().map((r) => {
    const { values } = byLink(live, pick(links, r.id));
    const shape = clipEdit(r.field);
    const field = r.field as "volumeDb" | "pan";
    const value = shape ? (r.field === "trimEnd" ? r.before.to : r.before.from) : r.before[field];
    insist(typeof value === "number" && Number.isFinite(value), "No stored original value.");
    const original: Move = { id: r.id, field: r.field, value, before: r.before, target: r.target };
    insist(covers(values, original), "A target changed after the last step. Do not overwrite this hand edit.");
    return { ...original, before: values, target: r.before };
  });
}

export class WorkspaceSteps {
  readonly completed: Inverse[] = [];
  readonly evidence: Args[] = [];
  current: Live;
  private readonly run: Driver;
  private readonly links: Link[];
  private readonly signal?: AbortSignal;
  constructor(run: Driver, links: Link[], initial: Live, signal?: AbortSignal) {
    this.current = initial;
    this.run = run;
    this.links = links;
    this.signal = signal;
  }
  async precheck() {
    this.signal?.throwIfAborted();
    const next = await observe(this.current.project, this.run, this.signal);
    insist(
      !next.blocked.length && next.stamp === this.current.stamp,
      "Transport, project, visible content, selection or user input changed before dispatch.",
    );
    this.current = next;
  }
  private async result(op: string, args: Args, changes: Move[], selecting = false) {
    await this.precheck();
    const before = this.current;
    const out = await this.run(op, args, this.signal, true);
    this.evidence.push({
      operation: op,
      action: args.action,
      status: out.status,
      code: out.code,
      interaction: out.interaction,
    });
    insist(out.status === "verified", String(out.message ?? out.evidence ?? "Action result was not verified."));
    const next = await observe(before.project, this.run, this.signal);
    insist(
      next.blocked.length === 0 &&
        material(before, changes, this.links) === material(next, changes, this.links),
      "Other track content changed during dispatch. Review before proceeding.",
    );
    if (!selecting && changes.every((t) => !clipEdit(t.field))) {
      insist(
        stable(before.tracks.map((t) => t.selected)) === stable(next.tracks.map((t) => t.selected)) &&
          stable(before.regions.map((t) => t.selected)) === stable(next.regions.map((t) => t.selected)),
        "Selection changed during a fader operation.",
      );
    }
    for (const step of changes) {
      const l = pick(this.links, step.id);
      insist(covers(byLink(next, l).values, step), "Post-edit readback differs for " + step.id);
      if (clipEdit(step.field)) insist(selected(next, l), "The edited region is no longer selected.");
    }
    this.current = next;
    return out;
  }
  private async select(l: Link) {
    let live = this.current;
    if (selected(live, l)) return;
    let r = byLink(live, l);
    if (!r.track.selected || live.tracks.filter((t) => t.selected).length !== 1) {
      await this.result(
        "tracks",
        { action: "select", project: live.project, track: r.track.track, expectedName: l.name },
        [],
        true,
      );
      live = this.current;
      r = byLink(live, l);
      insist(r.track.selected === true, "Cannot select the intended track.");
    }
    if (!selected(live, l))
      await this.result(
        "regions",
        { action: "select", project: live.project, track: r.track.track, region: r.region?.region },
        [],
        true,
      );
    insist(selected(this.current, l), "Unique region selection failed.");
  }

  async perform(moves: Move[], auto: boolean, inverses?: Inverse[], update?: ProgressUpdate) {
    const selection = selectionPlan(this.current, this.links, moves, auto);
    insist(
      selection.auto || !selection.required.length,
      "Select the target or include an explicit selection plan.",
    );
    const mixer = moves.filter((m) => !clipEdit(m.field)),
      clips = moves.filter((m) => clipEdit(m.field));
    const project = this.current.project;
    const controls = async () => {
      if (!mixer.length) return;
      const changes = mixSpec(this.current, this.links, mixer);
      const p = await this.run("batch", { action: "preview", project, changes }, this.signal, true);
      insist(p.status === "observed" && p.plan, String(p.message ?? "Cannot preflight the mixer."));
      await this.result("batch", { action: "apply", plan: p.plan, project, changes, confirm: true }, mixer);
      for (const { id, field, before, target } of mixer) this.completed.push({ id, field, before, target });
      await update?.("已核对 " + mixer.length + " 项音量与声像");
    };
    if (!inverses) await controls();
    for (const t of clips) {
      const l = pick(this.links, t.id);
      if (selection.auto) await this.select(l);
      insist(selected(this.current, l), "The intended clip must be uniquely selected.");
      const args = clipSpec(this.current, l, t);
      if (inverses) {
        const undo = inverses.find((v) => v.id === t.id && v.field === t.field);
        insist(
          undo &&
            ["moveToPlayhead", "trimStart", "trimEnd"].includes(undo.operation ?? "") &&
            undo.fromBar === t.target.from &&
            undo.toBar === t.target.to,
          "Original clip bounds unavailable.",
        );
        await this.result(
          "edit",
          {
            project,
            action: "restore",
            confirm: true,
            track: args.track,
            region: args.region,
            expectedName: l.name,
            operation: undo.operation,
            expectedLayout: undo.expectedLayout,
            resultLayout: undo.resultLayout,
            fromBar: undo.fromBar,
            toBar: undo.toBar,
          },
          [t],
        );
        this.completed.push(t);
      } else {
        const p = await this.run("edit", { ...args, action: "preview" }, this.signal, true);
        insist(p.status === "observed" && p.plan, String(p.message ?? "Native edit preflight unavailable."));
        const result = await this.result("edit", { ...args, action: "apply", plan: p.plan, confirm: true }, [
          t,
        ]);
        const u = result._restore as Rollback | undefined;
        insist(
          u &&
            u.fromBar === t.before.from &&
            u.toBar === t.before.to &&
            u.expectedLayout === result.afterLayout &&
            u.resultLayout === result.beforeLayout,
          "Native edit returned no verified original interval.",
        );
        this.completed.push({
          id: t.id,
          field: t.field,
          target: t.target,
          before: t.before,
          operation: u.operation,
          fromBar: u.fromBar,
          toBar: u.toBar,
          expectedLayout: u.expectedLayout,
          resultLayout: u.resultLayout,
        });
      }
      await update?.("已核对 " + l.name + " · " + l.label);
    }
    if (selection.original) await this.select(selection.original);
    if (inverses) await controls();
    await this.precheck();
    return this.current;
  }
}
