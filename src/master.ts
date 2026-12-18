import { prepareCurrent, automaticReload } from "./prepare.ts";
import { masterLocked } from "./master-lock.ts";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, sep } from "node:path";
import { realpath, readdir, lstat } from "node:fs/promises";
import type { Args } from "./catalog.ts";
import { validate } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { sha, stable, insist, nameOf, makeDir, saveNew } from "./local.ts";
import { Tickets, fields, compactWrite, type Details } from "./compact.ts";
import { projectPath, livePath } from "./template.ts";
import { score, packageInfo } from "./score.ts";
import { projectModel } from "./score-format.ts";
import { expectation } from "./score-check.ts";
import { production } from "./production.ts";
import type { Hearing } from "./hearing.ts";
import { SwitchConsent, type ConsentScope } from "./switch-consent.ts";
import {
  loadBook,
  locked,
  saveBook,
  cleanup,
  slot,
  spaceFor,
  statIf,
  pathOf,
  sidecars,
  verifyEntry,
  type Book,
  type Entry,
} from "./master-state.ts";

const disk = { inLogic: false, audioVerified: false, savedByLogic: false };
const keep = 2;
type Plan = {
  master: string;
  base: string;
  revision?: string;
  digest: string;
  request?: Args;
  restore?: string;
  proof: string;
  id: string;
};
type FileInfo = Awaited<ReturnType<typeof packageInfo>>;

async function sourcePath(raw: unknown) {
  const path = await realpath(await projectPath(raw));
  insist(
    !path.split(sep).includes(".logic-pilot") && (await lstat(path)).uid === process.getuid?.(),
    "Choose your named master outside a private work slot.",
  );
  insist(
    basename(path).toLowerCase() !== "base.logicx" || !(await statIf(join(dirname(path), "Template.json"))),
    "Use a song project, not a sealed starter.",
  );
  insist(path.endsWith(".logicx"), "Use a named .logicx package.");
  nameOf(basename(path, ".logicx"), 96);
  return path;
}

