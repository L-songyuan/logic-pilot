import { ProductionEvidence } from "./native-quality.ts";
import { AnalysisFile } from "./analysis-file.ts";
import { randomUUID } from "node:crypto";
import type { Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { insist, sha, stable } from "./local.ts";
import { AuditionSets } from "./audition-set.ts";

type SourcePlan = { stamp: number; query: string; status: Outcome };
function pcmPart(bytes: Buffer, first: number, size: number) {
  insist(
    Number.isSafeInteger(first) &&
      first >= 0 &&
      Number.isSafeInteger(size) &&
      size > 0 &&
      44 + 4 * (first + size) <= bytes.length,
    "Part outside retained audio.",
  );
  const wav = Buffer.concat([bytes.subarray(0, 44), bytes.subarray(44 + 4 * first, 44 + 4 * (first + size))]);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

// A file, an effect tap, synthetic PCM and a process excerpt must never
// share a source label. Verify the actual bytes on the MCP side too.
export function checkOutput(s: Outcome, r: Outcome, a: Args) {
  insist(
    r.status === "verified" &&
      r.source === "logic_process_output" &&
      r.method === a.action &&
      r.plan === s.plan &&
      r.scene === s.scene &&
      r.project === a.project &&
      stable(s.context) === stable(r.context) &&
      (!a.soloTrack ||
        ((r.context as Args)?.soloTrack === a.soloTrack &&
          stable((r.context as Args).solo) === stable([a.expectedName]))) &&
      r.document === s.document &&
      r.pid === a.expectedPID &&
      r.pid === s.pid &&
      r.audioProcess === s.audioProcess &&
      r.outputDevice === s.outputDevice &&
      Number(r.audioProcess) > 0 &&
      Number(r.outputDevice) > 0 &&
      r.closed === true &&
      Number(r.clockChecks) > 0 &&
      Number(r.capturedBlocks) > 0 &&
      r.channels === 2 &&
      (r.sourceLevels as Args)?.silent === false,
    "The Logic-only output proof is incomplete.",
  );
  const interaction = r.interaction as Args;
  insist(
    interaction?.mode === "background" && interaction.activations === 0 && interaction.unhiddenEvents === 0,
    "Unexpected Logic visibility change.",
  );
  if (a.action === "audition")
    insist(
      s.playing === false &&
        r.transportTouched === true &&
        r.playheadRestored === true &&
        r.requestedMuteDuringTap === true &&
        (r.reviewRequired !== true || a.reviewDirty === true) &&
        (Number(s.originalTick ?? -1) < 0 || (r.tickRestored === true && r.restoredTick === s.originalTick)) &&
        (a.absoluteTick === undefined || (r.observedStart as Args)?.absoluteTick === a.absoluteTick) &&
        (r.observedStart as Args)?.bar === a.bar &&
        (!a.beat || (r.observedStart as Args)?.beat === a.beat),
      "The exact audition was not restored.",
    );
  else
    insist(
      a.action === "listen" &&
        s.playing === true &&
        r.transportTouched === false &&
        r.requestedMuteDuringTap === false,
      "The monitored playback changed.",
    );
  const wav = Buffer.from(String(r._audio), "base64"),
    rate = Number(r.sampleRate),
    frames = Number(r.frames);
  insist(
    Number.isInteger(rate) &&
      rate >= 8000 &&
      rate <= 192000 &&
      frames === Math.round((rate * Number(a.durationMs)) / 1000) &&
      frames <= (a.retain === true ? 5760000 : 1152000) &&
      Math.abs(Number(r.endDeviceFrame) - Number(r.firstDeviceFrame) - frames) < 0.51 &&
      wav.length === 44 + 4 * frames &&
      wav.toString("ascii", 0, 4) === "RIFF" &&
      wav.readUInt32LE(4) === wav.length - 8 &&
      wav.toString("ascii", 8, 16) === "WAVEfmt " &&
      wav.readUInt16LE(20) === 1 &&
      wav.readUInt16LE(22) === 2 &&
      wav.readUInt32LE(24) === rate &&
      wav.readUInt16LE(34) === 16 &&
      wav.toString("ascii", 36, 40) === "data" &&
      wav.readUInt32LE(40) === 4 * frames &&
      sha(wav) === r.sha256 &&
      /^[0-9a-f]{64}$/.test(String(r.float32PlanarSHA256)),
    "The output clock, WAV format or checksum did not match.",
  );
  insist(
    wav.subarray(44).some((x) => x !== 0),
    "The delivered excerpt is entirely silent.",
  );
  return sha(
    stable([
      r.project,
      r.context,
      r.document,
      r.method,
      r.pid,
      r.scene,
      r.audioProcess,
      r.outputDevice,
      r.firstDeviceFrame,
      r.endDeviceFrame,
      r.sampleRate,
      r.frames,
      r.float32PlanarSHA256,
      r.sha256,
      r.observedStart,
      r.observedEnd,
    ]),
  );
}

export class Hearing {
  readonly evidence = new ProductionEvidence();
  private sets: AuditionSets;
  private pending = new Map<string, SourcePlan>();
  private takes = new Map<
    string,
    { bytes: Buffer; meta: Args; timer: NodeJS.Timeout; until: number; file?: AnalysisFile }
  >();
  private remove(key: string) {
    const t = this.takes.get(key);
    if (!t) return false;
    clearTimeout(t.timer);
    t.file?.remove();
    t.bytes.fill(0);
    this.takes.delete(key);
    return true;
  }
  private keep(receipt: string, wav: string, r: Outcome, localOnly = false) {
    this.remove(receipt);
    const bytes = Buffer.from(wav, "base64");
    while (
      this.takes.size >= 6 ||
      [...this.takes.values()].reduce((n, t) => n + t.bytes.length, bytes.length) > 48 * 1024 * 1024
    ) {
      this.remove(this.takes.keys().next().value!);
    }
    const timer = setTimeout(() => this.remove(receipt), 300000);
    timer.unref();
    const { project, pid, sha256, observedStart, frames, sampleRate, method, scene } = r;
    this.takes.set(receipt, {
      bytes,
      until: Date.now() + 300000,
      timer,
      meta: {
        receipt,
        localOnly: localOnly || undefined,
        project,
        pid,
        sha256,
        observedStart,
        frames,
        sampleRate,
        method,
        scene,
        playheadRestored: r.playheadRestored,
        editedAfter: r.editedAfter,
        document: r.document,
        context: r.context,
        outputDevice: r.outputDevice,
        audioProcess: r.audioProcess,
        firstDeviceFrame: r.firstDeviceFrame,
        endDeviceFrame: r.endDeviceFrame,
        gainDb: r.gainDb,
        float32PlanarSHA256: r.float32PlanarSHA256,
        sourceLevels: r.sourceLevels,
        source: r.source,
        reviewRequired: r.reviewRequired,
      },
    });
  }
  // Scoped to one comparison. Never promote an offline path to a capture.
  async withComparisonTake<T>(
    receipt: unknown,
    project: unknown,
    run: (path: string, meta: Args) => Promise<T>,
  ) {
    const item = this.take(receipt, project);
    const file = new AnalysisFile(item.bytes, String(item.meta.sha256));
    try {
      const result = await run(file.path, structuredClone(item.meta));
      file.check();
      this.take(receipt, project);
      return result;
    } finally {
      file.remove();
    }
  }
  signalForProbe(receipt: unknown, project: unknown) {
    const take = this.take(receipt, project);
    insist(take.meta.localOnly === true, "Use the probe’s private capture.");
    return { bytes: take.bytes, meta: take.meta };
  }
  private take(key: unknown, project: unknown) {
    const item = this.takes.get(String(key));
    insist(
      item && item.until > Date.now() && project === item.meta.project && sha(item.bytes) === item.meta.sha256,
      "No intact, explicitly retained Logic excerpt for this receipt, project and MCP connection. Never record or import a replacement automatically.",
    );
    return item;
  }
  proof(receipt: unknown, project: unknown): Args {
    return structuredClone(this.take(receipt, project).meta);
  }
  breakSoloChain() {
    this.sets.invalidate();
  }
  clear() {
    this.pending.clear();
    this.sets.clear();
    this.evidence.clear();
    for (const key of this.takes.keys()) this.remove(key);
  }
  private part(a: Args): Outcome {
    try {
      insist(a.confirm === true && a.includeAudio === true, "Confirm the retained excerpt.");
      const { bytes, meta, until } = this.take(a.receipt, a.project);
      insist(!meta.localOnly, "This excerpt was retained for local analysis only.");
      const first = Number(a.firstFrame ?? 0),
        rate = Number(meta.sampleRate),
        frames = Number(meta.frames);
      const size = Math.min(Math.round((Number(a.durationMs ?? 12000) * rate) / 1000), 1152000, frames - first);
      const wav = pcmPart(bytes, first, size);
      return {
        status: "verified",
        receipt: a.receipt,
        project: a.project,
        source: "logic_process_output",
        audioOrigin: "logic_process_output",
        sourceVerified: true,
        clientListeningConfirmed: false,
        transportTouched: false,
        retainedSeconds: Math.floor((until - Date.now()) / 1000),
        firstFrame: first,
        frames: size,
        nextFrame: first + size < frames ? first + size : null,
        sampleRate: rate,
        channels: 2,
        sha256: sha(wav),
        fullTake: meta,
        audioCount: 1,
        _audio: wav.toString("base64"),
      };
    } catch (e) {
      return problem("hear_receipt", String(e));
    }
  }
  async analyze(op: string, a: Args, signal?: AbortSignal) {
    try {
      const input = { ...a };
      const sources: Args[] = [];
      let remaining = 2880000;
      for (const other of [false, true]) {
        const id = other ? a.otherReceipt : a.receipt;
        if (!id) continue;
        const item = this.take(id, a.project),
          rate = Number(item.meta.sampleRate);
        const first = Math.round(Number((other ? a.otherStart : a.start) ?? 0) * rate);
        const count = Math.min(
          Number(item.meta.frames) - first,
          Math.round(Number(a.seconds ?? (op === "reference" ? 30 : 6)) * rate),
        );
        remaining -= count;
        insist(remaining >= 0, "Shorten the selected analysis windows to at most 2,880,000 combined frames.");
        const wav = pcmPart(item.bytes, first, count),
          digest = sha(wav);
        input[other ? "_otherWave" : "_wave"] = wav.toString("base64");
        input[other ? "_otherSHA" : "_sha256"] = digest;
        input[other ? "_otherFrame" : "_firstFrame"] = first;
        sources.push({
          ...item.meta,
          analysisFirstFrame: first,
          analysisFrames: count,
          analysisSHA256: digest,
        });
      }
      const r = await this.driver(op, input, signal);
      return {
        ...r,
        inputSource: sources.length ? "retained_logic_output" : a.path ? "audio_file" : "text",
        ...(sources.length ? { sources } : {}),
        ...(op === "match" && a.action === "fit" ? { audioOrigin: "isolated_vital", inLogic: false } : {}),
      };
    } catch (e) {
      return problem("hear_receipt", String(e));
    }
  }
  private previewInput(clip: Args, project: unknown, seconds: unknown) {
    const { meta } = this.take(clip.receipt, project);
    const firstFrame = Math.round(Number(clip.start ?? 0) * Number(meta.sampleRate));
    const part = this.part({
      receipt: clip.receipt,
      project,
      firstFrame,
      confirm: true,
      includeAudio: true,
      durationMs: Math.round(Number(seconds ?? 6) * 1000),
    });
    insist(part.status === "verified", "Use an excerpt within the retained Logic take.");
    return {
      ...clip,
      project,
      start: 0,
      sourceStart: firstFrame / Number(meta.sampleRate),
      sourceSHA256: meta.sha256,
      _wave: part._audio,
      _sha256: part.sha256,
    };
  }
  comparison(a: Args) {
    const clips = a.clips as Args[];
    if (!clips?.some((t) => t.receipt)) return a;
    if (clips.some((t) => t.path)) {
      insist(
        a.action === "preview" &&
          a.project &&
          !a.allowVersions &&
          clips.length === 2 &&
          clips.filter((t) => t.receipt && !t.path && !t.origin && (!t.project || t.project === a.project))
            .length === 1 &&
          clips.filter(
            (t) =>
              t.path &&
              !t.receipt &&
              !t.project &&
              ["reference_file", "offline_render"].includes(String(t.origin)),
          ).length === 1,
        "Mixed preview requires one explicitly labeled reference_file or offline_render and one retained Logic output. No mixed export or blind trial.",
      );
      return { ...a, clips: clips.map((t) => (t.path ? t : this.previewInput(t, a.project, a.seconds))) };
    }
    insist(
      clips.every((t) => t.receipt && !t.path) && a.project && a.action !== "export",
      "Compare only project excerpts from the same session.",
    );
    const versions = a.allowVersions === true;
    insist(
      versions
        ? clips.length === 2 && clips.every((t) => t.project) && clips.some((t) => t.project === a.project)
        : clips.every((t) => !t.project || t.project === a.project),
      "Cross-version listening needs explicit allowVersions, two exact project tokens and a matching project.",
    );
    const items = clips.map((t) => this.take(t.receipt, versions ? t.project : a.project));
    const first = items[0].meta;
    if (items.length > 1)
      insist(
        items.every(
          (t) =>
            t.meta.pid === first.pid &&
            (!versions ||
              (t.meta.method === "audition" &&
                t.meta.outputDevice === first.outputDevice &&
                !!t.meta.context &&
                !!(t.meta.context as Args).diskSHA256 &&
                stable((t.meta.context as Args).solo) === stable((first.context as Args).solo))) &&
            t.meta.sampleRate === first.sampleRate &&
            stable(t.meta.observedStart) === stable(first.observedStart) &&
            t.meta.frames === first.frames,
        ) && clips.every((t) => !t.start),
        "Use the same project, observed starting position, duration and sample rate. Playback latency is not inferred.",
      );
    return {
      ...a,
      clips: items.map((t, i) => this.previewInput(clips[i], t.meta.project, a.seconds)),
    };
  }
  private readonly driver: typeof native;
  constructor(driver: typeof native = native) {
    this.driver = driver;
    this.sets = new AuditionSets(
      driver,
      (a, s, g, deferSolo) => this.call(a, s, g, deferSolo),
      (reports, keys) => {
        let count = 0;
        for (const r of reports) {
          const take = this.takes.get(String(r.receipt));
          if (
            take &&
            take.until > Date.now() &&
            take.meta.project === r.project &&
            take.meta.sha256 === r.sha256 &&
            this.evidence.controlledSolo(take.meta, keys)
          )
            count++;
        }
        return count;
      },
    );
  }
  async call(a: Args, signal?: AbortSignal, guard = false, deferSolo = false): Promise<Outcome> {
    const { project, bar, durationMs } = a;
    if (a.action === "localFile") {
      try {
        insist(a.confirm === true && a.allowFile === true, "Authorize only this temporary local WAV.");
        const take = this.take(a.receipt, a.project);
        take.file ??= new AnalysisFile(take.bytes, String(take.meta.sha256));
        take.file.check();
        insist(take.until > Date.now(), "Receipt expired.");
        return {
          status: "verified",
          project: a.project,
          receipt: a.receipt,
          source: "logic_process_output",
          sourceVerified: true,
          clientListeningConfirmed: false,
          audioCount: 0,
          path: take.file.path,
          sha256: take.meta.sha256,
          sampleRate: take.meta.sampleRate,
          frames: take.meta.frames,
          expiresAt: new Date(take.until).toISOString(),
          scope:
            "Temporary WAV for authorized local analysis. Removed on forget, eviction, normal disconnect or expiry. Check SHA-256 before analysis. No playback.",
        };
      } catch (e) {
        return problem("hear_receipt", String(e));
      }
    }
    if (a.action === "readTake") {
      const result = this.part(a);
      if (result.status === "verified")
        this.evidence.extend(
          a.receipt,
          Number(result.firstFrame),
          Number(result.frames),
          Number(result.sampleRate),
        );
      return result;
    }
    if (a.action === "planSet" || a.action === "auditionSet") return this.sets.call(a, signal);
    if (a.action === "forget") {
      const key = String(a.receipt);
      if (!a.confirm || this.takes.get(key)?.meta.project !== project)
        return problem("hear_receipt", "Choose an existing receipt for this project and confirm.");
      this.evidence.remove(key);
      return {
        status: "verified",
        removed: this.remove(key),
        scope:
          "Released this retained take and requested cleanup of its private analysis file. Copies held by other processes are outside this store.",
      };
    }
    const query = stable([
      project,
      bar,
      a.beat,
      a.absoluteTick,
      a.reviewDirty,
      a.soloTrack,
      a.expectedName,
      durationMs,
      a.retain === true,
      a.localOnly === true,
    ]);
    for (const [id, item] of this.pending) if (Date.now() - item.stamp >= 90000) this.pending.delete(id);
    if (a.action === "status") {
      const state = await this.driver("hear", a, signal, guard);
      if (state.status !== "observed" || !state.plan) return state;
      const plan = "hear_" + randomUUID();
      this.pending.clear();
      this.pending.set(plan, { stamp: Date.now(), query, status: structuredClone(state) });
      return { ...state, plan, expiresInSeconds: 90 };
    }
    const known = this.pending.get(String(a.plan));
    if (
      !known ||
      known.query !== query ||
      known.status.pid !== a.expectedPID ||
      !a.confirm ||
      !a.allowCapture ||
      !a.allowSystemPrompt
    )
      return problem(
        "hear_plan",
        "Use a new status on this MCP connection, with the same project, PID, bar and duration.",
      );
    if (
      (a.action === "listen" && !known.status.listenReady) ||
      (a.action === "audition" && (!known.status.auditionReady || !a.allowSound))
    )
      return problem(
        "hear_transport",
        "Check the requested playback mode against the project's current transport.",
      );
    this.pending.delete(String(a.plan));
    const r = await this.driver(
      "hear",
      { ...a, ...(a.localOnly ? { includeAudio: true } : {}), plan: known.status.plan },
      signal,
      guard,
    );
    const { _audio, _clips, _image, ...metadata } = r;
    if (r.status !== "verified" || a.action === "prepare") return metadata;
    try {
      const receipt = checkOutput(known.status, r, a);
      if (a.retain === true) {
        this.keep(receipt, String(_audio), r, a.localOnly === true);
        if (!a.localOnly && !deferSolo)
          this.evidence.capture(this.proof(receipt, a.project), Number(durationMs) > 12000 ? 0 : undefined);
      }
      if (a.localOnly === true)
        return {
          ...metadata,
          plan: a.plan,
          receipt,
          sourceVerified: true,
          audioOrigin: "logic_process_output",
          clientListeningConfirmed: false,
          retainedSeconds: 300,
          audioCount: 0,
          scope:
            "Only metadata returned. Use localFile with explicit local analysis permission or forget the retained take.",
        };
      if (Number(durationMs) > 12000) {
        const part = this.part({ project, receipt, confirm: true, includeAudio: true });
        insist(part.status === "verified", "Missing first part of a long take.");
        this.evidence.extend(receipt, 0, Number(part.frames), Number(part.sampleRate));
        return {
          ...part,
          plan: a.plan,
          method: r.method,
          interaction: r.interaction,
          observedStart: r.observedStart,
          requestedMuteDuringTap: r.requestedMuteDuringTap,
          playheadRestored: r.playheadRestored,
          tickRestored: r.tickRestored,
          reviewRequired: r.reviewRequired,
          transportTouched: r.transportTouched,
          scope:
            "First part only. Use readTake at nextFrame for PCM from this same uninterrupted capture. Full levels and source proof are in fullTake.",
        };
      }
      return {
        ...metadata,
        plan: a.plan,
        receipt,
        retainedSeconds: a.retain ? 300 : 0,
        sourceVerified: true,
        clientListeningConfirmed: false,
        audioCount: 1,
        audioOrigin: "logic_process_output",
        _audio,
      };
    } catch (e) {
      return {
        status: "uncertain",
        code: "hear_proof",
        message: String(e).slice(0, 300),
        audioCount: 0,
        interaction: r.interaction,
        playheadRestored: r.playheadRestored,
        retryWithoutInspection: false,
      };
    }
  }
}
