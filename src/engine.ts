import { fields } from "./compact.ts";
import { TranscriptionLoop } from "./transcription.ts";
import { runProbe } from "./response-check.ts";
import { capabilities } from "./capabilities.ts";
import { queued, sessionResult } from "./diagnostic-events.ts";
import { Diagnostics } from "./diagnostics.ts";
import { IncrementalReads } from "./incremental.ts";
import { batchRecovery } from "./batch-recovery.ts";
import { production } from "./production.ts";
import { Sessions } from "./session.ts";
import { ShortPlans } from "./compact.ts";
import { score } from "./score.ts";
import { Hearing } from "./hearing.ts";
import { EarRoom } from "./ear.ts";
import { Workspace } from "./workspace.ts";
import { template, livePath, projectPath } from "./template.ts";
import { realpath } from "node:fs/promises";
import { EditReceipts } from "./edits.ts";
import { suggestMix } from "./mix-suggestions.ts";
import { mix } from "./mix.ts";
import { ListeningRoom } from "./listening.ts";
import { Progress } from "./progress.ts";
import { Masters } from "./master.ts";
import { SwitchConsent } from "./switch-consent.ts";
import { sync, arrange } from "./sync.ts";
import { syncNotes } from "./note-sync.ts";
import { patchNotes } from "./note-patch.ts";
import { noteCapture } from "./notes.ts";
import { discover } from "./explore.ts";
import { midi, readSource, vitalPhrase } from "./midi.ts";
import { safe, validate, type Args } from "./catalog.ts";

import { native, problem, type Outcome } from "./bridge.ts";
export { native, failed, problem, type Outcome } from "./bridge.ts";

export class Engine {
  readonly progress = new Progress();
  private readonly short = new ShortPlans();
  readonly sessions = new Sessions((op, a, signal) => this.dispatch(op, a, signal, true));
  private readonly edits = new EditReceipts();
  private readonly workspace = new Workspace(native, this.progress);
  private readonly hearing = new Hearing();
  private readonly transcription = new TranscriptionLoop(this.hearing, () => ({
    ...this.progress.diagnosticScope,
    paused: this.progress.blockingWrites || this.stopped,
  }));
  private readonly consent = new SwitchConsent();
  private readonly masters = new Masters(
    this.hearing,
    this.sessions.details,
    this.consent,
    () => this.progress.blockingWrites,
  );
  private readonly ear = new EarRoom();
  private readonly listening = new ListeningRoom();
  private queue = Promise.resolve();
  private readonly incremental = new IncrementalReads();
  private incrementalJob = false;
  private waiting = 0;
  private switchEpoch = 0;
  private formalJob?: string;
  private certificate?: { job: string; args: Args };

