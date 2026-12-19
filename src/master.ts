import { prepareCurrent, automaticReload } from "./prepare.ts";
import { samplerDependencies } from "./score-bank.ts";
import { masterLocked } from "./master-lock.ts";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, join, sep } from "node:path";
import { realpath, readdir, lstat, rm } from "node:fs/promises";
import type { Args } from "./catalog.ts";
import { validate } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { sha, stable, insist, nameOf, makeDir, saveNew, readLocal } from "./local.ts";
import { Tickets, fields, compactWrite, type Details } from "./compact.ts";
import { projectPath, livePath } from "./template.ts";
import { score, packageInfo } from "./score.ts";
import { projectModel } from "./score-format.ts";
import { expectation } from "./score-check.ts";
import { production } from "./production.ts";
import type { Hearing } from "./hearing.ts";
import { SwitchConsent, validSwitch, type ConsentScope } from "./switch-consent.ts";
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
  return sha(
    stable([out.digest, out.candidateSHA256, out.media, out.changes, out.diff, out.range, out.sampler]),
  );
}
export function samePayload(
  file: { digest: unknown; payloadDigest?: unknown; autosaveState?: unknown },
  expected: string,
  payload?: string,
) {
  return (
    file.digest === expected ||
    (!!payload &&
      file.payloadDigest === payload &&
      ["none", "display", "journal"].includes(String(file.autosaveState)))
  );
}
function bestInfo({ id, digest, core }: Entry) {
  return { id, digest, core };
}
function recovery(book: Book, id: unknown) {
  return book.best && book.best.id === id ? book.best : book.history.find((e) => e.id === id);
}
function summary(book: Book, input: FileInfo) {
  const p = book.pending;
  return {
    master: book.master,
    digest: input.digest,
    payloadDigest: input.payloadDigest,
    autosaveState: input.autosaveState,
    projectDataSHA256: input.projectDataSHA256,
    editSource: p ? pathOf(book, p) : book.master,
    editDigest: p?.digest ?? input.digest,
    revision: p?.id,
    pending: !!p,
    pendingPurpose: p?.reason,
    conflict: !!p && !samePayload(input, p.parent, p.parentPayload),
    journalChanged: !!p && p.parent !== input.digest && samePayload(input, p.parent, p.parentPayload),
    recoveryRequired: !!book.applying,
    reattachPending: !!book.attachment,
    retention: keep,
    cleanupPending: book.retired.length,
    bestRecovery: book.best && bestInfo(book.best),
    recoveryPoints: book.history.map((e) => ({ id: e.id, digest: e.digest, created: e.at })),
  };
}
async function verifySamples(entry: Entry, book: Book, signal?: AbortSignal) {
  if (!entry.sampleDigest) return;
  const raw = await readLocal(
    join(pathOf(book, entry), "Alternatives/000/ProjectData"),
    [""],
    128 * 1024 * 1024,
    signal,
  );
  insist(sha(raw) === entry.core, "Refresh changed instrument data.");
  const current = await samplerDependencies(projectModel(raw), signal);
  insist(
    current.digest === entry.sampleDigest,
    "External sample changed since staging. Restore the sample or rebuild the draft.",
  );
}
export function windowStatus(s: Outcome, pid: unknown) {
  const wins = Array.isArray(s.windows) ? (s.windows as Args[]).filter((w) => w.arrange) : [];
  const transport = s.transport as Args | undefined;
  if (
    s.pid !== pid ||
    s.status !== "observed" ||
    s.blockingWindow ||
    !s.windowsAccessible ||
    !s.project ||
    s.temporaryProject !== false ||
    s.hidden ||
    s.inputBusy ||
    wins.length !== 1 ||
    wins[0].window !== s.arrangeWindow ||
    wins[0].sheets ||
    wins[0].minimized ||
    transport?.play !== false ||
    transport.record !== false
  )
    return "await_window";
  return wins[0].edited === false ? "reattached" : "preserve_live_edits";
}
// A failed close or an exchange without a dispatched reopen is never
// eligible for implicit recovery. Neither path may issue a second command.
const transientWindow = new Set(["gui_unavailable", "windows_inaccessible", "master_windows"]);
export function mayReclaim(result: Outcome, core: string) {
  return (
    result.status === "uncertain" &&
    result.swapped === true &&
    result.openSent === true &&
    result.projectDataSHA256 === core &&
    (result.code === "master_reopen" || transientWindow.has(String(result.code)))
  );
}

