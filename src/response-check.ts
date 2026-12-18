// One restricted mutation on the named master. A, B and restored A must all
// come from real Logic. The only exposed result is numerical response evidence.
import type { Args } from "./catalog.ts";
import { type Outcome } from "./bridge.ts";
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

export async function runProbe(a: Args, h: Hearing, call: Driver, signal?: AbortSignal) {
  let recovery: unknown,
    staged: unknown,
    project = a.project,
    restored = false,
    swapped = false,
    started = false;
  let failure: Outcome | undefined;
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
    const file = await packageInfo(source, true, signal);
    insist(file.digest === initial.digest, "Refresh the saved master.");
    const m = projectModel(file.bytes);
    const at = {
      bar: a.bar,
      beat: a.beat ?? 1,
      ...(a.absoluteTick !== undefined ? { absoluteTick: a.absoluteTick } : {}),
    };
    const begin = startTick(m, at),
      kind = target(m, edit, begin, Number(a.durationMs));
    const plan = await run("preview", { expectedDigest: file.digest, edits: [edit] });
    insist(plan.candidateSHA256 !== file.projectDataSHA256, "The proposed test makes no change.");
    let device: unknown, identity: unknown;
    async function take(core: unknown) {
      const q = { project, ...at, durationMs: a.durationMs, localOnly: true, retain: true };
      const status = requireResult(await call("hear", { action: "status", ...q }, signal), "observed");
      const ctx = status.context as Args;
      insist(
        ctx?.dirty === false &&
          ctx.diskSHA256 === core &&
          typeof ctx.documentPath === "string" &&
          ctx.documentPath.normalize("NFC") === source.normalize("NFC") &&
          Array.isArray(ctx.solo) &&
          !ctx.solo.length &&
          status.pid === a.expectedPID &&
          status.auditionReady === true,
        "Use the saved full mix at the requested location.",
      );
      if (device === undefined) {
        device = status.outputDevice;
        identity = status.audioProcess;
      }
      insist(
        status.outputDevice === device && status.audioProcess === identity,
        "Check the audio device and process.",
      );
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
            !proof.solo &&
            startTick(m, proof.at) === begin,
          "Use matching saved Logic captures.",
        );
        return features(take.bytes, take.meta);
      } finally {
        if (out.receipt) await h.call({ action: "forget", project, receipt: out.receipt, confirm: true });
      }
    }
    started = true;
    const before = await take(file.projectDataSHA256);
    async function exchange(p: Outcome, digest: unknown, expected: unknown, cleanup = false) {
      const draft = await run("stage", { plan: p.plan, confirm: true }, cleanup);
      staged = draft.revision;
      insist(draft.candidateSHA256 === expected && draft.digest === digest, "Staged content changed.");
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
    const variant = await exchange(plan, file.digest, plan.candidateSHA256);
    swapped = true;
    recovery = (variant.recoveryPoints as Args[])?.find((r) => r.digest === file.digest)?.id;
    insist(recovery, "Locate the original checkpoint.");
    let changed: Meter;
    try {
      changed = await take(variant.projectDataSHA256);
    } finally {
      // A cancellation can still restore our *exact* variant. The normal
      // cooperation, path, dirty and version checks also run on this path.
      const restore = await run("restorePreview", { restore: recovery, expectedDigest: variant.digest }, true);
      const original = await exchange(restore, variant.digest, file.projectDataSHA256, true);
      restored = original.digest === file.digest;
      insist(restored, "Verify the restored package.");
    }
    signal?.throwIfAborted();
    const after = await take(file.projectDataSHA256);
    const result = response(before, changed, after);
    if (result.passed)
      h.evidence.addResponse({
        ...kind,
        source,
        core: file.projectDataSHA256,
        pid: Number(a.expectedPID),
        device: Number(device),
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
      track: kind.track,
      ...result,
      scope:
        "A/B/A response in a real Logic excerpt. Delta must exceed repeat drift. Artistic fidelity requires listening.",
    };
  } catch (e) {
    return {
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
      stopConfirmed: (failure?.details as Args)?.stopConfirmed,
      retryWithoutInspection: false,
    };
  }
}
