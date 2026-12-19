import { setTimeout as delay } from "node:timers/promises";
// One restricted mutation on the named master. A, B and restored A must all
// come from real Logic. The only exposed result is numerical response evidence.
import type { Args } from "./catalog.ts";
import { type Outcome } from "./bridge.ts";
import { alignTakes } from "./response-alignment.ts";
import { sampleProof, startTick, clockSeconds, type ResponseKind } from "./native-quality.ts";
import type { Hearing } from "./hearing.ts";
import { type Score, projectModel, describeTrack } from "./score-format.ts";
import { eventKey } from "./score-events.ts";
import { addressOf, lanes } from "./score-automation.ts";
import { selectTrack } from "./score-plugins.ts";
import { packageInfo } from "./score.ts";
import { insist, stable, sha } from "./local.ts";

type Driver = (op: string, a: Args, s?: AbortSignal) => Promise<Outcome>;
type Meter = { values: number[]; frames: number; rate: number; hash: string };

// Short-time energy in four bands per channel. Undo the transport WAV's
// protection gain. Compare changes to actual repeat-play variation.
export function features(bytes: Buffer, meta: Args): Meter {
  const rate = Number(meta.sampleRate),
    frames = Number(meta.frames);
  insist(frames > 0 && bytes.length === 44 + 4 * frames && sha(bytes) === meta.sha256, "Take has changed.");
  const gain = 10 ** (-Number(meta.gainDb) / 20) / 32768;
  insist(Number.isFinite(gain) && rate >= 8000, "Check source gain and rate.");
  const alpha = [160, 1050, 4100].map((f) => 1 - Math.exp((-2 * Math.PI * f) / rate));
  const values: number[] = [];
  const state = Array(6).fill(0);
  const block = Math.round(rate * 0.025);
  for (let i = 0; i + block <= frames; i += block) {
    const energy = Array(8).fill(0);
    for (let j = i; j < i + block; j++) {
      for (let channel = 0; channel < 2; channel++) {
        const x = bytes.readInt16LE(44 + 4 * j + 2 * channel) * gain;
        let prev = 0;
        for (let k = 0; k < 3; k++) {
          const p = k + 3 * channel;
          state[p] += (x - state[p]) * alpha[k];
          energy[k + 4 * channel] += (state[p] - prev) ** 2;
          prev = state[p];
        }
        energy[3 + 4 * channel] += (x - prev) ** 2;
      }
    }
    for (const x of energy) values.push(Math.sqrt(x / block));
  }
  return { values, frames, rate, hash: String(meta.sha256) };
}
export function response(a: Meter, b: Meter, c: Meter) {
  const distance = (x: Meter, y: Meter) => {
    insist(
      x.rate === y.rate && x.frames === y.frames && x.values.length === y.values.length && x.values.length > 0,
      "Use matching sample grids.",
    );
    let d = 0,
      p = 0;
    for (const [i, v] of x.values.entries()) {
      d += (v - y.values[i]) ** 2;
      p += v * v + y.values[i] ** 2;
    }
    insist(p > 1e-12, "Silent comparison.");
    return Math.sqrt((2 * d) / p);
  };
  const drift = distance(a, c),
    delta = Math.min(distance(a, b), distance(b, c));
  return { delta, drift, passed: drift <= 0.12 && delta > Math.max(0.012, drift * 3) };
}