type RecoveryReader = {
  state: (signal: AbortSignal) => Promise<Outcome>;
  core: (signal: AbortSignal) => Promise<unknown>;
};
export async function reclaim(
  master: string,
  core: unknown,
  pid: unknown,
  signal?: AbortSignal,
  read: RecoveryReader = {
    state: (s) => native("state", {}, s),
    core: async (s) => (await packageInfo(master, false, s)).projectDataSHA256,
  },
): Promise<Args> {
  if (!pid) return { recoveryPhase: "disk_reconciled" };
  const timeout = AbortSignal.timeout(12000);
  const until = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let prior: string | undefined;
  let stableReads = 0;
  // During a reload AX may temporarily report no windows or application
  // placeholders. A positive conflicting observation is not a transient gap.
  try {
    for (let i = 0; i < 42 && !until.aborted; i++) {
      if (i) await delay(Math.min(350, 100 * i), undefined, { signal: until });
      const s = await read.state(until);
      if (until.aborted || (s.pid !== undefined && s.pid !== pid)) break;
      if (s.status !== "observed" && !transientWindow.has(String(s.code))) break;
      const windows = Array.isArray(s.windows) ? (s.windows as Args[]) : [];
      const tracks = windows.filter((w) => w.arrange === true);
      const transport = s.transport as Args | undefined;
      if (
        s.inputBusy ||
        s.blockingWindow ||
        s.hidden ||
        transport?.play ||
        transport?.record ||
        tracks.length > 1 ||
        windows.some((w) => w.sheets)
      )
        break;
      if (
        tracks.length === 1 &&
        tracks[0].document &&
        s.arrangeWindow &&
        (await realpath(await livePath(s))) !== master
      )
        break;
      const phase = windowStatus(s, pid);
      if (phase === "await_window" || !tracks[0]?.document || !s.arrangeWindow) {
        prior = undefined;
        continue;
      }
      const token = stable([s.project, s.arrangeWindow, phase]);
      stableReads = prior === token ? stableReads + 1 : 1;
      prior = token;
      if (stableReads < 2) continue;
      // Check the owner again after hashing a potentially large package.
      if (stableReads === 2) {
        if ((await read.core(until)) !== core) break;
        continue;
      }
      if (!until.aborted)
        return { project: s.project, edited: phase !== "reattached", inLogic: true, recoveryPhase: phase };
    }
  } catch {
    // Cancellation, an unresolved path or a failed disk read keeps the
    // journal available for explicit recovery.
  }
  return { recoveryPhase: "await_window" };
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
  if (source.payload) {
    // Work on the new, private restore copy only. The previous package and
    // its journal remain pinned, and the durable payload must be identical.
    const clone = await packageInfo(destination, true, signal);
    insist(clone.digest === source.digest && clone.payloadDigest === source.payload, "Restore input changed.");
    if (clone.autosaveState !== "none")
      await rm(join(destination, "Alternatives/000/Autosave"), { recursive: true });
  }
  const input = await packageInfo(destination, true, signal);
  insist(!source.payload || input.payloadDigest === source.payload, "Restored document differs.");
  await writeRecoveryReceipt(book, old, destination, input);
}
async function writeRecoveryReceipt(book: Book, old: string, destination: string, input: FileInfo) {
  insist(input.source.normalize("NFC") === destination.normalize("NFC"), "Private recovery path changed.");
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
// The best point is independent of rolling history. Publish its journal entry
// only after both packages and external sampler fingerprints have been read back.
export async function pinBest(
  source: string,
  expectedDigest: string,
  signal?: AbortSignal,
): Promise<{ id: string; digest: string; core: string }> {
  signal?.throwIfAborted();
  const master = await sourcePath(source);
  return locked(master, async (book) => {
    insist(
      !book.pending && !book.applying && !book.attachment,
      "Resolve pending edits or recovery before pinning the best version.",
    );
    const input = await packageInfo(master, true, signal);
    insist(input.digest === expectedDigest, "Refresh the saved master digest before pinning.");
    insist(
      input.autosaveState === "none" ||
        (input.payloadDigest && ["display", "journal"].includes(String(input.autosaveState))),
      "Review unknown autosave content before pinning.",
    );
    const samples = await samplerDependencies(projectModel(input.bytes), signal);
    insist(
      !samples.missing && samples.invalid === samples.unsupported,
      "Resolve missing or invalid samples before pinning.",
    );
    const sampleDigest = samples.instruments ? samples.digest : undefined;
    const existing = book.best;
    const unchanged = async () => {
      const current = await packageInfo(master, true, signal);
      insist(
        current.digest === expectedDigest && current.projectDataSHA256 === input.projectDataSHA256,
        "Master changed during snapshot.",
      );
      signal?.throwIfAborted();
    };
    if (existing?.digest === expectedDigest) {
      insist(
        existing.core === input.projectDataSHA256 && existing.sampleDigest === sampleDigest,
        "Best snapshot dependencies changed.",
      );
      await verifyEntry(book, existing);
      await unchanged();
      return bestInfo(existing);
    }
    const id = "work-" + randomUUID(),
      folder = slot(spaceFor(master), id),
      destination = join(folder, basename(master));
    await makeDir(folder);
    const copy = await native(
      "template",
      { action: "instantiate", source: master, destination, expectedDigest, confirm: true },
      signal,
    );
    insist(
      copy.status === "verified" && copy.digest === expectedDigest,
      "Best snapshot copy was not verified.",
    );
    const snapshot = await packageInfo(destination, true, signal);
    insist(
      snapshot.digest === expectedDigest &&
        snapshot.projectDataSHA256 === input.projectDataSHA256 &&
        snapshot.payloadDigest === input.payloadDigest,
      "Best snapshot differs from the master.",
    );
    await writeRecoveryReceipt(book, master, destination, snapshot);
    const entry: Entry = {
      id,
      digest: expectedDigest,
      core: input.projectDataSHA256,
      parent: expectedDigest,
      side: await sidecars(master, id),
      reason: "best",
      at: new Date().toISOString(),
      payload: input.payloadDigest,
      sampleDigest,
    };
    await verifyEntry(book, entry);
    await verifySamples(entry, book, signal);
    await unchanged();
    retire(book, existing);
    book.best = entry;
    await saveBook(book);
    insist((await loadBook(master)).best?.id === id, "Review the best snapshot journal.");
    await cleanup(book);
    return bestInfo(entry);
  });
}
function finalize(book: Book, temporary = false, previous?: FileInfo) {
  const swap = book.applying!,
    p = book.pending!;
  if (previous)
    insist(
      previous.projectDataSHA256 === swap.previousCore &&
        samePayload(previous, swap.previous, swap.previousPayload),
      "Prior package changed during exchange.",
    );
  book.history.unshift({
    ...p,
    digest: previous?.digest ?? swap.previous,
    payload: swap.previousPayload,
    parentPayload: p.payload,
    sampleDigest: undefined,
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
                samePayload(await packageInfo(source, false), book.history[1].digest, book.history[1].payload),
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
  async switchProject(
    a: Args,
    signal?: AbortSignal,
    guard = false,
    task: { job?: string; project?: string } = {},
    epoch = this.consent.generation,
  ) {
    const allowed = () =>
      !this.stopped && !this.blocking() && !signal?.aborted && this.consent.generation === epoch;
    if (task.job && task.project !== a.project)
      return problem("wrong_job", "Bind the task to the current source project before switching.");
    try {
      const target = await sourcePath(a.path);
      const { digest, autosaveState } = await packageInfo(target, true, signal);
      insist(digest === a.expectedDigest, "Target package changed before switch.");
      if (autosaveState !== "none")
        return problem("version_changed", "Resolve the pending target autosave before a switch.", {
          autosaveState,
        });
      const scope = await permissionScope(a, "switch", target, digest, signal);
      insist(validSwitch(scope), "Refresh the named source and target.");
      if (a.action === "authorizeSwitch") {
        const paths = Array.isArray(a.allowedPaths)
          ? await Promise.all(a.allowedPaths.map((p) => sourcePath(p)))
          : undefined;
        if (!allowed()) return problem("switch_consent", "The request was revoked or paused.");
        return this.consent.request(scope, a.userAuthorized, task.job, paths);
      }
      // An inline declaration is local to this one operation, even if native
      // preflight fails. It never extends the list of task destinations.
      const inline = a.userAuthorized === true;
      if (!allowed() || (!inline && !this.consent.matches(scope, task.job)))
        return problem(
          "switch_consent",
          "Switch only after the user requests this destination in chat. Supply userAuthorized=true for this call or use an existing scoped grant.",
        );
      const { userAuthorized, allowedPaths, ...args } = a;
      const result = await native(
        "project",
        { ...args, path: target },
        signal,
        guard,
        () => allowed() && (this.consent.consume(scope, task.job) || inline),
      );
      if (result.status === "verified" && this.consent.status().mode === "once") this.consent.revoke();
      return result;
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
    if (book.pending) {
      await verifyEntry(book, book.pending);
      await verifySamples(book.pending, book, signal);
    }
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
      const row = recovery(book, a.restore);
      insist(row && row.digest !== input.digest, "Choose a different recovery point for this master.");
      await verifyEntry(book, row);
      await verifySamples(row, book, signal);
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
    if (book.pending) {
      await verifyEntry(book, book.pending);
      await verifySamples(book.pending, book, signal);
    }
    const directory = slot(spaceFor(master), plan.id),
      output = join(directory, basename(master));
    let changes: unknown;
    const original = plan.restore ? recovery(book, plan.restore) : undefined;
    if (plan.restore) {
      const row = original;
      insist(row && row.digest === plan.proof, "Recovery point changed.");
      await verifySamples(row, book, signal);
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
    const samples = await samplerDependencies(projectModel(next.bytes), signal);
    if (original)
      insist(next.projectDataSHA256 === original.core, "Restored ProjectData changed during staging.");
    if (original?.sampleDigest)
      insist(samples.digest === original.sampleDigest, "External sample changed during restore.");
    // New programs were validated at import. Pin all readable resources,
    // including their absence, while preserving older opaque AU states.
    if (plan.request && Array.isArray(plan.request.edits) && plan.request.edits.some((op) => op.bankPath))
      insist(
        !samples.missing && samples.invalid === samples.unsupported,
        "A sample changed during bank import.",
      );
    retire(book, book.pending);
    book.pending = {
      sampleDigest: samples.instruments ? samples.digest : undefined,
      id: plan.id,
      digest: next.digest,
      payload: next.payloadDigest,
      parentPayload: input.payloadDigest,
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
      samplerReview: samples.invalid || samples.missing || samples.uncoveredNotes ? samples : undefined,
    };
  }
  async call(a: Args, signal?: AbortSignal, attachedProject = ""): Promise<Outcome> {
    const action = a.action;
    let changed = false;
    try {
      const ticket = action === "stage" ? this.plans.get(a.plan, true) : undefined;
      const master = await sourcePath(ticket?.master ?? a.source);
      if (attachedProject && action === "recover") {
        const journal = await loadBook(master);
        if (journal.applying?.project !== attachedProject && journal.attachment?.project !== attachedProject) {
          const state = await native("state", {}, signal);
          insist(
            state.project === attachedProject && (await realpath(await livePath(state))) === master,
            "Recovery requires the original task path.",
          );
        }
      }
      if (attachedProject && action !== "status" && action !== "recover") {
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
          book.best?.id,
          ...book.history.map((e) => e.id),
          ...book.retired.map((e) => e.id),
        ]);
        return {
          status: "observed",
          ...summary(book, input),
          ...disk,
          locked: !!lock,
          untrackedSlots: dirs.filter((d) => d.startsWith("work-") && !tracked.has(d)),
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
          const originalProject = book.applying?.project ?? book.attachment?.project;
          const originalPID = book.applying?.pid ?? book.attachment?.pid;
          if (!book.applying && book.attachment)
            insist(
              book.attachment.core === input.projectDataSHA256,
              "Reinspect the current master after a musical edit.",
            );
          if (book.applying && p) {
            const old = book.applying,
              other = await packageInfo(pathOf(book, p), false, signal);
            if (
              samePayload(input, old.previous, old.previousPayload) &&
              input.projectDataSHA256 === old.previousCore &&
              other.digest === p.digest
            ) {
              await verifyEntry(book, p);
              delete book.applying;
            } else if (
              samePayload(input, p.digest, p.payload) &&
              input.projectDataSHA256 === p.core &&
              samePayload(other, old.previous, old.previousPayload) &&
              other.projectDataSHA256 === old.previousCore
            ) {
              finalize(book, false, other);
              await verifyEntry(book, book.history[0]);
            } else
              return problem(
                "master_diverged",
                "Unexpected package state. Both packages retained. Do not retry automatically.",
              );
            changed = true;
            if (originalProject && originalPID)
              book.attachment = {
                project: originalProject,
                pid: originalPID,
                core: String(input.projectDataSHA256),
              };
            await saveBook(book);
          }
          await cleanup(book);
          const binding = await reclaim(master, input.projectDataSHA256, originalPID, signal);
          if (binding.recoveryPhase === "reattached" && book.attachment) {
            delete book.attachment;
            await saveBook(book);
          }
          return {
            status: "verified",
            ...summary(book, input),
            ...disk,
            ...binding,
            originalProject,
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
          p.parent === input.digest || (!a.closedOnly && samePayload(input, p.parent, p.parentPayload)),
          "The user or Logic changed the master. Preserve both versions and resolve the conflict.",
        );
        await verifySamples(p, book, signal);
        const scope = a.closedOnly ? undefined : await permissionScope(a, "reload", master, p.digest, signal);
        insist(action === "apply", "Use stage, discard, apply or recover.");
        const automatic = automaticReload(attachedProject, scope);
        if (scope && !automatic)
          return problem(
            "reload_scope",
            "Attach the task to this named document with logic_progress begin, then apply the same draft.",
          );
        signal?.throwIfAborted();
        if (
          input.autosaveState !== "none" &&
          (!scope || !["display", "journal"].includes(String(input.autosaveState)))
        )
          return problem("master_pending", "Inspect the saved document journal before applying.", {
            autosaveState: input.autosaveState,
          });
        let autosaveCheckpoint: unknown;
        if (scope && input.autosaveState !== "none") {
          if (this.stopped || this.blocking())
            return problem("job_paused", "Keep the saved master until the task resumes.");
          const cp = await native(
            "project",
            { action: "checkpoint", project: scope.project, confirm: true },
            signal,
            true,
          );
          if (cp.status !== "verified" || !cp.checkpoint || cp.sha256 !== input.digest)
            return problem("checkpoint_changed", "Refresh the live journal and compare the saved version.", {
              closeSent: false,
              swapped: false,
            });
          autosaveCheckpoint = cp.checkpoint;
          signal?.throwIfAborted();
          if (this.blocking() || this.stopped)
            return problem("job_paused", "Checkpoint retained. Refresh the master before resuming.");
        }
        p.parent = input.digest;
        delete book.attachment;
        book.applying = {
          previous: input.digest,
          previousCore: input.projectDataSHA256,
          previousPayload: input.payloadDigest,
          revision: p.id,
          project: scope?.project,
          pid: scope?.pid,
        };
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
            autosaveCheckpoint,
          },
          signal,
          true,
          () => !this.stopped && !this.blocking() && (!scope || automatic),
        );
        if (result.status === "verified" && result.swapped === true && result.projectDataSHA256 === p.core) {
          const now = await packageInfo(master, false);
          insist(
            now.projectDataSHA256 === p.core && samePayload(now, p.digest, p.payload),
            "Master changed after exchange. Check both packages.",
          );
          const prior = await packageInfo(candidate, false);
          finalize(book, !!this.probeIds, prior);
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
        if (scope && mayReclaim(result, p.core)) {
          // A slow AX rebuild can outlive a completed disk exchange. Never
          // dispatch another close or reopen to reconcile an existing window.
          const now = await packageInfo(master, false);
          const prior = await packageInfo(candidate, false);
          if (
            now.projectDataSHA256 === p.core &&
            samePayload(now, p.digest, p.payload) &&
            samePayload(prior, input.digest, input.payloadDigest)
          ) {
            const live = await reclaim(master, p.core, scope.pid, signal);
            if (
              live.inLogic &&
              live.recoveryPhase === "reattached" &&
              !this.blocking() &&
              !this.stopped &&
              !signal?.aborted
            ) {
              finalize(book, !!this.probeIds, prior);
              this.probeIds?.push(p.id);
              await verifyEntry(book, book.history[0]);
              await saveBook(book);
              await cleanup(book);
              return {
                status: "verified",
                ...summary(book, now),
                ...disk,
                ...live,
                automaticReload: automatic,
                masterUpdated: true,
                packageWritten: true,
                swapped: true,
                originalRetained: true,
                verification: "reclaimed",
                reconciled: true,
                previousResult: result.code,
              };
            }
          }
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
          reattachPending: !!book.attachment,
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
