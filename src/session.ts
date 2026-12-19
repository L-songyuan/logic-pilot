import { sessionResult } from "./diagnostic-events.ts";
import { batchRecovery } from "./batch-recovery.ts";
import type { Args } from "./catalog.ts";
import { problem, type Outcome } from "./bridge.ts";
import { fields, Details, token, Tickets, list } from "./compact.ts";
import { append, readJournal, type RecordOf } from "./journal.ts";
import { insist, folderPath, makeDir, stable } from "./local.ts";
import {
  observe,
  changes,
  shortView,
  pageView,
  assertAvailable,
  Names,
  type Target,
  type View,
  type Driver,
} from "./session-view.ts";
import {
  preflight,
  readSteps,
  summary,
  rollbackMix,
  type Context,
  type Step,
  type Prepared,
} from "./session-steps.ts";
import { projectPlan, projectCommit } from "./session-project.ts";

type RecordData = {
  format: "pilot-session/1";
  identity: string;
  target: Target;
  revision: string;
  [k: string]: unknown;
};
type Log = { directory: string; head: RecordOf<RecordData> };
type Session = Context & { id: string; log?: Log; previous?: View; notice?: string; unresolved?: boolean };
type Plan = { session: string; revision: string; steps: Prepared[] };
const keys = (args: Args, names: string) => {
  const allowed = new Set(["action", "session", ...names.split(" ")]);
  insist(
    Object.keys(args).every((k) => allowed.has(k)),
    "Unexpected session field. No target or operation overrides.",
  );
};
const base = (s: Session): RecordData => ({
  format: "pilot-session/1",
  identity: s.view.identity,
  target: s.target,
  revision: s.view.revision,
});
const bump = (s: Session, now: View) => {
  if (now.revision !== s.view.revision) {
    s.previous = s.view;
  }
  s.view = now;
  s.notice = undefined;
};
const digest = (s: Session) => ({ session: s.id, revision: s.view.revision });
const summaryError = (e: unknown) => String(e).slice(0, 380);
export class Sessions {
  private open = new Map<string, Session>();
  private plans = new Tickets<Plan>("plan");
  readonly details = new Details();
  private invoke: Driver;
  constructor(invoke: Driver) {
    this.invoke = invoke;
  }
  reset() {
    this.open.clear();
    this.plans.reset();
    this.details.reset();
  }
  has(id: string) {
    return this.open.has(id);
  }
  private async snapshot(s: Session, signal?: AbortSignal) {
    const latest = await observe(s.target, s.names, this.invoke, signal);
    insist(latest.identity === s.view.identity, "Project identity changed. Open a new session.");
    return latest;
  }
  // Subscriptions only signal invalidation; they never advance the client's cursor.
  async poll(id: string, signal?: AbortSignal) {
    const session = this.open.get(id);
    if (!session || session.notice) return false;
    let revision: string;
    try {
      revision = (await this.snapshot(session, signal)).revision;
    } catch {
      revision = "unavailable";
    }
    if (revision === session.view.revision || session.notice || signal?.aborted) return false;
    session.notice = revision;
    return true;
  }
  private async start(a: Args, signal?: AbortSignal): Promise<Outcome> {
    insist(this.open.size < 8, "Close an unused session before opening another.");
    const resume = a.action === "resume";
    keys(a, resume ? "directory project" : "source project standard mixer events piano limit");
    insist(!a.session, "A new session is assigned automatically.");
    let log: Log | undefined,
      target: Target = {};
    if (resume) {
      const directory = await folderPath(a.directory, true);
      const entries = await readJournal<RecordData>(directory, signal);
      const head = entries.at(-1)!;
      insist(
        entries.every(
          (row) => row.data.format === "pilot-session/1" && row.data.identity === head.data.identity,
        ),
        "Invalid session history.",
      );
      const t = head.data.target;
      insist(
        !!t.source !== !!t.project && !!t.project === !!a.project,
        "Use a fresh project token only for a live history.",
      );
      target = {
        source: t.source,
        project: a.project as string | undefined,
        events: t.events === true,
        mixer: t.mixer === true,
        piano: t.piano === true,
      };
      log = { directory, head };
    } else {
      insist(
        [a.source, a.project, a.standard].filter(Boolean).length === 1,
        "Open one source, standard template or live project.",
      );
      const t = a.standard ? await this.invoke("template", { action: "standard" }, signal) : undefined;
      if (t) insist(t.status === "observed" && t.source, String(t.message ?? "No standard template."));
      target = {
        source: (t?.source ?? a.source) as string | undefined,
        project: a.project as string | undefined,
        events: a.events === true,
        mixer: a.mixer === true,
        piano: a.piano === true,
      };
    }
    const names = new Names(),
      view = await observe(target, names, this.invoke, signal);
    if (log) insist(view.identity === log.head.data.identity, "History belongs to another document.");
    const pending = log?.head.event === "pending" || log?.head.event === "partial";
    const s: Session = { id: token("s"), target, view, names, log, unresolved: pending };
    this.open.set(s.id, s);
    const history = log && {
      changed: view.revision !== log.head.data.revision,
      last: log.head.event,
      sequence: log.head.sequence,
      reviewRequired: pending,
      record: log.head.data,
      replay: false,
    };
    return {
      status: "observed",
      ...digest(s),
      resource: "logicpilot://session/" + s.id,
      ...shortView(view, Number(a.limit ?? 40)),
      ref: this.details.hold(view),
      history,
    };
  }
  private delta(s: Session, before: View, now: View): Outcome {
    const rows = changes(before, now);
    bump(s, now);
    return {
      status: "observed",
      ...digest(s),
      changed: rows.length,
      changes: rows.slice(0, 24),
      ...(rows.length > 24 ? { more: true, ref: this.details.hold({ changes: rows }) } : {}),
    };
  }
  private async commit(s: Session, a: Args, signal?: AbortSignal): Promise<Outcome> {
    keys(a, "plan confirm userAuthorized");
    insist(a.confirm === true && !s.unresolved, "Confirm an inspected plan with no unresolved writes.");
    const plan = this.plans.get(a.plan, true);
    if (a.userAuthorized !== undefined) {
      const step = plan.steps[0];
      insist(
        a.userAuthorized === true &&
          plan.steps.length === 1 &&
          step?.tool === "project" &&
          step.action === "loadVersion",
        "Chat authorization only applies to one explicit switch plan.",
      );
      step.args = { ...step.args, userAuthorized: true };
    }
    insist(
      plan.session === s.id && plan.revision === s.view.revision,
      "Session or revision changed. Do not replay.",
    );
    let now = await this.snapshot(s, signal);
    assertAvailable(now);
    if (now.revision !== plan.revision)
      return problem("session_conflict", "Manual changes detected. Read delta and preview again.", {
        revision: now.revision,
      });
    const completed: Args[] = [];
    let current: Outcome | undefined;
    let sent = false;
    if (s.log) {
      const { directory, head } = s.log;
      s.log.head = await append(directory, head, "pending", {
        ...base(s),
        plan: a.plan,
        operations: plan.steps.map((step) => ({
          tool: step.tool,
          action: step.action,
          output: step.preview.output,
          targets: step.preview.changes,
        })),
      });
    }
    try {
      for (const [i, step] of plan.steps.entries()) {
        signal?.throwIfAborted();
        if (i > 0) {
          const before = await this.snapshot(s, signal);
          assertAvailable(before);
          insist(now.revision === before.revision, "User edit between operations.");
        }
        sent = true;
        current =
          step.tool === "project"
            ? await projectCommit(step, this.invoke, () => this.snapshot(s, signal), now, signal)
            : await this.invoke(step.tool, step.args, signal);
        sessionResult(step.tool, step.action, current);
        if (current.status !== "verified")
          throw Error(String(current.message ?? current.code ?? "Incomplete readback."));
        completed.push(summary(step, current, this.details));
        if (step.tool === "project" && step.action === "loadVersion") {
          this.open.delete(s.id);
          if (s.log)
            s.log.head = await append(s.log.directory, s.log.head, "switched", { ...base(s), completed });
          return {
            status: "verified",
            closed: s.id,
            project: current.project,
            completed,
            scope:
              "Loaded and matched visible arrangement. Open a new session before editing. No audio or save inferred.",
          };
        }
        current = undefined;
        if (s.target.project) {
          const after = await this.snapshot(s, signal);
          assertAvailable(after);
          // A revision is advanced only after each module's own checks. Do not
          // absorb a different edit into the preconditions for the next module.
          if (i < plan.steps.length - 1) assertExpectedChanges(s, now, after, step);
          now = after;
        }
      }
      const delta = this.delta(s, s.view, now);
      const restore = rollbackMix(plan.steps, completed.length);
      if (s.log)
        s.log.head = await append(s.log.directory, s.log.head, "verified", { ...base(s), completed, restore });
      return {
        status: "verified",
        ...digest(s),
        completed,
        changed: delta.changed,
        changes: delta.changes,
        more: delta.more,
        ref: delta.ref,
        restore: restore.length ? restore : undefined,
        scope: s.target.source
          ? "New package only; session remains on the source."
          : "Each step read back; no automatic save or audio check.",
      };
    } catch (e) {
      const recovery = rollbackMix(plan.steps, completed.length);
      const failedStep = plan.steps[completed.length];
      let partialBatch;
      if (failedStep?.tool === "batch" && current?.status === "partial") {
        if (current.partialBatch) partialBatch = current.partialBatch as ReturnType<typeof batchRecovery>;
        else {
          let fresh: Outcome | undefined;
          try {
            const snap = await this.invoke(
              "snapshot",
              { project: s.target.project, regions: false, mixer: false, limit: 512 },
              signal,
            );
            if (
              snap.status === "observed" &&
              snap.project === s.target.project &&
              !snap.omittedTrackCount &&
              !snap.blockingWindow
            )
              fresh = snap;
          } catch {
            /* Partial results remain available even when the host goes away. */
          }
          partialBatch = batchRecovery(list(failedStep.preview.changes), current, fresh);
        }
        if (partialBatch.changes.length)
          recovery.unshift({ tool: "batch", args: { changes: partialBatch.changes } });
      }
      const failure = {
        partialBatch,
        remainingSteps: plan.steps.length - completed.length,
        remainingMoves: partialBatch?.unsent.length,
        completedMoves: partialBatch?.verified.length,
        reviewMoves: partialBatch?.review.length,
        ...digest(s),
        code: current?.code ?? "session_interrupted",
        message: summaryError(e),
        completed,
        failedStep: completed.length + 1 <= plan.steps.length ? completed.length + 1 : undefined,
        issue: current,
        ...fields(current ?? {}, "saveSent switchSent reason expectedDigest actualDigest"),
        remaining: plan.steps.length - completed.length,
        recovery,
        retryWithoutInspection: false,
      };
      if (s.log) {
        s.unresolved = true;
        try {
          s.log.head = await append(s.log.directory, s.log.head, "partial", {
            ...base(s),
            completed,
            recovery,
            code: failure.code,
            ...(partialBatch ? { partialBatch } : {}),
          });
        } catch {
          /* An unfinished durable intent already forces a review. */
        }
      }
      const refused =
        current?.status === "refused" && Array.isArray(current.dispatched) && current.dispatched.length === 0;
      return {
        status: (!sent || refused) && !completed.length ? "refused" : "partial",
        ...failure,
        reviewRequired: true,
      };
    }
  }
  async run(a: Args, signal?: AbortSignal): Promise<Outcome> {
    try {
      if (a.action === "detail") return this.details.read(a);
      if (a.action === "open" || a.action === "resume") return await this.start(a, signal);
      const s = this.open.get(String(a.session));
      insist(s, "Open this project on the current connection first.");
      if (a.action === "close") {
        keys(a, "");
        this.open.delete(s.id);
        return { status: "observed", closed: true };
      }
      if (a.action === "commit") return await this.commit(s, a, signal);
      if (a.action === "delta") {
        keys(a, "revision");
        const old = a.revision === s.previous?.revision && a.revision ? s.previous : s.view;
        insist(
          old && (!a.revision || a.revision === old.revision),
          "Unknown baseline. Re-open to inspect current state.",
        );
        return this.delta(s, old, await this.snapshot(s, signal));
      }
      insist(a.revision === s.view.revision, "Supply the latest session revision.");
      if (a.action === "page") {
        keys(a, "revision section query within limit offset");
        if (a.section === "events") insist(s.target.events, "Open with events=true for event pages.");
        if (a.section === "mixer")
          insist(
            s.target.project && s.target.mixer && s.view.data.mixerVisible,
            "Open with mixer=true and an exposed mixer.",
          );
        if (a.section === "piano")
          insist(
            s.target.project && s.target.piano && (s.view.data.piano as Args)?.visible,
            "Piano Roll unavailable.",
          );
        return { ...pageView(s.view, a), ...digest(s) };
      }
      if (a.action === "checkpoint") {
        keys(a, "directory confirm revision");
        insist(a.confirm === true, "Confirm the reviewed current revision before checkpointing.");
        const fresh = await this.snapshot(s, signal);
        insist(fresh.revision === s.view.revision, "Read changes before checkpointing.");
        const directory = await folderPath(a.directory);
        await makeDir(directory);
        const head = await append(directory, undefined, "checkpoint", base(s));
        s.log = { directory, head };
        s.unresolved = false;
        return {
          status: "verified",
          ...digest(s),
          directory,
          sequence: head.sequence,
          scope: "Session journal; no project save or copy.",
        };
      }
      keys(a, "revision steps");
      const steps = a.steps as Step[];
      insist(steps?.length, "Choose steps.");
      const fresh = await this.snapshot(s, signal);
      if (fresh.revision !== s.view.revision)
        return problem("session_conflict", "Read the latest delta before continuing.", {
          revision: fresh.revision,
        });
      if (a.action === "read")
        return { ...(await readSteps(s, steps, this.invoke, this.details, signal)), ...digest(s) };
      insist(
        a.action === "preview" && !s.unresolved,
        "Review any partial operation and checkpoint before continuing.",
      );
      assertAvailable(fresh);
      const { issue, pending } =
        steps.length === 1 && steps[0].tool === "project"
          ? { pending: [await projectPlan(s, steps[0], this.invoke, this.details, signal)], issue: undefined }
          : await preflight(s, steps, this.invoke, signal);
      if (issue) return issue;
      insist(pending, "No plan.");
      const plan = this.plans.put({ session: s.id, revision: s.view.revision, steps: pending });
      return {
        status: "observed",
        ...digest(s),
        plan,
        expiresInSeconds: 120,
        atomic: false,
        steps: pending.map((p) => summary(p, p.preview, this.details)),
      };
    } catch (e) {
      return problem("session", summaryError(e));
    }
  }
}

