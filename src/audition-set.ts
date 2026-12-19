import { readVoiceKeys } from "./solo-proof.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { fields, list, Tickets } from "./compact.ts";
import { type Args } from "./catalog.ts";
import { insist, stable, sha } from "./local.ts";

type Scene = {
  pid: number;
  project: string;
  document: string;
  hash: string;
  solos: string[];
  tracks: Args[];
  dirty: boolean;
  controls: string;
  editedKnown: boolean;
};
type Plan = {
  base: Scene;
  clips: Args[];
  proof: Args;
  retain: boolean;
  reviewDirty: boolean;
  switching: boolean;
};
type Call = (a: Args, signal?: AbortSignal, guard?: boolean, deferSolo?: boolean) => Promise<Outcome>;
function request(clip: Args, project: string, reviewDirty: boolean, retain: boolean): Args {
  return {
    project,
    reviewDirty,
    retain,
    ...fields(clip, "bar beat absoluteTick durationMs soloTrack expectedName"),
  };
}
function signature(r: Outcome) {
  return fields(r, "project pid audioProcess outputDevice originalTick position document scene");
}
function same(a: Scene, b: Scene, checkSolo = true) {
  return (
    a.project === b.project &&
    a.pid === b.pid &&
    a.document === b.document &&
    a.hash === b.hash &&
    (!checkSolo || stable(a.solos) === stable(b.solos))
  );
}
function targets(base: Scene, clip: Args) {
  if (!clip.soloTrack) return base.solos;
  const match = base.tracks.filter((t) => t.name === clip.expectedName);
  insist(
    match.length === 1 && match[0].track === clip.soloTrack,
    "Choose one exposed track by current ref and unique name.",
  );
  return [String(clip.soloTrack)];
}
export class AuditionSets {
  private driver: typeof native;
  private one: Call;
  private plans = new Tickets<Plan>("set", 90000);
  private anchor?: { identity: string; keys: Map<string, string>; at: number };
  private readonly promote?: (reports: Args[], keys: Map<string, string>) => number;
  invalidate() {
    this.anchor = undefined;
  }
  constructor(
    driver: typeof native,
    one: Call,
    promote?: (reports: Args[], keys: Map<string, string>) => number,
  ) {
    this.promote = promote;
    this.driver = driver;
    this.one = one;
  }
  clear() {
    this.plans.reset();
    this.invalidate();
  }
  private async scene(project: string, signal?: AbortSignal): Promise<Scene> {
    const s = await this.driver(
      "snapshot",
      { project, regions: true, mixer: false, limit: 5000 },
      signal,
      true,
    );
    const windows = list(s.windows),
      w = windows.find((x) => x.arrange);
    const t = s.transport as Args;
    const tracks = list(s.tracks);
    insist(
      !s.omittedTrackCount && !s.omittedRegionCount && Array.isArray(s.regions),
      "Incomplete snapshot for audition: " +
        String(s.renderedTracks ?? "?") +
        " tracks, " +
        String(s.renderedRegions ?? "?") +
        " regions. " +
        String(s.warnings ?? s.message ?? "Inspect complete visible lanes first."),
    );
    insist(
      s.status === "observed" &&
        s.project === project &&
        s.mode === "background" &&
        !s.inputBusy &&
        !s.hidden &&
        !s.temporaryProject &&
        !s.blockingWindow &&
        !s.omittedTrackCount &&
        !s.omittedRegionCount &&
        Array.isArray(s.regions) &&
        w?.document &&
        !windows.some((x) => x.modal || x.sheets) &&
        windows.filter((x) => x.arrange).length === 1 &&
        t?.play === false &&
        t.record === false &&
        !t.metronome &&
        !t.cycle &&
        tracks.length &&
        tracks.every((x) => x.track && typeof x.solo === "boolean" && !x.arm && !x.monitor),
      "Use one named, stopped project in background mode with visible controls and no active edit, live input, metronome or cycle.",
    );
    const solos = tracks.filter((x) => x.solo).map((x) => String(x.track));
    // Solo appends a localized mute suffix to other regions and Logic's AX
    // reference consequently changes. Compare their lane, geometry and base
    // label during the switch, and the exact native scene again after restore.
    const layout = list(s.regions).map((r) => ({
      ...fields(r, "track index kind start end lengthText selected"),
      name: String(r.name).replace(/(，已静音|, Muted)$/i, ""),
    }));
    const hash = sha(
      stable([
        w.window,
        tracks.map((x) => fields(x, "name track index selected arm monitor")),
        layout,
        fields(t, "position meter tempo key cycle metronome"),
      ]),
    );
    return {
      pid: Number(s.pid),
      document: String(w.document),
      project,
      hash,
      solos,
      dirty: w.edited === true,
      editedKnown: typeof w.edited === "boolean",
      controls: sha(
        stable(
          tracks.map((t) =>
            fields(t, "track name index selected mute solo arm monitor power pan volumeDb automation"),
          ),
        ),
      ),
      tracks,
    };
  }
  private async status(base: Scene, clip: Args, signal?: AbortSignal): Promise<Args> {
    const r = await this.driver(
      "hear",
      { action: "status", project: base.project, ...fields(clip, "bar beat absoluteTick durationMs") },
      signal,
      true,
    );
    insist(
      r.status === "observed" &&
        r.auditionReady &&
        r.pid === base.pid &&
        r.source === "logic_process_output" &&
        r.project === base.project &&
        r.scene,
      String(r.message ?? "Could not verify the original Logic source."),
    );
    return {
      ...signature(r),
      diskSHA256: (r.context as Args)?.diskSHA256,
      documentPath: (r.context as Args)?.documentPath,
    };
  }
  private async switchSolo(now: Scene, wanted: string[], signal?: AbortSignal) {
    const changes = now.tracks
      .filter((x) => wanted.includes(String(x.track)) !== x.solo)
      .map((x) => ({ field: "solo", track: x.track, expectedName: x.name, expected: x.solo, target: !x.solo }));
    insist(changes.length && changes.length <= 32, "Too many solo changes.");
    const a = { project: now.project, changes };
    const p = await this.driver("batch", { action: "preview", ...a }, signal, true);
    insist(p.status === "observed" && p.plan, String(p.message ?? "Solo preflight failed."));
    const r = await this.driver("batch", { ...a, action: "apply", plan: p.plan, confirm: true }, signal, true);
    insist(r.status === "verified", String(r.message ?? "Unverified solo. Check it before proceeding."));
  }
  async call(a: Args, signal?: AbortSignal): Promise<Outcome> {
    const project = String(a.project);
    let touched = false,
      restorable = false,
      restored = true;
    const delivered: string[] = [],
      reports: Args[] = [],
      retained: string[] = [];
    let original: Scene | undefined, interruption: Args | undefined;
    try {
      if (a.action === "planSet") {
        const clips = list(a.clips),
          base = await this.scene(project, signal);
        insist(
          clips.length >= 1 &&
            clips.length <= 6 &&
            clips.reduce((n, x) => n + Number(x.durationMs), 0) <= 30000,
          "Use 1–6 clips within 30 seconds.",
        );
        const switching = clips.map((x) => targets(base, x)).some((x) => stable(x) !== stable(base.solos));
        insist(!switching || base.solos.length < 32, "Reduce existing solos first.");
        const proof = await this.status(base, clips[0], signal);
        if (clips.some((c) => c.absoluteTick !== undefined))
          insist(Number(proof.originalTick) >= 0, "Tick precision unavailable.");
        const plan = this.plans.put({
          base,
          clips,
          proof,
          switching,
          reviewDirty: a.reviewDirty === true,
          retain: a.retain === true,
        });
        return {
          status: "observed",
          ...proof,
          plan,
          clips,
          initialSolo: base.solos,
          requiresSoloPermission: switching,
          retain: !!a.retain,
          expiresInSeconds: 90,
          scope:
            "Stereo Logic output. Without a solo target the original solo state is used. Sends and returns remain audible.",
        };
      }
      insist(
        a.action === "auditionSet" &&
          a.confirm &&
          a.allowCapture &&
          a.allowSound &&
          a.allowSystemPrompt &&
          a.includeAudio,
        "Confirm the approved playback and capture.",
      );
      const p = this.plans.get(a.plan, true),
        { base, clips } = p;
      original = base;
      insist(
        a.expectedPID === base.pid && project === base.project && (!p.switching || a.allowSolo === true),
        "Set, PID or solo authorization changed.",
      );
      let expectedDirty = base.dirty;
      const identity = sha(stable([base.hash, base.controls, p.proof]));
      const controlled =
        p.retain &&
        (!base.dirty || p.reviewDirty) &&
        base.editedKnown &&
        !base.solos.length &&
        p.switching &&
        clips.every((c) => c.soloTrack && c.expectedName) &&
        !!p.proof.diskSHA256 &&
        !!p.proof.documentPath;
      if (controlled && !base.dirty)
        this.anchor = { identity, keys: await readVoiceKeys(p.proof), at: Date.now() };
      if (!controlled || this.anchor?.identity !== identity || Date.now() - this.anchor.at > 3600000)
        this.invalidate();
      let owned = !!this.anchor;

      for (const clip of clips) {
        signal?.throwIfAborted();
        const now = await this.scene(project, signal);
        insist(
          same(base, now) &&
            now.dirty === expectedDirty &&
            stable(await this.status(base, clip, signal)) === stable(p.proof),
          "Source, layout, dirty flag, route, playhead or solo changed. Start with a fresh preview.",
        );
        if (now.controls !== base.controls || !now.editedKnown) owned = false;
        const desired = targets(base, clip),
          switching = stable(desired) !== stable(base.solos);
        let audition: Outcome;
        try {
          if (switching) {
            touched = true;
            restored = false;
            await this.switchSolo(now, desired, signal);
            restorable = true;
            const selected = await this.scene(project);
            insist(
              same(selected, { ...now, solos: desired }),
              "Solo or arrangement changed. Inspect the current project.",
            );
          }
          const q = request(clip, project, p.reviewDirty, p.retain);
          const s = await this.one({ ...q, action: "status" }, signal, true);
          insist(
            s.status === "observed" &&
              s.plan &&
              s.auditionReady &&
              s.pid === p.proof.pid &&
              s.document === p.proof.document &&
              s.outputDevice === p.proof.outputDevice &&
              s.audioProcess === p.proof.audioProcess &&
              s.originalTick === p.proof.originalTick &&
              stable(s.position) === stable(p.proof.position),
            String(s.message ?? "Clip preflight changed."),
          );
          touched = true;
          audition = await this.one(
            {
              ...q,
              action: "audition",
              plan: s.plan,
              expectedPID: a.expectedPID,
              confirm: true,
              allowSound: true,
              allowCapture: true,
              allowSystemPrompt: true,
              includeAudio: true,
            },
            signal,
            true,
            switching,
          );
          if (audition.status !== "verified")
            interruption = fields(
              audition,
              "status code message details stopConfirmed playheadRestored audioDiscarded",
            );
          if (audition.receipt && p.retain) retained.push(String(audition.receipt));
          insist(
            audition.status === "verified" &&
              audition.sourceVerified &&
              audition.playheadRestored &&
              typeof audition._audio === "string",
            String(audition.message ?? "Output check failed."),
          );
        } finally {
          if (restorable) {
            const owner = await this.scene(project);
            insist(
              same(owner, { ...base, solos: desired }),
              "Current solo is no longer ours; do not overwrite it.",
            );
            await this.switchSolo(owner, base.solos);
            insist(same(await this.scene(project), base), "The original solo state could not be confirmed.");
            restored = true;
            restorable = false;
          }
        }
        const end = await this.scene(project);
        insist(
          same(end, base) && stable(await this.status(base, clip)) === stable(p.proof),
          "Source changed or session controls were not restored.",
        );
        insist(
          end.dirty === expectedDirty ||
            (p.reviewDirty && end.dirty && (switching || reports.length + 1 === clips.length)),
          "Dirty flag changed. Inspect the project before requesting another clip.",
        );
        const ctx = audition.context as Args;
        if (
          !switching ||
          ctx.soloTrack !== clip.soloTrack ||
          ctx.diskSHA256 !== p.proof.diskSHA256 ||
          ctx.documentPath !== p.proof.documentPath ||
          !end.editedKnown ||
          end.controls !== base.controls ||
          audition.reviewRequired === true ||
          audition.editedAfter !== ctx.dirty ||
          (!end.dirty && expectedDirty)
        )
          owned = false;
        expectedDirty = end.dirty;
        reports.push({
          ...fields(
            audition,
            "receipt project document pid audioProcess outputDevice observedStart observedEnd source sha256 float32PlanarSHA256 frames channels sampleRate firstDeviceFrame endDeviceFrame gainDb playheadRestored tickRestored sourceVerified reviewRequired retainedSeconds",
          ),
          solo: (audition.context as Args).solo,
          soloTrack: clip.soloTrack,
          scene: audition.scene,
          editedAfter: end.dirty,
        });
        delivered.push(String(audition._audio));
        insist(
          delivered.reduce((n, x) => n + x.length, 0) < 15.5 * 1024 * 1024,
          "Set exceeds client audio budget at this sample rate.",
        );
      }
      if (!owned) this.invalidate();
      const controlledSolos = this.anchor && this.promote ? this.promote(reports, this.anchor.keys) : 0;
      // Only a positively observed dirty transition may carry forward.
      if (!expectedDirty || controlledSolos !== reports.length) this.invalidate();
      const soloPending = p.switching && p.retain ? reports.length - controlledSolos : 0;
      return {
        status: "verified",
        controlledSolos,
        soloPending,
        soloEvidence: controlledSolos ? "restored_pending_clean_master" : soloPending ? "review" : "ordinary",
        project,
        source: "logic_process_output",
        sourceVerified: true,
        clientListeningConfirmed: false,
        audioOrigin: "logic_process_output",
        audioCount: delivered.length,
        clips: reports,
        soloRestored: restored,
        playheadRestored: true,
        reviewRequired: reports.some((r) => r.reviewRequired || r.editedAfter !== base.dirty),
        _clips: delivered,
      };
    } catch (e) {
      this.invalidate();
      for (const receipt of retained) await this.one({ action: "forget", project, receipt, confirm: true });
      if (!touched) return problem("set_preflight", String(e));
      return {
        status: "partial",
        code: "set_interrupted",
        message: String(e),
        audioCount: 0,
        finished: reports.length,
        interruption,
        soloRestored: restored,
        originalSolo: original?.solos,
        reviewRequired: true,
        retryWithoutInspection: false,
      };
    }
  }
}
