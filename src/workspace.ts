import { structurePlan } from "./workspace-structure.ts";
import { randomUUID } from "node:crypto";
import type { Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { append, readJournal, limit, type RecordOf } from "./journal.ts";
import { insist, nameOf, folderPath, makeDir, sha, stable } from "./local.ts";
import { load } from "./sync.ts";
import { readTemplate, profiles, type SlotProfile } from "./template.ts";
import {
  bindings,
  byLink,
  clipEdit,
  observe,
  fromRevision,
  layoutErrors,
  linkSource,
  suggestLinks,
  fromProfile,
  diff,
  goals,
  type Change,
  type Driver,
  type Live,
  type Link,
  type Move,
  type Target,
  type Values,
} from "./workspace-model.ts";
import { inverseMoves, selectionPlan, WorkspaceSteps, covers, type Inverse } from "./workspace-steps.ts";
import type { Progress } from "./progress.ts";

type Todo = { structure?: Args; operation: string; owner: number; steps: Move[]; error?: string };
type Action = { sequence: number; steps: Inverse[]; source?: Target };
type State = {
  format: "logic-pilot-workspace/1";
  id: string;
  path: string;
  identity: string;
  project: string;
  title: string;
  total: number;
  done: number;
  note: string;
  tempo: number;
  meter: string;
  links: Link[];
  base: Values[];
  profile: SlotProfile[];
  source?: Target;
  templateHash?: string;
  pending?: Todo;
  last?: Action;
};
type Head = RecordOf<State>;
const present = (s: State, live: Live) => s.links.map((l) => byLink(live, l).values);
function valid(s: State) {
  insist(
    s.format === "logic-pilot-workspace/1" &&
      typeof s.id === "string" &&
      typeof s.path === "string" &&
      Number.isInteger(s.total) &&
      s.total >= 1 &&
      s.total <= 999 &&
      Number.isInteger(s.done) &&
      s.done >= 0 &&
      s.done <= s.total &&
      Array.isArray(s.links) &&
      s.links.length > 0 &&
      s.links.length <= 48 &&
      s.links.length === s.base.length &&
      s.links.every(
        (l, i) =>
          /^[a-zA-Z][\w-]{0,31}$/.test(l.id) &&
          s.base[i]?.id === l.id &&
          typeof l.name === "string" &&
          l.name.length > 0,
      ) &&
      new Set(s.links.map((l) => l.id)).size === s.links.length,
    "Invalid workspace targets or progress.",
  );
  profiles(s.profile);
}
function summary(row: Head) {
  const s = row.data;
  return {
    id: s.id,
    head: row.key,
    sequence: row.sequence,
    at: row.at,
    event: row.event,
    title: s.title,
    done: s.done,
    total: s.total,
    note: s.note,
    needsReview: !!s.pending,
    lastChange: s.last?.sequence,
    ...((row.event === "pending" || row.event === "interrupted") && s.pending
      ? {
          operations: s.pending.steps.map((t) => ({
            id: t.id,
            field: t.field,
            before: t.before,
            target: t.target,
          })),
        }
      : {}),
  };
}
function info(row: Head) {
  const s = row.data;
  return {
    ...summary(row),
    projectPath: s.path,
    links: s.links,
    baseline: s.base,
    source: s.source,
    templateHash: s.templateHash,
    interrupted: s.pending?.operation,
    pendingStructure: s.pending?.structure,
    issue: s.pending?.error,
    scope:
      "Last durable record. Check against the current project before editing. No live MIDI, audio or window handles are replayed.",
  };
}
function pendingStatus(row: Head, current: Values[]) {
  const p = row.data.pending;
  if (!p) return;
  if (p.structure) return { structure: p.structure, requiresRelink: true, retryWithoutInspection: false };
  const items = p.steps.map((step) => {
    const v = current.find((x) => x.id === step.id);
    const state = !v
      ? "unknown"
      : covers(v, step)
        ? "target"
        : covers(v, { ...step, target: step.before })
          ? "original"
          : "other";
    return { id: step.id, field: step.field, state };
  });
  return { items, inspectBeforeContinuing: true, retryWithoutInspection: false };
}
function busy(row: Head) {
  const p = row.data.pending;
  if (!p || p.error) return false;
  if (!Number.isInteger(p.owner) || p.owner <= 0) return true;
  try {
    process.kill(p.owner, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
function updateBase(s: State, final: Live, moves: Move[]) {
  return s.links.map((l, i) => {
    const row = { ...s.base[i] },
      after = byLink(final, l).values;
    for (const m of moves) {
      if (clipEdit(m.field)) {
        if (m.id === l.id) {
          row.from = after.from;
          row.to = after.to;
        }
      } else if (s.links.find((link) => link.id === m.id)?.name === l.name) {
        if (m.field === "pan") row.pan = after.pan;
        else row.volumeDb = after.volumeDb;
      }
    }
    return row;
  });
}
function identity(s: State, live: Live) {
  insist(
    live.identity === s.identity && live.path === s.path,
    "This is not the original package. Create a new workspace for a different file.",
  );
}
function review(row: Head, live: Live) {
  return "review_" + sha(stable([row.key, live.stamp])).slice(0, 32);
}
async function sourceTarget(path: unknown, signal?: AbortSignal) {
  const dir = await folderPath(path, true);
  const { p, plan } = await load(dir, signal);
  return { p, anchor: { path: dir, plan } };
}
async function prepare(a: Args, row: Head, live: Live, run: Driver, signal?: AbortSignal) {
  const s = row.data;
  identity(s, live);
  insist(
    !s.pending,
    "The last operation needs a fresh check and accept. It will never be replayed automatically.",
  );
  insist(
    live.project === s.project,
    "New Logic session. Inspect with check and explicitly accept the same package first.",
  );
  insist(
    live.tempo === s.tempo && live.meter === s.meter,
    "Project tempo or meter changed. Review before making timeline changes.",
  );
  const restoring = a.action === "restore" || a.action === "previewRestore";
  let desired: Change[] = [],
    deferred: Args[] = [],
    source = s.source;
  let ready: Move[] = [],
    drift: Args[] = [],
    conflicts: Args[] = [],
    satisfied: Change[] = [];
  let allowed = live.blocked.length === 0,
    mode = "explicit";
  if (restoring) {
    mode = "restore";
    insist(s.last && s.last.steps.length > 0, "No last verified change to restore.");
    source = s.last.source;
    ready = inverseMoves(s.last.steps, live, s.links);
    drift = diff(s.base, present(s, live));
  } else {
    insist(
      [Array.isArray(a.changes), !!a.target, a.useProfile === true].filter(Boolean).length === 1,
      "Choose explicit changes, one child timeline folder or useProfile.",
    );
    if (a.target) {
      mode = "revision";
      insist(!!s.source, "This workspace has no linked sync source.");
      const previous = await sourceTarget(s.source.path, signal);
      insist(previous.anchor.plan === s.source.plan, "The source revision changed on disk.");
      const goal = await sourceTarget(a.target, signal);
      const deltas = fromRevision(previous.p, s.source.plan, goal.p, live, s.links, s.base);
      desired = deltas.changes;
      deferred = deltas.deferred;
      source = goal.anchor;
    } else if (a.useProfile === true) {
      mode = "profile";
      desired = fromProfile(s.profile, s.links);
    } else desired = a.changes as Change[];
    const proposal = goals(s.links, s.base, live, desired, a.keepManual === true);
    ({ ready, drift, conflicts, satisfied, allowed } = proposal);
  }
  const blockers = [...live.blocked, ...layoutErrors(live, s.links, ready)];
  if (conflicts.length && !a.keepManual) blockers.push("manual_conflict");
  if (deferred.length) blockers.push("revision_requires_separate_import_or_edit");
  const clips = ready.filter((t) => clipEdit(t.field));
  if (clips.length > 8 || ready.length - clips.length > 32) blockers.push("split_into_smaller_revisions");
  const selection = selectionPlan(live, s.links, ready, a.selectTargets === true);
  if (selection.required.length && !selection.auto) blockers.push("single_selection_required");
  const proposed = ready.map((move) => ({
    id: move.id,
    field: move.field,
    before: move.before,
    target: move.target,
  }));
  const nativeChecks: Args[] = [];
  // Validate all faders as one batch. Only a selected region is allowed to
  // enter the live edit preview. Later targets are checked just in time.
  if (!blockers.length) {
    const mix = ready.filter((t) => !clipEdit(t.field));
    if (mix.length) {
      const changes = mix.map((t) => {
        const l = s.links.find((l) => l.id === t.id)!,
          slot = byLink(live, l),
          field = t.field as "volumeDb" | "pan";
        return {
          track: slot.track.track,
          expectedName: l.name,
          field: field === "pan" ? "pan" : "volume",
          expected: t.before[field],
          target: t.target[field],
        };
      });
      const r = await run("batch", { action: "preview", project: live.project, changes }, signal, true);
      nativeChecks.push({ route: "batch", plan: r.plan, code: r.code });
      if (r.status !== "observed" || !r.plan) blockers.push("mixer_preflight");
    }
    if (!restoring) {
      for (const t of clips) {
        if (selection.required.includes(t.id)) continue;
        const link = s.links.find((l) => l.id === t.id)!,
          slot = byLink(live, link);
        const p = await run(
          "edit",
          {
            action: "preview",
            project: live.project,
            track: slot.track.track,
            region: slot.region?.region,
            expectedName: link.name,
            operation: t.field === "move" ? "moveToBar" : t.field,
            bar: t.value,
          },
          signal,
          true,
        );
        nativeChecks.push({ id: t.id, route: p.route, code: p.code, plan: p.plan });
        if (p.status !== "observed" || !p.plan) blockers.push("clip_preflight");
      }
    } else if (clips.length) {
      const first = s.last?.steps.findLast((t) => clipEdit(t.field));
      const r = await run("edit", { action: "inspect", project: live.project }, signal, true);
      if (!r.ready || !first?.expectedLayout || first.expectedLayout !== r.layout)
        blockers.push("restore_layout_changed");
      nativeChecks.push({ route: "restore", layout: r.layout });
    }
  }
  allowed = allowed && !blockers.length;
  const plan = allowed
    ? "ws_" +
      sha(
        stable({
          revision: row.key,
          stamp: live.stamp,
          mode,
          source,
          desired,
          ready,
          conflicts,
          nativeChecks,
          keepManual: a.keepManual === true,
          selectTargets: a.selectTargets === true,
        }),
      ).slice(0, 40)
    : undefined;
  const report = {
    mode,
    head: row.key,
    plan,
    proposed,
    manualChanges: drift,
    conflicts,
    satisfied,
    deferred,
    allowed,
    blockers,
    nativeChecks,
    selectAndRestore: selection.auto,
    selectionRequired: selection.required,
    scope:
      "Existing visible links only. Timeline edits change positions and boundaries, never underlying audio or MIDI. Unsupported changes block the entire revision. No save, playback, import or auto-retry.",
  };
  return { report, ready, source, restoring, selection };
}

export class Workspace {
  private readonly run: Driver;
  private readonly jobs?: Progress;
  private attached?: { id: string; job: string };
  constructor(run: Driver = native, jobs?: Progress) {
    this.run = run;
    this.jobs = jobs;
  }
  private async publish(state: State, note: string) {
    const binding = this.attached;
    if (!binding || binding.id !== state.id || !this.jobs) return false;
    const status = await this.jobs.control({ action: "status" });
    if (status.id !== binding.job || !status.attached || status.project !== state.project) return false;
    const update = await this.jobs.control({ action: "update", done: state.done, note: note.slice(0, 240) });
    return update.status === "verified";
  }
  async call(a: Args, signal?: AbortSignal): Promise<Outcome> {
    let folder = "",
      created = false,
      intent: Head | undefined,
      engine: WorkspaceSteps | undefined;
    try {
      const op = String(a.action),
        project = String(a.project ?? "");
      if (op === "suggest") {
        const live = await observe(project, this.run, signal);
        const source = await sourceTarget(a.source, signal);
        return { status: "observed", project, source: source.anchor, ...suggestLinks(source.p, live) };
      }
      folder = await folderPath(a.directory, op !== "create");
      if (op === "create") {
        insist(a.confirm === true, "Confirm creation of a new workspace.");
        const live = await observe(project, this.run, signal);
        insist(!live.blocked.length, "Create the workspace with Logic stopped and in the background.");
        const template = a.template ? await readTemplate(a.template, signal, this.run) : undefined;
        const profile = template?.manifest.profile ?? [];
        const links = bindings(live, (a.links ?? []) as Args[], profile);
        const source = a.source ? await sourceTarget(a.source, signal) : undefined;
        if (source) linkSource(source.p, live, links, true);
        else insist(!links.some((t) => t.sourceClip), "Source clip ids require a verified sync folder.");
        const data: State = {
          format: "logic-pilot-workspace/1",
          id: randomUUID(),
          project,
          path: live.path,
          identity: live.identity,
          title: nameOf(a.title ?? "Logic Pilot", 120),
          total: Number(a.total ?? 1),
          done: 0,
          note: String(a.note ?? ""),
          links,
          base: links.map((t) => byLink(live, t).values),
          meter: live.meter,
          tempo: live.tempo,
          profile,
          source: source?.anchor,
          templateHash: template?.checksum,
        };
        valid(data);
        insist(
          (await observe(project, this.run, signal)).stamp === live.stamp,
          "The project changed during binding.",
        );
        signal?.throwIfAborted();
        await makeDir(folder);
        created = true;
        const initial = await append(folder, undefined, "create", data);
        return {
          status: "verified",
          ...info(initial),
          directory: folder,
          evidence:
            "Stored exact user-declared links and the observed baseline. Media association is not inferred or verified.",
        };
      }
      const rows = await readJournal<State>(folder, signal),
        row = rows.at(-1)!;
      const s = row.data;
      valid(s);
      if (op === "status") return { status: "observed", ...info(row) };
      if (op === "history")
        return {
          status: "observed",
          id: s.id,
          head: row.key,
          total: rows.length,
          entries: rows
            .reverse()
            .slice(Number(a.offset ?? 0), Number(a.offset ?? 0) + Number(a.limit ?? 20))
            .map(summary),
        };
      if (op === "update") {
        insist(
          a.confirm === true && a.head === row.key && !s.pending,
          "Check the latest workspace revision before editing progress.",
        );
        const done = Number(a.done ?? s.done);
        insist(done >= s.done && done <= s.total, "Milestones cannot decrease or exceed total.");
        const item = await append(folder, row, "update", { ...s, done, note: String(a.note ?? s.note) });
        return {
          status: "verified",
          ...summary(item),
          jobUpdated: await this.publish(item.data, item.data.note),
        };
      }
      const live = await observe(project, this.run, signal);
      identity(s, live);
      if (op === "previewLinks" || op === "relink") {
        insist(
          !live.blocked.length && !busy(row),
          "Wait for the active project to settle before reviewing new links.",
        );
        const links = bindings(live, a.links as Args[]);
        const nextSource = a.source ? await sourceTarget(a.source, signal) : undefined;
        if (nextSource) linkSource(nextSource.p, live, links, true);
        else insist(!links.some((l) => l.sourceClip), "Declare the complete source and target links again.");
        const base = links.map((t) => byLink(live, t).values);
        const plan = "link_" + sha(stable([row.key, live.stamp, links, base, nextSource?.anchor])).slice(0, 40);
        const change = {
          before: s.links,
          after: links,
          previousSource: s.source,
          source: nextSource?.anchor,
          baseline: base,
          priorRecovery: s.pending?.steps,
          plan,
          scope:
            "Replaces all links and the source association, accepts the observed baseline and clears prior restore eligibility. No project edit.",
        };
        if (op === "previewLinks") return { status: "observed", ...change };
        insist(
          a.confirm === true && a.plan === plan,
          "Review this exact replacement link set before accepting.",
        );
        const updated = await append(folder, row, "relink", {
          ...s,
          links,
          base,
          source: nextSource?.anchor,
          project,
          tempo: live.tempo,
          meter: live.meter,
          last: undefined,
          pending: undefined,
        });
        return {
          status: "verified",
          ...info(updated),
          evidence: "New links and baseline stored. Logic was not changed.",
        };
      }
      if (op === "check") {
        const missing = s.links.filter((link) => {
          try {
            byLink(live, link);
            return false;
          } catch {
            return true;
          }
        });
        if (missing.length)
          return {
            status: "observed",
            ...info(row),
            blocked: [...live.blocked, "unresolved_targets"],
            unresolved: missing,
            requiresRelink: true,
          };
      }
      const current = present(s, live);
      const drift = diff(s.base, current);
      const reviewKey = review(row, live);
      if (op === "check")
        return {
          status: "observed",
          ...info(row),
          review: reviewKey,
          activeProject: project,
          newSession: s.project !== project,
          blocked: live.blocked,
          manualChanges: drift,
          current,
          tempoChanged: live.tempo !== s.tempo,
          meterChanged: live.meter !== s.meter,
          dirty: live.dirty,
          inProgress: busy(row),
          recovery: pendingStatus(row, current),
        };
      if (op === "accept") {
        insist(
          a.confirm === true &&
            a.review === reviewKey &&
            !live.blocked.length &&
            !busy(row) &&
            !s.pending?.structure,
          "Review current visible changes first. A writer may still be active.",
        );
        const changedSession = s.project !== project;
        if (s.source && (live.tempo !== s.tempo || live.meter !== s.meter))
          throw Error("Relink the timed session in a fresh workspace at its actual tempo and meter.");
        const item = await append(folder, row, "accept", {
          ...s,
          project,
          base: current,
          tempo: live.tempo,
          meter: live.meter,
          pending: undefined,
          last: drift.length || s.pending || changedSession ? undefined : s.last,
        });
        return {
          status: "verified",
          ...info(item),
          accepted: drift,
          evidence: "Accepted the observed project as the new baseline. No Logic operation replayed.",
        };
      }
      if (op === "attach") {
        insist(
          a.confirm === true &&
            a.head === row.key &&
            s.project === project &&
            !s.pending &&
            !live.blocked.length &&
            this.jobs,
          "Check the workspace, same project, stopped transport and edit state before restoring the job.",
        );
        const begun = await this.jobs.control({ action: "begin", title: s.title, total: s.total, project });
        if (begun.status !== "verified") return begun;
        this.attached = { id: s.id, job: String(begun.id) };
        const names: Record<string, string> = {
          create: "建立工作记录",
          update: "更新进度",
          relink: "更新轨道关联",
          apply: "同步工程",
          restore: "恢复上次编辑",
          accept: "接纳当前版本",
          interrupted: "同步中断",
        };
        this.jobs.restoreActivity(
          rows
            .filter((t) => Object.hasOwn(names, t.event))
            .slice(-10)
            .map((t) => ({
              at: t.at,
              action:
                t.event === "update"
                  ? String(t.data.done) + "/" + t.data.total + " · " + (t.data.note || names.update)
                  : names[t.event],
              result: t.event === "interrupted" ? "partial" : t.event === "update" ? "milestone" : "verified",
            })),
        );
        const active = await this.jobs.control({
          action: "update",
          note: s.note,
          done: s.done,
          restoring: true,
        });
        return {
          ...active,
          workspace: summary(row),
          manualChanges: drift,
          editorBound: false,
          evidence:
            "Progress restored on this connection only. Re-identify any Pilot Bridge before binding. No edit resumed.",
        };
      }
      insist(["preview", "apply", "previewRestore", "restore"].includes(op), "Unknown workspace action.");
      if (a.structure !== undefined) {
        insist(
          ["apply", "preview"].includes(op) &&
            a.target &&
            s.source &&
            !s.pending &&
            s.project === project &&
            s.tempo === live.tempo &&
            s.meter === live.meter &&
            !live.blocked.length &&
            !drift.length &&
            !a.keepManual &&
            !a.selectTargets &&
            !a.changes &&
            !a.useProfile,
          "Structural revisions require a settled, unchanged linked project and exact selection.",
        );
        const base = await sourceTarget(s.source.path, signal),
          target = await sourceTarget(a.target, signal);
        insist(base.anchor.plan === s.source.plan, "The linked source changed.");
        const part = await structurePlan(
          a.structure as Args,
          s.links,
          base.p,
          base.anchor.plan,
          target.p,
          target.anchor.plan,
          live,
          row.key,
          this.run,
          signal,
        );
        if (op === "preview") return { status: "observed", ...part.report };
        insist(
          a.confirm === true && a.plan === part.report.plan && row.sequence + 2 <= limit,
          "Structural preview expired or changed.",
        );
        insist(
          (await observe(project, this.run, signal)).stamp === live.stamp,
          "Live project changed during structural preflight.",
        );
        const pending: Todo = {
          owner: process.pid,
          operation: String(part.report.operation),
          steps: [],
          structure: part.report,
        };
        intent = await append(folder, row, "pending", { ...s, pending });
        signal?.throwIfAborted();
        const proof = await this.run("edit", part.request, signal, true);
        insist(
          proof.status === "verified" &&
            proof.changed === true &&
            proof.historyGuard &&
            !Number((proof.interaction as Args | undefined)?.activations ?? 0) &&
            !Number((proof.interaction as Args | undefined)?.unhiddenEvents ?? 0),
          "The single native edit could not be verified. Inspect the result and relink. Do not retry.",
        );
        const final = await observe(project, this.run, signal);
        const links = part.bind(final);
        insist(
          (await sourceTarget(a.target, signal)).anchor.plan === target.anchor.plan &&
            (await observe(project, this.run, signal)).stamp === final.stamp,
          "Target revision or native project changed during readback.",
        );
        const next = {
          ...s,
          links,
          base: links.map((l) => byLink(final, l).values),
          source: target.anchor,
          last: undefined,
        };
        const saved = await append(folder, intent, "apply", next);
        intent = undefined;
        return {
          status: "verified",
          ...info(saved),
          operation: part.report.operation,
          historyGuard: proof.historyGuard,
          interaction: proof.interaction,
          projectSaved: false,
          evidence:
            "The native layout and both pinned intervals matched. Original audio, MIDI content and on-disk persistence are not inferred.",
        };
      }
      const task = await prepare(a, row, live, this.run, signal);
      const report = task.report;
      if (op === "preview" || op === "previewRestore") return { status: "observed", ...report };
      insist(
        a.confirm === true && report.allowed && !!report.plan && report.plan === a.plan,
        "Plan blocked or changed. Preview this exact state again.",
      );
      insist(row.sequence + 2 <= limit, "Journal is nearly full. Create a new workspace.");
      signal?.throwIfAborted();
      const pending: Todo = { operation: op, owner: process.pid, steps: task.ready };
      intent = await append(folder, row, "pending", { ...s, pending });
      engine = new WorkspaceSteps(this.run, s.links, live, signal);
      const final = await engine.perform(
        task.ready,
        task.selection.auto,
        task.restoring ? s.last?.steps : undefined,
        async (note) => {
          await this.publish(s, note);
        },
      );
      const next: State = {
        ...s,
        source: task.source,
        base: updateBase(s, final, task.ready),
        last: task.restoring
          ? undefined
          : engine.completed.length
            ? { sequence: intent.sequence + 1, steps: engine.completed, source: s.source }
            : task.source?.plan !== s.source?.plan
              ? undefined
              : s.last,
      };
      if (report.mode === "revision" && next.source) {
        const latest = await sourceTarget(next.source.path, signal);
        insist(
          latest.anchor.plan === next.source.plan,
          "Timeline changed during synchronization. Inspect the result.",
        );
        await engine.precheck();
      }
      const committed = await append(folder, intent, op, next);
      intent = undefined;
      return {
        status: "verified",
        ...summary(committed),
        proof: report.plan,
        steps: engine.completed.length,
        checked: engine.evidence,
        kept: report.conflicts,
        current: present(next, final),
        source: next.source,
        selectionRestored: task.selection.auto,
        projectSaved: false,
        evidence:
          "Read back the selected existing targets. The journal was committed. No import, playback or project save.",
      };
    } catch (e) {
      const message = String(e).slice(0, 380);
      if (intent) {
        let head = intent.key;
        try {
          const record = await append(folder, intent, "interrupted", {
            ...intent.data,
            pending: { ...intent.data.pending!, error: message },
          });
          head = record.key;
        } catch {
          /* A pending record is itself a recovery point. */
        }
        return {
          status: "partial",
          head,
          code: "workspace_review",
          message,
          completed: engine?.completed.length ?? 0,
          checked: engine?.evidence,
          requiresReview: true,
          retryWithoutInspection: false,
        };
      }
      if (created)
        return {
          status: "partial",
          directory: folder,
          code: "workspace_create",
          message,
          retryWithoutInspection: false,
        };
      return problem("workspace_preflight", message);
    }
  }
}