function assertExpectedChanges(s: Session, before: View, after: View, step: Prepared) {
  for (const row of changes(before, after)) {
    insist(row.set, "Unexpected added or removed object.");
    const keys = Object.keys(row.set as Args).filter((k) => row.id !== "project" || k !== "active");
    if (row.id === "project" && keys.every((k) => k === "edited")) continue;
    if (
      row.id === "project" &&
      step.tool === "transport" &&
      keys.every((k) => k === "edited" || k === "transport")
    ) {
      const a = before.data.transport as Args,
        b = after.data.transport as Args;
      const field = step.action;
      if (stable({ ...a, [field]: b[field] }) === stable(b) && b[field] === step.preview.after) continue;
    }
    if (
      step.tool === "tracks" &&
      row.id === "@" + s.names.id("t", step.args.track) &&
      keys.every((k) => k === step.action) &&
      (row.set as Args)[step.action] === step.preview.after
    )
      continue;
    if (
      step.tool === "mixer" &&
      row.id === "@" + s.names.id("s", step.args.strip) &&
      keys.every((k) => k === "activeSlots")
    ) {
      const sameExceptTarget = (view: View) =>
        list(view.rows[String(row.id).slice(1)].activeSlots).map((v) =>
          v.slot === step.args.slot ? { ...v, [step.action === "bypass" ? "bypass" : "level"]: undefined } : v,
        );
      if (stable(sameExceptTarget(before)) === stable(sameExceptTarget(after))) continue;
    }
    if (step.tool === "batch") {
      const targets = list(step.preview.changes);
      const ok = keys.every((k) =>
        targets.some(
          (x) => row.id === "@" + s.names.id("t", x.track) && (k === "volumeDb" ? "volume" : k) === x.field,
        ),
      );
      if (ok) continue;
    }
    throw Error("Unexpected concurrent changes. Inspect before proceeding.");
  }
}
