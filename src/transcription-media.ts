import { randomInt } from "node:crypto";
import type { Args } from "./catalog.ts";
import { type Outcome, native } from "./bridge.ts";
import type { Hearing } from "./hearing.ts";
import { audioBuffers } from "./listening.ts";
import { digestFile, insist } from "./local.ts";
import { clockSeconds, sampleProof, startTick } from "./native-quality.ts";
import type { Score } from "./score-format.ts";

const extensions = [
  ".wav",
  ".wave",
  ".bwf",
  ".aif",
  ".aiff",
  ".aifc",
  ".caf",
  ".m4a",
  ".flac",
  ".mp3",
  ".aac",
  ".mp4",
  ".alac",
];
export async function audioHash(file: unknown, signal?: AbortSignal) {
  insist(typeof file === "string", "Provide an absolute local reference path.");
  return (await digestFile(file, extensions, 4 * 1024 ** 3, signal)).sha256;
}
export type Passage = {
  id: string;
  fromTick: number;
  toTick: number;
  referenceStart: number;
  seconds: number;
  weight: number;
};
export type AudioResult = {
  solo?: string;
  result: Outcome;
  origin: string;
  candidateHash: string;
  start: number;
  route?: string;
  preview?: { waves: string[]; candidate: "A" | "B"; listenAt: number; seconds: number; spreadLU: unknown };
};
export const tierLimit = { tone: 12, phrase: 30, section: 60, mix: 600 };
export type LiveTarget = {
  m: Score;
  path: string;
  pid: unknown;
  core: string;
  payload?: string;
  project: string;
};
export async function comparePassage(
  a: Args,
  p: Passage,
  ref: { referencePath: string; referenceDigest: string; alignmentMs: number },
  h: Hearing,
  live?: LiveTarget,
  signal?: AbortSignal,
  driver: typeof native = native,
): Promise<AudioResult> {
  const formal = a.action === "measure";
  const offset = Number(a.offset ?? 0),
    seconds = Number(a.seconds ?? p.seconds - offset);
  const tier = String(a.tier ?? "section") as keyof typeof tierLimit;
  insist(
    seconds >= 0.4 && seconds <= tierLimit[tier] && offset >= 0 && offset + seconds <= p.seconds + 1e-6,
    "Choose a window inside the planned section and tier limit.",
  );
  const referenceStart = p.referenceStart + offset;
  async function run(
    candidatePath: string,
    candidateStart: number,
    origin: string,
    candidateHash: string,
    gain: number,
    route?: string,
  ) {
    insist(
      candidateHash !== ref.referenceDigest,
      "Reference and candidate are identical. Supply independent audio.",
    );
    const result = await driver(
      "transcriptionAudio",
      {
        action: "compare",
        referencePath: ref.referencePath,
        candidatePath,
        referenceStart,
        candidateStart,
        seconds,
        candidateGainDb: gain,
        // Reserve at least the native pair player's minimum duration.
        alignmentMs: a.includeAudio
          ? Math.min(ref.alignmentMs, Math.max(0, Math.floor((seconds - 0.4) * 1000)))
          : ref.alignmentMs,
      },
      signal,
    );
    insist(
      result.status === "observed" && result.metrics,
      String(result.message ?? "Inspect both audio ranges."),
    );
    const answer: AudioResult = { result, origin, candidateHash, start: referenceStart, route };
    if (a.includeAudio) {
      const shift = Number((result.alignment as Args)?.offsetMs ?? 0) / 1000;
      const lag = (result.alignment as Args)?.accepted === true ? shift : 0;
      const usable = seconds - Math.abs(lag);
      const inputs = result.inputs as Args | undefined;
      const rates = Number(inputs?.referenceRate) + Number(inputs?.candidateRate);
      const span = Math.min(6, usable, rates > 0 ? (1728000 - 2) / rates : 6);
      const issue = (result.issues as Args[] | undefined)?.find((i) => Number.isFinite(i.at));
      const listenAt = Number(
        a.listenAt ?? Math.max(0, Math.min(usable - span, Number(issue?.at ?? 0) - span / 2)),
      );
      insist(
        listenAt >= 0 && usable - listenAt >= 0.4 - 1e-6,
        "Use a longer matched listening window or an earlier listenAt.",
      );
      const listen = await driver(
        "listen",
        {
          action: "preview",
          clips: [
            { path: ref.referencePath, start: referenceStart + listenAt + Math.max(0, -lag) },
            { path: candidatePath, start: candidateStart + listenAt + Math.max(0, lag) },
          ],
          seconds: Math.max(0.4, Math.min(span, usable - listenAt)),
          matchLoudness: true,
          includeAudio: true,
        },
        signal,
      );
      insist(
        listen.status === "observed" && listen.matched === true && listen.audioCount === 2,
        String(listen.message ?? "No matched non-silent pair. Choose another listening point."),
      );
      const waves = audioBuffers(listen).map((b) => b.toString("base64"));
      const flip = randomInt(2) === 1;
      if (flip) waves.reverse();
      answer.preview = {
        waves,
        candidate: flip ? "A" : "B",
        listenAt: listenAt + Math.max(0, -lag),
        seconds: Number(listen.seconds),
        spreadLU: listen.spreadLU,
      };
    }
    insist(
      (await audioHash(ref.referencePath, signal)) === ref.referenceDigest,
      "The reference changed while scoring.",
    );
    return answer;
  }
  if (a.candidatePath !== undefined) {
    insist(
      !formal && !a.receipt && !a.project && typeof a.candidatePath === "string",
      "External files are only for diagnostic spot checks.",
    );
    const hash = await audioHash(a.candidatePath, signal);
    const r = await run(a.candidatePath, Number(a.candidateStart ?? 0), "offline_file", hash, 0);
    insist((await audioHash(a.candidatePath, signal)) === hash, "The candidate file changed.");
    return r;
  }
  insist(
    live && a.receipt && a.allowFile === true && a.project === live.project && a.candidateStart === undefined,
    "Supply the attached project, retained receipt and allowFile=true for temporary local comparison.",
  );
  return h.withComparisonTake(a.receipt, live.project, async (path, meta) => {
    const context = meta.context as Args;
    const proof =
      sampleProof(meta) ??
      (!formal && tier === "tone" && context?.soloTrack
        ? h.evidence
            .forSource(live.path, live.core, live.pid, meta.outputDevice, {
              project: live.project,
              clean: true,
              m: live.m,
              payload: live.payload,
              routeInstance: context.routeInstance as string | undefined,
            })
            .audio.find((s) => s.controlled && s.receipt === a.receipt && s.solo)
        : undefined);
    insist(
      proof &&
        proof.project === live.project &&
        proof.pid === live.pid &&
        proof.core === live.core &&
        proof.source.normalize("NFC") === live.path.normalize("NFC") &&
        proof.clientAudio,
      "Use a clean, saved and retained Logic audition on the same document.",
    );
    if (formal || tier === "mix" || tier === "section")
      insist(
        !proof.solo && Array.isArray(context.solo) && context.solo.length === 0 && !context.soloTrack,
        "Use the restored full mix. A solo can only verify an isolated sound.",
      );
    if (tier === "tone") insist(proof.solo, "Use a unique solo for an instrument check.");
    const tick = startTick(live.m, proof.at);
    insist(tick >= 0, "Use a take with a known musical start.");
    const from = clockSeconds(live.m, p.fromTick),
      to = clockSeconds(live.m, p.toTick);
    const start = from + offset - clockSeconds(live.m, tick);
    insist(
      !formal || Math.abs(to - from - p.seconds) <= 0.04,
      "Reconcile the tempo map and the reference section length.",
    );
    insist(
      start >= -0.001 && start + seconds <= proof.duration + 0.001,
      "The receipt must cover this section. Capture a little extra at the boundaries.",
    );
    const route = JSON.stringify([proof.pid, proof.device, proof.routeInstance ?? meta.audioProcess]);
    const output = await run(
      path,
      Math.max(0, start),
      proof.solo ? "logic_process_solo" : "logic_process_output",
      String(meta.sha256),
      Number(meta.gainDb),
      route,
    );
    output.solo = proof.solo;
    return output;
  });
}