type TrialTake = { bytes: Buffer; meta: Args };
export function compareTrial(takes: TrialTake[]) {
  insist(takes.length === 3, "Require baseline, changed and restored captures.");
  const assess = (x: TrialTake[]) =>
    response(...(x.map((r) => features(r.bytes, r.meta)) as [Meter, Meter, Meter]));
  const raw = assess(takes);
  const alignment = alignTakes(takes);
  if (!alignment.accepted || alignment.offsets.every((v) => v === 0)) return { ...raw, raw, alignment };
  const base = Math.min(...alignment.offsets);
  const cropped = takes.map(({ bytes, meta }, i) => {
    const start = 44 + 4 * (alignment.offsets[i] - base),
      size = 4 * alignment.commonFrames;
    const data = Buffer.concat([bytes.subarray(0, 44), bytes.subarray(start, start + size)]);
    data.writeUInt32LE(size + 36, 4);
    data.writeUInt32LE(size, 40);
    return { bytes: data, meta: { ...meta, frames: alignment.commonFrames, sha256: sha(data) } };
  });
  try {
    return { ...assess(cropped), raw, alignment };
  } finally {
    for (const t of cropped) t.bytes.fill(0);
  }
}
export function target(
  m: Score,
  edit: Args,
  start: number,
  durationMs: number,
): { kind: ResponseKind; track: string } {
  const inRange = (tick: number) =>
    tick >= start && (clockSeconds(m, tick) - clockSeconds(m, start)) * 1000 < durationMs;
  const valid: Record<string, string[]> = {
    patch: ["op", "region", "patches"],
    bypass: ["op", "track", "slot", "enabled", "expectedPluginDigest"],
    patchAutomation: [
      "op",
      "track",
      "parameter",
      "slot",
      "index",
      "laneDigest",
      "nodes",
      "expectedPluginDigest",
      "send",
    ],
  };
  insist(
    Object.hasOwn(valid, String(edit.op)) && Object.keys(edit).every((k) => valid[String(edit.op)].includes(k)),
    "Use only the fields of the single test operation.",
  );
  insist(start >= 0, "Choose a known musical start.");
  if (edit.op === "patch") {
    const c = m.clips.find((x) => x.id === edit.region);
    const changes = edit.patches as Args[],
      patch = changes?.[0],
      set = patch?.set as Args | undefined;
    const note = c?.words?.find((w, i) => eventKey(w, i) === patch?.key)?.event;
    insist(
      c &&
        c.trim === 0 &&
        note?.type === "note" &&
        inRange(c.start + note.tick) &&
        changes?.length === 1 &&
        !patch.remove &&
        set &&
        Object.keys(set).length === 1 &&
        Number.isInteger(set.pitch) &&
        note.pitch !== set.pitch,
      "Choose one existing note onset within the window and set only its pitch.",
    );
    return { kind: "midi", track: c.track.id };
  }
  const t = selectTrack(m, edit.track);
  if (edit.op === "bypass") {
    const fx = describeTrack(t).plugins.find((f) => f.slot === edit.slot);
    insist(
      fx &&
        Number(fx.slot) >= 2 &&
        fx.bypass === false &&
        edit.enabled === true &&
        fx.digest === edit.expectedPluginDigest,
      "Choose one enabled effect and its current digest.",
    );
    return { kind: "effect", track: t.id };
  }
  const nodes = edit.nodes as Args[],
    node = nodes?.[0];
  insist(
    edit.op === "patchAutomation" &&
      nodes?.length === 1 &&
      node.value !== undefined &&
      !node.remove &&
      !node.insert &&
      node.toTick === undefined &&
      inRange(Number(node.tick)),
    "Change the value of one existing automation node inside the listening interval.",
  );
  const lane = lanes(m.automation(t).p).find((l) => l.address === addressOf(edit));
  insist(
    lane &&
      lane.digest === edit.laneDigest &&
      lane.points.some((p) => p.tick === node.tick && p.value !== node.value),
    "Refresh this automation lane and choose a different value.",
  );
  return { kind: "automation", track: t.id };
}