export async function permissionScope(
  a: Args,
  kind: "switch" | "reload",
  path: string,
  digest: string,
  signal?: AbortSignal,
): Promise<ConsentScope> {
  const s = await native("state", {}, signal);
  insist(
    s.status === "observed" &&
      s.project === a.project &&
      s.windowsAccessible === true &&
      !s.blockingWindow &&
      !s.hidden &&
      typeof s.pid === "number",
    "Identify one current, visible Logic project.",
  );
  const source = await realpath(await livePath(s));
  insist((kind === "reload") === (source === path), "The target is not the requested project.");
  const win = (s.windows as Args[]).find((w) => w.arrange === true);
  const t = s.transport as Args | undefined;
  insist(
    win?.edited === false && t?.play === false && t?.record === false,
    "Save the current project and stop transport before requesting permission.",
  );
  return { kind, project: String(s.project), pid: s.pid, source, target: path, digest };
}
function proof(out: Outcome) {
  return sha(stable([out.digest, out.candidateSHA256, out.media, out.changes, out.diff, out.range]));
}
function summary(book: Book, input: FileInfo) {
  const p = book.pending;
  return {
    master: book.master,
    digest: input.digest,
    projectDataSHA256: input.projectDataSHA256,
    editSource: p ? pathOf(book, p) : book.master,
    editDigest: p?.digest ?? input.digest,
    revision: p?.id,
    pending: !!p,
    pendingPurpose: p?.reason,
    conflict: !!p && p.parent !== input.digest,
    recoveryRequired: !!book.applying,
    retention: keep,
    cleanupPending: book.retired.length,
    recoveryPoints: book.history.map((e) => ({ id: e.id, digest: e.digest, created: e.at })),
  };
}
function proposal(master: string, a: Args, base: string, digest: string, dir: string) {
  const args = {
    ...fields(
      a,
      "edits extendEndTick tailTicks from meters tempos markers midiPath midiAssignments mixSource mixAssignments intensity style brief",
    ),
    action: "preview",
    source: base,
    expectedDigest: digest,
    directory: dir,
    name: basename(master, ".logicx"),
  };
  const kind = a.midiPath || a.mixSource || a.brief ? "logic_production" : "logic_score";
  const err = validate(kind, args);
  insist(!err, String(err));
  return args;
}
async function restoreCopy(book: Book, source: Entry, destination: string, signal?: AbortSignal) {
  const old = await verifyEntry(book, source);
  await makeDir(dirname(destination));
  const copy = await native(
    "template",
    { action: "instantiate", source: old, destination, expectedDigest: source.digest, confirm: true },
    signal,
  );
  insist(copy.status === "verified" && copy.digest === source.digest, "Failed to verify the recovery copy.");
  const input = await packageInfo(destination, true, signal);
  const receipt = {
    format: "logic-pilot-score/1",
    name: basename(book.master, ".logicx"),
    digest: input.digest,
    source: old,
    projectDataSHA256: input.projectDataSHA256,
    verification: expectation(projectModel(input.bytes), []),
  };
  await saveNew(join(dirname(destination), "Version.json"), JSON.stringify(receipt));
}
function retire(book: Book, e?: Entry) {
  if (e) book.retired.push(e);
}
function finalize(book: Book, temporary = false) {
  const swap = book.applying!,
    p = book.pending!;
  book.history.unshift({
    ...p,
    digest: swap.previous,
    core: swap.previousCore,
    parent: p.digest,
    at: new Date().toISOString(),
    reason: "pre-apply",
  });
  while (book.history.length > keep + (temporary ? 2 : 0)) retire(book, book.history.pop());
  delete book.applying;
  delete book.pending;
}
export class Masters {
  private plans = new Tickets<Plan>("main", 600000);
  private hearing: Hearing;
  private details: Details;
  private consent: SwitchConsent;
  private stopped = false;
  private probeIds: string[] | undefined;
  async testing(source: string, work: () => Promise<Outcome>) {
    insist(!this.probeIds, "Complete the current response trial first.");
    const ids: string[] = [];
    this.probeIds = ids;
    try {
      const result = await work();
      if (ids.length === 2 && result.restored === true) {
        try {
          await locked(source, async (book) => {
            insist(
              !book.applying &&
                !book.pending &&
                book.history[0]?.id === ids[1] &&
                book.history[1]?.id === ids[0] &&
                (await packageInfo(source, false)).digest === book.history[1].digest,
              "Review the preserved response checkpoints.",
            );
            for (const e of book.history.splice(0, 2)) retire(book, e);
            await saveBook(book);
            await cleanup(book);
          });
        } catch {
          result.cleanupReview = true;
        }
      }
      return result;
    } finally {
      this.probeIds = undefined;
    }
  }
  private panelOnly = false;
  requirePanel() {
    this.panelOnly = true;
  }
  beginTask() {
    this.panelOnly = false;
  }

