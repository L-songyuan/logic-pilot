import { randomUUID } from "node:crypto";
import type { Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { insist, sha, stable } from "./local.ts";

type SourcePlan = { stamp: number; query: string; status: Outcome };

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
      frames <= 1152000 &&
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
  private pending = new Map<string, SourcePlan>();
  private takes = new Map<string, { bytes: Buffer; meta: Args; timer: NodeJS.Timeout; until: number }>();
  private remove(key: string) {
    const t = this.takes.get(key);
    if (!t) return false;
    clearTimeout(t.timer);
    t.bytes.fill(0);
    this.takes.delete(key);
    return true;
  }
  private keep(receipt: string, wav: string, r: Outcome) {
    if (this.takes.size >= 4) this.remove(this.takes.keys().next().value!);
    this.remove(receipt);
    const timer = setTimeout(() => this.remove(receipt), 300000);
    timer.unref();
    const { project, pid, sha256, observedStart, frames, sampleRate, method, scene } = r;
    this.takes.set(receipt, {
      bytes: Buffer.from(wav, "base64"),
      until: Date.now() + 300000,
      timer,
      meta: {
        receipt,
        project,
        pid,
        sha256,
        observedStart,
        frames,
        sampleRate,
        method,
        scene,
        document: r.document,
        context: r.context,
        outputDevice: r.outputDevice,
        sourceLevels: r.sourceLevels,
        source: r.source,
        reviewRequired: r.reviewRequired,
      },
    });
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
  async analyze(op: string, a: Args, signal?: AbortSignal) {
    try {
      const input = { ...a };
      const sources: Args[] = [];
      if (a.receipt) {
        const item = this.take(a.receipt, a.project);
        input._wave = item.bytes.toString("base64");
        input._sha256 = item.meta.sha256;
        sources.push(item.meta);
      }
      if (a.otherReceipt) {
        const item = this.take(a.otherReceipt, a.project);
        input._otherWave = item.bytes.toString("base64");
        input._otherSHA = item.meta.sha256;
        sources.push(item.meta);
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
  comparison(a: Args) {
    const clips = a.clips as Args[];
    if (!clips?.some((t) => t.receipt)) return a;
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
      clips: items.map((t, i) => ({ ...clips[i], _wave: t.bytes.toString("base64"), _sha256: t.meta.sha256 })),
    };
  }
  private readonly driver: typeof native;
  constructor(driver: typeof native = native) {
    this.driver = driver;
  }
  async call(a: Args, signal?: AbortSignal, guard = false): Promise<Outcome> {
    const { project, bar, durationMs } = a;
    if (a.action === "forget") {
      const key = String(a.receipt);
      if (!a.confirm || this.takes.get(key)?.meta.project !== project)
        return problem("hear_receipt", "Choose an existing receipt for this project and confirm.");
      return {
        status: "verified",
        removed: this.remove(key),
        scope:
          "Only the server-side excerpt buffer was cleared. Audio already delivered to the client is outside this store.",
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
    const r = await this.driver("hear", { ...a, plan: known.status.plan }, signal, guard);
    const { _audio, _clips, _image, ...metadata } = r;
    if (r.status !== "verified" || a.action === "prepare") return metadata;
    try {
      const receipt = checkOutput(known.status, r, a);
      if (a.retain === true) this.keep(receipt, String(_audio), r);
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