export async function runProbe(
  a: Args,
  h: Hearing,
  call: Driver,
  signal?: AbortSignal,
  currentTask?: (project: unknown) => boolean,
  inspect: typeof packageInfo = packageInfo,
) {
  let recovery: unknown,
    staged: unknown,
    project = a.project,
    restored = false,
    swapped = false,
    started = false;
  let failure: Outcome | undefined;
  const takes: TrialTake[] = [];
  let phase = "preflight";
  let audioProcessRebound = false;
  let originalCore: unknown;
  let originalPayload: unknown;
  const eligible = (x: Outcome) => ["display", "journal", "none"].includes(String(x.autosaveState));
  const matches = (x: Outcome, core: unknown, payload: unknown) =>
    x.projectDataSHA256 === core && !!payload && x.payloadDigest === payload && eligible(x);
  const source = String(a.source),
    edit = (a.edits as Args[])[0];
  const requireResult = (r: Outcome, state = "verified") => {
    if (r.status !== state) {
      failure = r;
      throw Error(String(r.message ?? r.code ?? r.status));
    }
    return r;
  };
  const run = async (action: string, args: Args = {}, cleanup = false) =>
    requireResult(
      await call("master", { action, source, ...args }, cleanup ? undefined : signal),
      ["status", "preview", "restorePreview"].includes(action) ? "observed" : "verified",
    );
  try {
    const initial = await run("status");
    insist(
      !initial.pending &&
        !initial.recoveryRequired &&
        initial.digest === a.expectedDigest &&
        initial.master === source,
      "Start on a saved master with no pending changes.",
    );
    const file = await inspect(source, true, signal);
    insist(file.digest === initial.digest, "Refresh the saved master.");
    originalCore = file.projectDataSHA256;
    originalPayload = file.payloadDigest;
    insist(eligible(initial), "Review pending plug-in data or an unknown journal before the trial.");
    const m = projectModel(file.bytes);
    const at = {
      bar: a.bar,
      beat: a.beat ?? 1,
      ...(a.absoluteTick !== undefined ? { absoluteTick: a.absoluteTick } : {}),
    };
    const begin = startTick(m, at),
      kind = target(m, edit, begin, Number(a.durationMs));
    let plan = await run("preview", { expectedDigest: file.digest, edits: [edit] });
    insist(plan.candidateSHA256 !== file.projectDataSHA256, "The proposed test makes no change.");
    let device: unknown, identity: unknown, routeInstance: string | undefined;
    async function take(core: unknown) {
      const q = { project, ...at, durationMs: a.durationMs, localOnly: true, retain: true };
      async function ready() {
        const state = requireResult(await call("hear", { action: "status", ...q }, signal), "observed");
        const ctx = state.context as Args;
        insist(
          state.project === project &&
            state.source === "logic_process_output" &&
            ctx?.dirty === false &&
            ctx.diskSHA256 === core &&
            typeof ctx.documentPath === "string" &&
            ctx.documentPath.normalize("NFC") === source.normalize("NFC") &&
            Array.isArray(ctx.solo) &&
            !ctx.solo.length &&
            state.pid === a.expectedPID &&
            state.auditionReady === true &&
            Number(state.outputDevice) > 0 &&
            Number(state.audioProcess) > 0,
          "Use the saved full mix at the requested location.",
        );
        return state;
      }
      let status = await ready();
      const route = (status.context as Args).routeInstance;
      if (device === undefined) {
        device = status.outputDevice;
        identity = status.audioProcess;
        routeInstance = typeof route === "string" ? route : undefined;
      }
      insist(
        status.outputDevice === device && route === routeInstance,
        "Logic instance or output device changed.",
      );
      if (status.audioProcess !== identity) {
        // Object IDs can be reassigned after a controlled reload. Accept
        // only a stable replacement belonging to the same running process
        // and physical output. Never retry the actual recording.
        insist(
          routeInstance && swapped && (phase === "changed" || (phase === "restored" && restored)),
          "Cannot bind a new audio process without the original Logic instance and device.",
        );
        await delay(300, undefined, { signal });
        const fresh = await ready();
        insist(
          fresh.outputDevice === device &&
            (fresh.context as Args).routeInstance === routeInstance &&
            fresh.audioProcess === status.audioProcess &&
            fresh.scene &&
            fresh.scene === status.scene,
          "The audio process or route is still changing.",
        );
        identity = fresh.audioProcess;
        status = fresh;
        audioProcessRebound = true;
      }
      const out = requireResult(
        await call(
          "hear",
          {
            action: "audition",
            ...q,
            plan: status.plan,
            expectedPID: a.expectedPID,
            allowSound: true,
            allowCapture: true,
            allowSystemPrompt: true,
            confirm: true,
          },
          signal,
        ),
      );
      try {
        const take = h.signalForProbe(out.receipt, project);
        const proof = sampleProof(take.meta);
        insist(
          proof &&
            proof.core === core &&
            proof.pid === a.expectedPID &&
            proof.device === device &&
            proof.routeInstance === routeInstance &&
            proof.project === project &&
            take.meta.audioProcess === identity &&
            proof.source.normalize("NFC") === source.normalize("NFC") &&
            !proof.solo &&
            startTick(m, proof.at) === begin,
          "Use matching saved Logic captures.",
        );
        takes.push({ bytes: Buffer.from(take.bytes), meta: take.meta });
      } finally {
        if (out.receipt) await h.call({ action: "forget", project, receipt: out.receipt, confirm: true });
      }
    }
    started = true;
    phase = "baseline";
    await take(file.projectDataSHA256);
    const fresh = await run("status");
    insist(
      !fresh.pending && !fresh.recoveryRequired && matches(fresh, originalCore, originalPayload),
      "Check the saved master after baseline playback.",
    );
    if (fresh.digest !== file.digest) {
      const revised = await run("preview", { expectedDigest: fresh.digest, edits: [edit] });
      insist(revised.candidateSHA256 === plan.candidateSHA256, "The probe target changed.");
      plan = revised;
    }
    phase = "stage";
    async function exchange(p: Outcome, digest: unknown, expected: unknown, cleanup = false) {
      const draft = await run("stage", { plan: p.plan, confirm: true }, cleanup);
      staged = draft.revision;
      insist(draft.candidateSHA256 === expected && draft.digest === digest, "Staged content changed.");
      phase = cleanup ? "restoring" : "applying";
      const result = await run(
        "apply",
        { project, expectedDigest: digest, revision: staged, confirm: true },
        cleanup,
      );
      staged = undefined;
      insist(
        result.inLogic && result.project && result.projectDataSHA256 === expected,
        "Recheck the loaded version.",
      );
      project = result.project;
      return result;
    }
    const variant = await exchange(plan, fresh.digest, plan.candidateSHA256);
    swapped = true;
    recovery = (variant.recoveryPoints as Args[])?.[0]?.id;
    insist(recovery, "Locate the original checkpoint.");
    phase = "changed";
    try {
      await take(variant.projectDataSHA256);
    } finally {
      // A cancellation can still restore our *exact* variant. The normal
      // cooperation, path, dirty and version checks also run on this path.
      phase = "restore_preview";
      const now = await run("status", {}, true);
      insist(
        !now.pending && !now.recoveryRequired && matches(now, variant.projectDataSHA256, variant.payloadDigest),
        "Review live edits before restoring.",
      );
      const restore = await run("restorePreview", { restore: recovery, expectedDigest: now.digest }, true);
      const original = await exchange(restore, now.digest, file.projectDataSHA256, true);
      restored = matches(original, originalCore, originalPayload);
      insist(restored, "Verify the restored package.");
    }
    signal?.throwIfAborted();
    phase = "restored";
    await take(file.projectDataSHA256);
    const final = await run("status");
    insist(
      !final.pending && !final.recoveryRequired && matches(final, originalCore, originalPayload),
      "Review the restored master and current receipt.",
    );
    const result = compareTrial(takes);
    const first = sampleProof(takes[0].meta)!,
      last = sampleProof(takes[2].meta)!;
    signal?.throwIfAborted();
    insist(
      !currentTask || currentTask(project),
      "The active production task changed. Confirm the current window before another test.",
    );
    insist(
      !final.reattachPending && final.master === source,
      "Verify the original window before accepting the response.",
    );
    const continued =
      currentTask &&
      restored &&
      first.project === a.project &&
      last.project === project &&
      result.drift <= 0.12 &&
      file.payloadDigest
        ? h.evidence.restoreSolos(first, last, file.payloadDigest, m)
        : 0;
    if (result.passed)
      h.evidence.addResponse({
        ...kind,
        source,
        core: file.projectDataSHA256,
        pid: Number(a.expectedPID),
        device: Number(device),
        routeInstance,
        time: Date.now(),
        edit: sha(stable(edit)),
        delta: result.delta,
        drift: result.drift,
      });
    return {
      status: result.passed ? "verified" : "unverified",
      code: result.passed ? undefined : "inconclusive_response",
      project,
      restored,
      sourceVerified: true,
      probeKind: kind.kind,
      audioProcessRebound,
      continuedSolos: continued,
      track: kind.track,
      ...result,
      scope:
        "A/B/A response in a real Logic excerpt. Delta must exceed repeat drift. Artistic fidelity requires listening.",
    };
  } catch (e) {
    let draftReleased = false;
    if (
      staged &&
      !swapped &&
      !failure?.swapped &&
      !failure?.closeSent &&
      !failure?.recoveryRequired &&
      phase === "applying" &&
      failure?.status === "refused"
    ) {
      try {
        const cur = await call("master", { action: "status", source });
        if (cur.revision === staged && !cur.recoveryRequired && matches(cur, originalCore, originalPayload)) {
          const release = await call("master", {
            action: "discard",
            source,
            expectedDigest: cur.digest,
            revision: staged,
            confirm: true,
          });
          if (release.status === "verified") {
            draftReleased = true;
            staged = undefined;
          }
        }
      } catch {
        /* Expose the exact draft if cleanup is not safe. */
      }
    }
    return {
      phase,
      audioProcessRebound,
      draftReleased,
      status: started ? "partial" : "refused",
      code: started ? "probe_interrupted" : "probe_preflight",
      message: String(e).slice(0, 350),
      project,
      swapped: swapped || failure?.swapped === true,
      restored,
      recoveryRequired:
        failure?.recoveryRequired === true || (!restored && (swapped || failure?.swapped === true || !!staged)),
      recovery,
      staged,
      issue: failure?.code,
      cause: failure?.code,
      next: restored
        ? "Original restored. Recheck the audition window."
        : swapped || failure?.swapped || failure?.closeSent
          ? "Read master status and reconcile the recorded exchange. Preserve live edits."
          : staged
            ? "Check the retained trial draft."
            : "Original unchanged. Refresh the source before a new trial.",
      stopConfirmed: (failure?.details as Args)?.stopConfirmed,
      retryWithoutInspection: false,
    };
  } finally {
    for (const t of takes) t.bytes.fill(0);
  }
}