  private blocking: () => boolean;
  constructor(
    hearing: Hearing,
    details: Details,
    consent: SwitchConsent,
    blocking: () => boolean = () => false,
  ) {
    this.blocking = blocking;
    this.hearing = hearing;
    this.details = details;
    this.consent = consent;
  }
  shutdown() {
    this.stopped = true;
    this.plans.reset();
    this.consent.shutdown();
  }
  async switchProject(a: Args, signal?: AbortSignal, guard = false) {
    try {
      const target = await sourcePath(a.path);
      const { digest } = await packageInfo(target, true, signal);
      insist(digest === a.expectedDigest, "Target package changed before switch.");
      const scope = await permissionScope(a, "switch", target, digest, signal);
      if (a.action === "authorizeSwitch") return this.consent.request(scope);
      if (this.consent.status().consent !== "approved")
        return problem(
          "switch_consent",
          "Request authorizeSwitch and wait for the user's approval. No switch sent.",
        );
      return await native(
        "project",
        { ...a, path: target },
        signal,
        guard,
        () => !this.stopped && !this.blocking() && this.consent.consume(scope),
      );
    } catch (e) {
      return problem("switch_guard", String(e));
    }
  }
  private invoke(request: Args, signal?: AbortSignal) {
    return request.midiPath || request.mixSource || request.brief
      ? production(request, this.hearing, signal)
      : score(request, signal);
  }
  private async preview(master: string, a: Args, signal?: AbortSignal): Promise<Outcome> {
    const book = await loadBook(master),
      input = await packageInfo(master, true, signal);
    const s = summary(book, input);
    insist(!s.conflict && !s.recoveryRequired, "Check manual edits or recover the unfinished exchange first.");
    insist(a.expectedDigest === s.editDigest, "Use the latest editDigest from master status.");
    if (book.pending) await verifyEntry(book, book.pending);
    const plan: Plan = {
      master,
      base: input.digest,
      revision: s.revision,
      digest: s.editDigest,
      id: "work-" + randomUUID(),
      proof: "",
    };
    if (a.action === "restorePreview") {
      insist(!book.pending, "Apply or discard pending work first.");
      const row = book.history.find((e) => e.id === a.restore);
      insist(row && row.digest !== input.digest, "Choose a different recovery point for this master.");
      await verifyEntry(book, row);
      plan.restore = row.id;
      plan.proof = row.digest;
      return {
        status: "observed",
        ...disk,
        ...s,
        restore: row.id,
        candidateSHA256: row.core,
        plan: this.plans.put(plan),
      };
    }
    // Never allocate a folder until stage. Rebuild the preview in a fresh
    // private slot and compare its entire semantic diff before committing.
    const request = proposal(master, a, s.editSource, s.editDigest, join(dirname(master), plan.id));
    const result = await this.invoke(request, signal);
    if (result.status !== "observed") return result;
    if ((result.range as Args | undefined)?.overflow) {
      const { plan: ignored, output, ...details } = result;
      return {
        ...details,
        status: "refused",
        code: "project_end",
        message: "Preview again with extendEndTick covering range.requiredEnd. No stage allocated.",
      };
    }
    plan.request = request;
    plan.proof = proof(result);
    const { output, plan: ignored, ...data } = result;
    const ticket = this.plans.put(plan);
    return {
      ...(a.reply === "full" ? data : compactWrite(data, this.details)),
      ...s,
      plan: ticket,
      expiresInSeconds: 600,
      ...disk,
    };
  }
  private async stage(plan: Plan, book: Book, input: FileInfo, signal?: AbortSignal): Promise<Outcome> {
    const master = book.master,
      s = summary(book, input);
    insist(
      plan.master === master &&
        s.digest === plan.base &&
        s.revision === plan.revision &&
        s.editDigest === plan.digest &&
        !s.conflict,
      "Stale preview or modified master. No stage created.",
    );
    if (book.pending) await verifyEntry(book, book.pending);
    const directory = slot(spaceFor(master), plan.id),
      output = join(directory, basename(master));
    let changes: unknown;
    if (plan.restore) {
      const row = book.history.find((e) => e.id === plan.restore && e.digest === plan.proof);
      insist(row, "Recovery point changed.");
      await restoreCopy(book, row, output, signal);
    } else {
      const request = { ...plan.request!, directory };
      const preview = await this.invoke(request, signal);
      insist(
        preview.status === "observed" && proof(preview) === plan.proof,
        "Preview changed. Review current files and edits again.",
      );
      const result = await this.invoke(
        {
          ...request,
          action: plan.request?.brief || plan.request?.midiPath || plan.request?.mixSource ? "build" : "commit",
          plan: preview.plan,
          confirm: true,
        },
        signal,
      );
      if (result.status !== "verified") return result;
      insist(
        typeof result.output === "string" &&
          result.output.normalize("NFC") === output.normalize("NFC") &&
          result.candidateSHA256 === preview.candidateSHA256,
        "Unexpected staged output.",
      );
      changes = result.changes;
    }
    const next = await packageInfo(output, true, signal);
    insist(
      next.digest !== input.digest && (await packageInfo(master, true, signal)).digest === input.digest,
      "Master changed while staging. Inspect before continuing.",
    );
    const receipt = await score({ action: "verifyVersion", source: output }, signal);
    insist(receipt.status === "observed" && receipt.changed === 0, "Staged version verification failed.");
    retire(book, book.pending);
    book.pending = {
      id: plan.id,
      digest: next.digest,
      core: next.projectDataSHA256,
      parent: input.digest,
      at: new Date().toISOString(),
      side: await sidecars(master, plan.id),
      reason: plan.restore ? "restore" : "edits",
    };
    await saveBook(book);
    await cleanup(book);
    return {
      status: "verified",
      ...summary(book, input),
      ...disk,
      staged: true,
      packageWritten: true,
      masterUpdated: false,
      operations: Array.isArray(changes) ? changes.length : 1,
      candidateSHA256: next.projectDataSHA256,
      unsupportedCount: receipt.unsupportedCount,
    };
  }
  async call(a: Args, signal?: AbortSignal, attachedProject = ""): Promise<Outcome> {
    const action = a.action;
    if (action === "revoke") return this.consent.revoke();
    if (action === "authorization") return this.consent.status();
    let changed = false;
    try {
      const ticket = action === "stage" ? this.plans.get(a.plan, true) : undefined;
      const master = await sourcePath(ticket?.master ?? a.source);
      if (attachedProject && action !== "status") {
        const state = await native("state", {}, signal);
        insist(
          !a.closedOnly &&
            state.status === "observed" &&
            state.project === attachedProject &&
            (await realpath(await livePath(state))) === master,
          "Use the exact project attached to this task. Keep drafts separate from live state.",
        );
      }
      insist(
        !ticket || !a.source || (await sourcePath(a.source)) === master,
        "Plan belongs to another master.",
      );
      if (action === "preview" || action === "restorePreview") return await this.preview(master, a, signal);
      if (action === "prepare") {
        insist(
          a.project === attachedProject && attachedProject && a.confirm === true,
          "Begin on the current named Logic document.",
        );
        return await locked(master, async (book) => {
          insist(!book.applying, "Resolve the previous exchange before saving.");
          const result = await prepareCurrent(
            master,
            attachedProject,
            (op, args, s) =>
              op === "score"
                ? score(args, s)
                : native(
                    op,
                    args,
                    s,
                    true,
                    args._focusedSave === true ? () => !this.stopped && !this.blocking() : undefined,
                  ),
            this.details,
            () => this.stopped || this.blocking(),
            signal,
          );
          if (result.status !== "verified") return result;
          try {
            const current = await packageInfo(master, true, signal);
            insist(!result.digest || current.digest === result.digest, "Master changed after save.");
            return {
              ...result,
              ...summary(book, current),
              projectDataSHA256: current.projectDataSHA256,
              next:
                book.pending && book.pending.parent !== current.digest
                  ? "Preserve the saved edits. Reconcile the pending draft before applying."
                  : "Preview against editDigest.",
            };
          } catch (e) {
            return {
              ...result,
              status: "uncertain",
              code: "prepare_review",
              message: String(e),
              retryWithoutInspection: false,
            };
          }
        });
      }
      if (action === "status") {
        const book = await loadBook(master),
          input = await packageInfo(master, false, signal);
        const lock = await masterLocked(spaceFor(master));
        const dirs = (await statIf(spaceFor(master))) ? await readdir(spaceFor(master)) : [];
        const tracked = new Set([
          book.pending?.id,
          ...book.history.map((e) => e.id),
          ...book.retired.map((e) => e.id),
        ]);
        return {
          status: "observed",
          ...summary(book, input),
          ...disk,
          locked: !!lock,
          untrackedSlots: dirs.filter((d) => d.startsWith("work-") && !tracked.has(d)),
          authorization: this.consent.status().consent,
        };
      }
      insist(a.confirm === true, "Confirmation required.");
      return await locked(master, async (book) => {
        if (action === "recover" && book.applying) {
          const fence = await native("master", { action: "status" }, signal);
          insist(
            fence.status === "observed" && fence.idle,
            "Native update in progress. Wait and inspect again.",
          );
        }
        const input = await packageInfo(master, action !== "discard" && action !== "recover", signal);
        const p = book.pending;
        if (action === "recover") {
          insist(a.expectedDigest === input.digest, "Refresh the main digest before recovery.");
          if (book.applying && p) {
            const old = book.applying,
              other = await packageInfo(pathOf(book, p), false, signal);
            if (
              input.digest === old.previous &&
              input.projectDataSHA256 === old.previousCore &&
              other.digest === p.digest
            ) {
              await verifyEntry(book, p);
              delete book.applying;
            } else if (
              input.digest === p.digest &&
              input.projectDataSHA256 === p.core &&
              other.digest === old.previous
            ) {
              finalize(book);
              await verifyEntry(book, book.history[0]);
            } else
              return problem(
                "master_diverged",
                "Unexpected package state. Both packages retained. Do not retry automatically.",
              );
            changed = true;
            await saveBook(book);
          }
          await cleanup(book);
          return {
            status: "verified",
            ...summary(book, input),
            ...disk,
            reconciled: true,
            masterUpdated: false,
          };
        }
        insist(!book.applying, "Interrupted swap. Use status then recover. Do not replay.");
        if (ticket) {
          changed = true;
          return await this.stage(ticket, book, input, signal);
        }
        insist(
          p && p.id === a.revision && a.expectedDigest === input.digest,
          "Use the exact pending revision and current main digest.",
        );
        const candidate = await verifyEntry(book, p);
        if (action === "discard") {
          changed = true;
          retire(book, p);
          delete book.pending;
          await saveBook(book);
          await cleanup(book);
          return { status: "verified", ...summary(book, input), ...disk, masterUpdated: false };
        }
        insist(
          p.parent === input.digest,
          "The user or Logic changed the master. Preserve both versions and resolve the conflict.",
        );
        const scope = a.closedOnly ? undefined : await permissionScope(a, "reload", master, p.digest, signal);
        if (action === "authorize" && scope) {
          this.requirePanel();
          return this.consent.request(scope);
        }
        insist(action === "apply", "Use stage, discard, authorize, apply or recover.");
        const automatic = automaticReload(
          attachedProject,
          scope,
          this.consent.status().consent,
          this.panelOnly,
        );
        if (scope && !automatic && this.consent.status().consent !== "approved")
          return problem("reload_consent", "Use authorize and wait for the user's decision. Master untouched.");
        signal?.throwIfAborted();
        book.applying = { previous: p.parent, previousCore: input.projectDataSHA256, revision: p.id };
        changed = true;
        await saveBook(book);
        const result = await native(
          "masterReload",
          {
            action: "apply",
            path: master,
            expectedDigest: input.digest,
            candidate,
            candidateDigest: p.digest,
            confirm: true,
            closedOnly: a.closedOnly === true,
            project: a.project,
            expectedPID: scope?.pid,
            allowReload: !!scope,
          },
          signal,
          true,
          () =>
            !this.stopped &&
            !this.blocking() &&
            (!scope || (automatic ? !this.panelOnly : this.consent.consume(scope))),
        );
        if (result.status === "verified" && result.swapped === true && result.projectDataSHA256 === p.core) {
          const now = await packageInfo(master, false);
          insist(now.projectDataSHA256 === p.core, "Master changed after exchange. Check both packages.");
          finalize(book, !!this.probeIds);
          this.probeIds?.push(p.id);
          await verifyEntry(book, book.history[0]);
          await saveBook(book);
          await cleanup(book);
          return {
            ...result,
            ...summary(book, now),
            masterUpdated: true,
            automaticReload: automatic,
            packageWritten: true,
            originalRetained: true,
            verification: "package",
            audioVerified: false,
            savedByLogic: false,
          };
        }
        if (result.status === "refused" && !result.swapped && !result.closeSent) {
          delete book.applying;
          await saveBook(book);
        }
        return {
          ...result,
          master,
          revision: p.id,
          recoveryRequired: !!book.applying,
          retryWithoutInspection: false,
        };
      });
    } catch (e) {
      return changed
        ? { status: "uncertain", code: "master_review", message: String(e), retryWithoutInspection: false }
        : problem("master_guard", String(e));
    }
  }
}