  private polling = false;
  stopped = false;
  readonly readOnly: boolean;
  private diagnostics?: Diagnostics;
  constructor(readOnly = process.env.LOGIC_PILOT_READ_ONLY === "1", diagnostics?: Diagnostics) {
    // A programmatic Engine used by a local script participates in the same
    // bounded diagnostics as stdio/CLI. A read-only or opted-out caller stays private.
    diagnostics ??= new Diagnostics("3.5.0", undefined, readOnly);
    this.diagnostics = diagnostics;
    this.progress.onPanelRequest = () => {
      const scope = this.progress.diagnosticScope;
      void diagnostics?.record(
        "logic_progress",
        { action: "status" },
        "panel",
        () => scope,
        async () => ({ status: "observed" }),
      );
    };
    this.readOnly = readOnly;
    this.progress.onUserStop = () => {
      this.hearing.breakSoloChain();
      this.consent.revoke();
    };
  }
  async call(
    name: string,
    a: Args = {},
    signal?: AbortSignal,
    entry: "mcp" | "resource" | "cli" | "script" = "script",
  ): Promise<Outcome> {
    if (
      name === "logic_progress"
        ? ["begin", "pause", "resume", "finish"].includes(String(a.action))
        : name !== "logic_hear" && !safe(name, a)
    )
      this.hearing.breakSoloChain();
    const run = () => this.request(name, a, signal);
    return this.diagnostics
      ? this.diagnostics.record(name, a, entry, () => this.progress.diagnosticScope, run)
      : run();
  }
  private async request(name: string, a: Args, signal?: AbortSignal): Promise<Outcome> {
    const invalid = validate(name, a);
    if (invalid) return problem("invalid_arguments", invalid);
    if (this.readOnly && !safe(name, a))
      return problem("read_only", "Read-only mode is enabled. No action was dispatched.");
    if (name === "logic_diagnostics")
      return (
        this.diagnostics?.query(a) ?? problem("diagnostics_off", "No diagnostics service on this connection.")
      );
    if (name === "logic_progress" && a.action === "status")
      return { ...(await this.progress.control(a)), fidelity: this.transcription.status() };
    if (name === "logic_project" && a.action === "switchStatus") return this.consent.status();
    if (name === "logic_project" && a.action === "revokeSwitch") return this.consent.revoke();
    if (name === "logic_progress" && ["pause", "finish"].includes(String(a.action))) this.consent.revoke();
    if (this.waiting >= 10) return problem("busy", "Too many pending Logic calls.");
    const start = Date.now(),
      epoch = this.consent.generation;
    this.waiting++;
    const work = this.queue
      .then(async () => {
        queued(Date.now() - start);
        this.switchEpoch = epoch;
        if (signal?.aborted || this.stopped) return problem("cancelled", "Cancelled before dispatch.");
        if (Date.now() - start > (name === "logic_listen" && a.action === "preview" ? 95000 : 12000))
          return problem("queue_expired", "Queue expired before dispatch. Refresh state.");
        if (name === "logic_production" && a.action === "probe") {
          if (
            !this.progress.attachedProject ||
            this.progress.attachedProject !== a.project ||
            this.progress.blockingWrites
          )
            return problem("probe_scope", "Begin or resume production on this exact named project.");
          const job = this.progress.diagnosticScope.job;
          return this.masters.testing(String(a.source), () =>
            runProbe(
              a,
              this.hearing,
              async (op, args, s) => {
                const result = await this.dispatch(op, args, s);
                sessionResult(op, String(args.action), result);
                return result;
              },
              signal,
              (project) =>
                !!job &&
                !this.stopped &&
                this.progress.diagnosticScope.job === job &&
                this.progress.attachedProject === project &&
                !this.progress.blockingWrites,
            ),
          );
        }
        if (name === "logic_transcription") {
          const result = await this.transcription.call(a, signal);
          if (result.status === "verified" && a.action === "decide" && !this.progress.blockingWrites) {
            const report = result.report as Args;
            const pct = typeof report.score === "number" ? report.score.toFixed(1) : "—";
            const choice =
              result.decision === "keep" ? "保留" : result.decision === "revert" ? "建议回退" : "待复核";
            const note =
              "第 " + a.round + " 轮 · " + (report.partial ? "部分估计 " : "还原评分 ") + pct + " · " + choice;
            const receipt = await this.progress.control({
              action: "update",
              note,
              versionLabel: "第 " + a.round + " 轮",
              listeningNote: note,
            });
            result.progressUpdated = receipt.status === "verified";
          }
          return result;
        }
        if (name === "logic_progress") {
          const was = this.progress.diagnosticScope.job;
          if (a.action === "begin") {
            const question = this.transcription.beforeBegin(a, was);
            if (question) return question;
          }
          const fidelity = this.transcription.status();
          const milestone = a.milestone as Args | undefined;
          const declaringDelivery =
            ["finish", "update"].includes(String(a.action)) &&
            milestone?.stage === "delivery" &&
            !["blocked", "recheckNeeded", "revise"].includes(String(milestone.decision));
          if (a.action === "finish" || declaringDelivery) {
            const failure = await this.transcription.finish(a, this.certificate?.args, signal);
            if (failure) return failure;
          }
          let accepted = false;
          if (
            (a.action === "finish" && a.handoff !== true && was !== undefined && this.formalJob === was) ||
            declaringDelivery
          ) {
            if (!was || this.certificate?.job !== was || this.progress.blockingWrites)
              return problem(
                "production_review",
                "Use production certify on the current master first, or finish with handoff=true to preserve partial work.",
              );
            const fresh = await this.dispatch("production", this.certificate.args, signal);
            if (fresh.productionAccepted !== true) return fresh;
            accepted = true;
          }
          const result = await this.progress.control(a);
          if (a.action === "finish" && result.status === "verified") {
            this.hearing.evidence.clear();
            this.certificate = undefined;
            this.formalJob = undefined;
            this.transcription.reset();
            this.incrementalJob = false;
            this.incremental.clear();
            return {
              ...result,
              productionAccepted: accepted,
              fidelity,
              completion: accepted
                ? "certified_master"
                : fidelity?.mode === "iterative" && fidelity.targetMet && a.handoff !== true
                  ? "verified_transcription"
                  : "work_session_ended",
            };
          }
          if (a.action === "begin" && result.status === "verified") {
            if (!was) this.hearing.evidence.clear();
            if (!was && this.consent.status().mode) this.consent.revoke();
            if (!was || a.incremental !== undefined) {
              this.incrementalJob = a.incremental === true;
              this.incremental.clear();
            }
            this.transcription.start(a, this.progress.diagnosticScope.job);
            if (a.goal === "production" || a.goal === "remake")
              this.formalJob = this.progress.diagnosticScope.job;
            if (this.transcription.status()) result.fidelity = this.transcription.status();
          }
          return result;
        }
        if (name === "logic_session" && a.action === "pulse") {
          const project = a.project ?? this.progress.attachedProject;
          if (project && this.progress.attachedProject && project !== this.progress.attachedProject)
            return problem("wrong_job", "Use the attached document.");
          const q = { project, regions: true, mixer: false, limit: 5000 };
          const state = await native("snapshot", q, signal);
          if (state.status !== "observed") return state;
          if (a.source) {
            try {
              if ((await realpath(await livePath(state))) !== (await realpath(await projectPath(a.source))))
                return problem("wrong_job", "Pulse the source of the attached document.");
            } catch {
              return problem(
                "unverified_source",
                "Check the active document path before requesting a combined pulse.",
              );
            }
          }
          const job = await this.progress.control({ action: "status" });
          const reduced = this.incremental.reply("logic_snapshot", { ...q, full: a.full }, state, true);
          const master = a.source
            ? await this.masters.call({ action: "status", source: a.source }, signal)
            : undefined;
          return {
            ...reduced,
            job: fields(job, "attached project id paused done total finished editorRequest"),
            master: master
              ? fields(
                  master,
                  "status code digest editDigest pending revision conflict recoveryRequired reattachPending autosaveState",
                )
              : undefined,
          };
        }
        if (name === "logic_session") return this.sessions.run(a, signal);
        if (
          (name === "logic_score" || name === "logic_production") &&
          (a.reply || String(a.plan).startsWith("q_"))
        ) {
          const op = name.slice(6);
          return this.short.run(op, a, this.sessions.details, (args) => this.dispatch(op, args, signal));
        }
        return this.dispatch(name.slice(6), a, signal);
      })
      .then((out: Outcome) =>
        this.incremental.reply(
          name,
          a,
          out,
          a.incremental === true || (this.incrementalJob && a.incremental !== false),
        ),
      )
      .catch((e: unknown) => ({
        status: "uncertain",
        code: "engine_exception",
        message: String(e).slice(0, 500),
        retryWithoutInspection: false,
      }))
      .finally(() => this.waiting--);
    this.queue = work.then(() => {});
    return work;
  }
  private async dispatch(op: string, a: Args, signal?: AbortSignal, session = false): Promise<Outcome> {
    if (signal?.aborted || this.stopped) return problem("cancelled", "Cancelled before dispatch.");
    const name = "logic_" + op;
    const invalid = validate(name, a);
    if (invalid) return problem("invalid_arguments", invalid);
    if (this.readOnly && !safe(name, a)) return problem("read_only", "Read-only mode. No action dispatched.");
    if (this.polling && safe(name, a)) return this.execute(name, a, signal);
    return this.progress.around(op, a, (guard) =>
      this.execute(name, a, signal, guard || (session && !safe(name, a))),
    );
  }
  shutdown() {
    this.incremental.clear();
    this.stopped = true;
    this.masters.shutdown();
    this.hearing.clear();
    this.transcription.reset();
    this.progress.shutdown();
    this.short.reset();
    this.sessions.reset();
    this.diagnostics?.close();
  }
  pollSession(id: string): Promise<boolean> {
    if (this.stopped || this.waiting) return Promise.resolve(false);
    const work = this.queue.then(async () => {
      if (this.stopped || this.waiting) return false;
      this.polling = true;
      try {
        return await this.sessions.poll(id);
      } finally {
        this.polling = false;
      }
    });
    this.queue = work.then(
      () => {},
      () => {},
    );
    return work;
  }
  private async execute(name: string, a: Args, signal?: AbortSignal, guard = false): Promise<Outcome> {
    const op = name.slice(6);
    if (op === "dictionary") return capabilities(a, signal);
    if (op === "master") return this.masters.call(a, signal, this.progress.attachedProject);
    if (
      this.progress.attachedProject &&
      a.separateCopy !== true &&
      ((op === "score" && ["preview", "commit"].includes(String(a.action))) ||
        (op === "production" &&
          ["preview", "build", "previewDelivery", "deliver"].includes(String(a.action))) ||
        (op === "template" && ["previewInstance", "instantiate"].includes(String(a.action))))
    ) {
      return problem(
        "single_master",
        "Keep the active task on its named project. Use logic_master preview and stage. Only use separateCopy=true for an explicitly requested independent copy.",
      );
    }
    if (op === "project" && ["authorizeSwitch", "loadVersion"].includes(String(a.action))) {
      const result = await this.masters.switchProject(
        a,
        signal,
        guard,
        this.progress.diagnosticScope,
        this.switchEpoch,
      );
      if (a.action === "loadVersion" && result.status !== "refused") {
        this.hearing.evidence.clear();
        this.certificate = undefined;
      }
      return result;
    }
    if (op === "production") {
      if (
        a.action === "certify" &&
        (!this.progress.attachedProject || this.progress.attachedProject !== a.project)
      )
        return problem("production_target", "Attach progress to the intended master before certification.");
      const result = await production(a, this.hearing, signal);
      const fidelity = this.transcription.status();
      if (fidelity?.mode === "iterative" && ["audit", "certify"].includes(String(a.action))) {
        result.fidelity = fidelity;
        result.technicalOnly = true;
        result.nextGate = "Use progress finish to recheck the winning version and any requested file delivery.";
      }
      const job = this.progress.diagnosticScope.job;
      if (job && a.action === "certify" && result.productionAccepted === true)
        this.certificate = { job, args: structuredClone(a) };
      return result;
    }
    if (op === "score") return score(a, signal);
    if (op === "edit") return this.edits.run(a, signal, guard);
    if (op === "workspace") return this.workspace.call(a, signal);
    if (op === "template") return template(a, signal);
    if (op === "mix")
      return a.action === "suggest"
        ? suggestMix(a, signal, (q, signal) => this.workspace.call(q, signal))
        : mix(a, signal);
    if (op === "hear") return this.hearing.call(a, signal, guard);
    if (op === "ear") return this.ear.call(a, signal);
    if (op === "reference" || op === "match") return this.hearing.analyze(op, a, signal);
    if (op === "listen") {
      try {
        return await this.listening.call(this.hearing.comparison(a), signal);
      } catch (e) {
        return problem("hear_receipt", String(e));
      }
    }
    if (op === "arrange") return arrange(a, signal);
    if (op === "sync") {
      if (a.action === "import" && process.env.LOGIC_PILOT_INTERACTIVE !== "1")
        return problem(
          "background_only",
          "The first XML import requires explicit interactive mode. Stage files or verify the visible arrangement instead.",
        );
      return sync(a, signal);
    }
    if (op === "find") return discover(a, signal);
    if (op === "notes" && ["previewPatch", "applyPatch"].includes(String(a.action)))
      return patchNotes(a, signal);
    if (op === "notes" && ["previewSync", "applySync"].includes(String(a.action))) return syncNotes(a, signal);
    if (op === "notes") return noteCapture(a, signal);
    if (op === "midi") return midi(a);
    if (op === "vital" && typeof a.midiPath === "string") {
      try {
        const { midiPath, trackIndex, midiChannel, fromBeat, toBeat, ...sound } = a;
        const data = await readSource(midiPath);
        const { notes, tailMs, sourceMidi } = vitalPhrase(data, a);
        if (signal?.aborted || this.stopped) return problem("cancelled", "Cancelled before starting the AU.");
        const rendered = await native(op, { ...sound, notes, tailMs }, signal);
        return { ...rendered, sourceMidi };
      } catch (error) {
        return problem("vital_midi_file", String(error).slice(0, 320));
      }
    }
    const out = await native(op, a, signal, guard);
    if (op === "batch" && out.status === "partial" && Array.isArray(out.before)) {
      const current: Outcome = await native(
        "snapshot",
        { project: a.project, regions: false, mixer: false, limit: 512 },
        signal,
      ).catch(() => ({ status: "unavailable" }));
      out.partialBatch = batchRecovery(
        out.before,
        out,
        current.status === "observed" &&
          current.project === a.project &&
          !current.omittedTrackCount &&
          !current.blockingWindow
          ? current
          : undefined,
      );
    }
    if (op === "doctor") out.readOnly = this.readOnly;
    return out;
  }
}
