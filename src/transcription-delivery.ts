import { native, problem, type Outcome } from "./bridge.ts";
import type { Args } from "./catalog.ts";
import { digestFile, insist, stable } from "./local.ts";

const suffixes = ".wav .wave .bwf .aif .aiff .aifc .caf .m4a .flac .mp3 .aac .mp4 .alac".split(" ");
const dimensions = ["timbre", "dynamics", "bass", "space", "master"];
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const round = (v: number) => Math.round(v * 10000) / 10000;
type Section = {
  id: string;
  fromTick: number;
  toTick: number;
  referenceStart: number;
  seconds: number;
  candidateStart: number;
};
type Window = Pick<Section, "referenceStart" | "candidateStart" | "seconds">;
type Issue = Args & { severity: number; blocking: boolean };
const scope =
  "Offline file check only. The receipt time and file do not establish the source project, actual Logic playback, or artistic approval. Times use the bounce clock. Tick locations are linear estimates within a planned section.";
const limits = {
  maxWindowSeconds: 600,
  maxTailSeconds: 10,
  maxTruePeakDbTP: 0,
  maxLevelDifferenceDb: 18,
  maxFinalSampleDbFS: -20,
  gapDb: 30,
  gapSeconds: 0.4,
};

function plan(value: unknown) {
  insist(Array.isArray(value) && value.length > 0 && value.length <= 256, "Provide the original section plan.");
  const sections: Section[] = [],
    windows: Window[] = [];
  let expectedSeconds = 0;
  const seen = new Set<string>();
  for (const s of value) {
    insist(
      typeof s?.id === "string" &&
        s.id.trim() &&
        !seen.has(s.id) &&
        Number.isSafeInteger(s.fromTick) &&
        Number.isSafeInteger(s.toTick) &&
        s.fromTick >= 0 &&
        s.toTick > s.fromTick &&
        (!sections.length || sections.at(-1)!.toTick === s.fromTick) &&
        finite(s.referenceStart) &&
        s.referenceStart >= 0 &&
        s.referenceStart <= 86400 &&
        finite(s.seconds) &&
        s.seconds >= 0.4 &&
        s.seconds <= limits.maxWindowSeconds,
      "Refresh the contiguous planned sections and their absolute reference times.",
    );
    seen.add(s.id);
    const candidateStart = expectedSeconds;
    sections.push({ ...s, candidateStart });
    // Merge adjacent excerpts so alignment and gain stay global wherever
    // possible. Never align across a jump in the reference timeline.
    const last = windows.at(-1);
    if (
      last &&
      Math.abs(last.referenceStart + last.seconds - s.referenceStart) < 1e-7 &&
      last.seconds + s.seconds <= limits.maxWindowSeconds
    )
      last.seconds += s.seconds;
    else windows.push({ referenceStart: s.referenceStart, candidateStart, seconds: s.seconds });
    expectedSeconds += s.seconds;
  }
  insist(expectedSeconds <= 86400, "Use a planned duration up to one day.");
  return { sections, windows, expectedSeconds };
}

export async function verifyDelivery(a: Args, signal?: AbortSignal, driver = native): Promise<Outcome> {
  const { bounceId, referencePath, referenceDigest, afterMs } = a;
  const base = {
    bounceId,
    sourceVerified: false,
    productionAccepted: false,
    fileVerified: false,
    retryWithoutInspection: false,
    scope,
  };
  const fail = (code: string, message: string) => ({ ...problem(code, message), ...base });
  try {
    signal?.throwIfAborted();
    const alignmentMs = a.alignmentMs ?? 40;
    insist(
      typeof bounceId === "string" &&
        bounceId.length > 0 &&
        bounceId.length <= 64 &&
        typeof referencePath === "string" &&
        typeof referenceDigest === "string" &&
        /^[0-9a-f]{64}$/.test(referenceDigest) &&
        finite(afterMs) &&
        Number.isSafeInteger(afterMs) &&
        afterMs >= 0 &&
        finite(alignmentMs) &&
        alignmentMs >= 0 &&
        alignmentMs <= 100,
      "Use a completed bounce, pinned reference and latest scoring time.",
    );
    const { sections, windows, expectedSeconds } = plan(a.sections);
    const poll = () => driver("bounce", { action: "status", bounceId }, signal);
    const receipt = await poll();
    const completed = (r: Outcome) =>
      r.status === "verified" &&
      r.phase === "completed" &&
      r.stable === true &&
      typeof r.bounceId === "string" &&
      r.bounceId.toLowerCase() === bounceId.toLowerCase();
    if (!completed(receipt)) {
      return {
        ...base,
        status: receipt.status === "refused" ? "refused" : "unverified",
        phase: receipt.phase,
        code: receipt.code ?? "delivery_pending",
        message: "Check this bounceId again or inspect its failure. Do not submit another bounce.",
      };
    }
    const { startedAtMs, path } = receipt;
    if (
      !finite(startedAtMs) ||
      !Number.isSafeInteger(startedAtMs) ||
      startedAtMs <= afterMs ||
      startedAtMs > Date.now()
    )
      return fail("delivery_stale", "Use a receipt started after the latest scoring pass.");
    const audio = receipt.audio as Args;
    const frames = audio?.frames,
      rate = audio?.sampleRate,
      channels = audio?.channels;
    insist(
      typeof path === "string" &&
        path === audio?.path &&
        finite(frames) &&
        Number.isSafeInteger(frames) &&
        frames > 0 &&
        finite(rate) &&
        Number.isSafeInteger(rate) &&
        rate >= 8000 &&
        rate <= 192000 &&
        (channels === 1 || channels === 2) &&
        finite(audio.duration) &&
        Math.abs(audio.duration * rate - frames) < 0.5,
      "Use a completed mono or stereo file at 8–192 kHz.",
    );
    const hash = (p: string) => digestFile(p, suffixes, 8 * 1024 ** 3, signal);
    if (path === referencePath) return fail("delivery_self", "The exported file is the reference.");
    const [ref, candidate] = await Promise.all([hash(referencePath), hash(path)]);
    if (ref.sha256 !== referenceDigest) return fail("delivery_reference", "The pinned reference changed.");
    if (candidate.sha256 === ref.sha256)
      return fail("delivery_self", "The exported file is identical to the reference.");
    if (candidate.size !== audio.fileBytes || candidate.size !== receipt.fileBytes)
      return fail("delivery_changed", "The export size differs from the receipt.");
    const duration = frames / rate,
      tailSeconds = duration - expectedSeconds;
    const details = {
      ...base,
      startedAtMs,
      path,
      candidateDigest: candidate.sha256,
      referenceDigest,
      expectedSeconds,
      duration,
      tailSeconds,
      frames,
      sampleRate: rate,
      channels,
      limits,
    };
    const issues: Issue[] = [];
    const add = (at: number, code: string, severity: number, blocking: boolean, extra: Args = {}) => {
      const s = sections.find((x) => at < x.candidateStart + x.seconds) ?? sections.at(-1)!;
      const fraction = Math.min(1, Math.max(0, (at - s.candidateStart) / s.seconds));
      issues.push({
        section: s.id,
        at: round(at),
        atTick: Math.round(s.fromTick + fraction * (s.toTick - s.fromTick)),
        tickEstimated: true,
        code,
        severity,
        blocking,
        ...extra,
      });
    };
    if (frames < Math.round(expectedSeconds * rate)) {
      add(duration, "short_export", 100, true, { missingFrames: Math.round(expectedSeconds * rate) - frames });
      return {
        ...details,
        status: "unverified",
        code: "delivery_length",
        issues,
        message: "Inspect the end locator and last planned phrase.",
      };
    }
    if (tailSeconds > limits.maxTailSeconds) {
      add(expectedSeconds, "long_tail", 90, true);
      return {
        ...details,
        status: "unverified",
        code: "delivery_length",
        issues,
        message: "Inspect the end locator and the unplanned tail.",
      };
    }
    const read = async (start: number, count: number, bins: number) => {
      signal?.throwIfAborted();
      // analyzeAudio truncates seconds to a frame index.
      const m = await driver(
        "audio",
        {
          action: "analyze",
          path,
          start: (start + 0.25) / rate,
          seconds: (count + 0.25) / rate,
          truePeak: true,
          bins,
        },
        signal,
      );
      insist(
        m.status === "observed" &&
          m.completeWindow === true &&
          m.path === path &&
          m.fileBytes === candidate.size &&
          m.frames === frames &&
          m.channels === channels &&
          m.sampleRate === rate &&
          finite(m.seconds) &&
          Math.round(m.seconds * rate) === count &&
          finite(m.start) &&
          Math.round(m.start * rate) === start &&
          typeof m.silent === "boolean" &&
          finite(m.samplesAtOrAboveFullScale) &&
          Number.isSafeInteger(m.samplesAtOrAboveFullScale) &&
          m.samplesAtOrAboveFullScale >= 0 &&
          (m.silent || (finite(m.estimatedTruePeakDbTP) && finite(m.samplePeakDbFS))),
        "Incomplete audio analysis. Check the same file before delivery.",
      );
      return m;
    };
    const meters: Args[] = [];
    let clips = 0,
      peak = -Infinity,
      active = false;
    const parts = Math.ceil(duration / limits.maxWindowSeconds);
    for (let i = 0; i < parts; i++) {
      const first = Math.round((i * frames) / parts),
        count = Math.round(((i + 1) * frames) / parts) - first;
      const m = await read(first, count, 500);
      const envelope = m.peakEnvelope;
      const peakIndex =
        Array.isArray(envelope) && envelope.length === 500 && envelope.every(finite)
          ? envelope.indexOf(Math.max(...envelope))
          : 0;
      // The peak envelope locates the largest sample, not necessarily the
      // largest intersample excursion. Expose the enclosing meter window.
      const at = (first + (count * peakIndex) / 500) / rate;
      const location = { approximatePeak: true, windowStart: m.start, windowSeconds: m.seconds };
      if (!m.silent) {
        active = true;
        peak = Math.max(peak, Number(m.estimatedTruePeakDbTP));
        if (!finite(m.integratedLUFS)) add(first / rate, "unmeasurable_loudness", 85, true);
        if (Number(m.estimatedTruePeakDbTP) > limits.maxTruePeakDbTP)
          add(at, "true_peak_over", 95, true, { ...location, dbTP: m.estimatedTruePeakDbTP });
      }
      clips += Number(m.samplesAtOrAboveFullScale);
      if (m.samplesAtOrAboveFullScale)
        add(at, "full_scale_samples", 100, true, { ...location, count: m.samplesAtOrAboveFullScale });
      meters.push({
        start: m.start,
        seconds: m.seconds,
        integratedLUFS: m.integratedLUFS,
        estimatedTruePeakDbTP: m.estimatedTruePeakDbTP,
        silent: m.silent,
      });
    }
    if (!active) add(0, "silent_export", 100, true);
    const end = await read(frames - 1, 1, 0);
    if (!end.silent && Number(end.samplePeakDbFS) > limits.maxFinalSampleDbFS)
      add((frames - 1) / rate, "abrupt_end", 90, true, { finalSampleDbFS: end.samplePeakDbFS });
    const checks = {
      integratedLUFS: parts === 1 ? meters[0].integratedLUFS : undefined,
      estimatedTruePeakDbTP: active ? peak : undefined,
      samplesAtOrAboveFullScale: clips,
      finalSampleDbFS: end.samplePeakDbFS,
      meters: meters.slice(0, 12),
      meterWindows: parts,
    };
    const totals = new Map<string, { score: number; confidence: number; seconds: number }>();
    const comparisons: Args[] = [];
    for (const w of windows) {
      signal?.throwIfAborted();
      const res = await driver(
        "transcriptionAudio",
        { action: "compare", referencePath, candidatePath: path, ...w, alignmentMs },
        signal,
      );
      if (res.status !== "observed") {
        add(w.candidateStart, "comparison_unavailable", 90, true, { cause: res.code });
        continue;
      }
      const input = res.inputs as Args;
      const alignment = res.alignment as Args;
      const measurements = res.measurements as Args;
      const metrics = res.metrics as Args;
      insist(
        input?.candidateRate === rate &&
          input.candidateChannels === channels &&
          finite(input.referenceRate) &&
          input.referenceRate > 0 &&
          finite(input.referenceStart) &&
          Math.abs(input.referenceStart - w.referenceStart) * input.referenceRate <= 0.501 &&
          finite(input.candidateStart) &&
          Math.abs(input.candidateStart - w.candidateStart) * rate <= 0.501 &&
          input.seconds === w.seconds &&
          (input.candidateGainDb === undefined || input.candidateGainDb === 0) &&
          typeof alignment?.accepted === "boolean" &&
          (alignment.accepted || alignment.offsetMs === 0) &&
          finite(alignment?.offsetMs) &&
          Math.abs(alignment.offsetMs) <= alignmentMs + 0.001 &&
          finite(alignment.commonSeconds) &&
          Math.abs(alignment.commonSeconds + Math.abs(alignment.offsetMs) / 1000 - w.seconds) <= 0.001 &&
          finite(measurements?.levelDeltaDb) &&
          metrics?.master &&
          metrics?.dynamics,
        "Incomplete comparison or wrong audio window.",
      );
      if (Math.abs(measurements.levelDeltaDb) > limits.maxLevelDifferenceDb)
        add(w.candidateStart, "large_level_difference", 90, true, { deltaDb: measurements.levelDeltaDb });
      const offset = alignment.offsetMs / 1000;
      for (const key of dimensions) {
        const m = metrics[key] as Args;
        if (!m) continue;
        insist(
          finite(m.score) &&
            m.score >= 0 &&
            m.score <= 100 &&
            finite(m.confidence) &&
            m.confidence >= 0 &&
            m.confidence <= 1,
          "Invalid comparison measurement.",
        );
        const x = totals.get(key) ?? { score: 0, confidence: 0, seconds: 0 };
        x.score += m.score * w.seconds;
        x.confidence += m.confidence * w.seconds;
        x.seconds += w.seconds;
        totals.set(key, x);
      }
      let gap: { at: number; end: number; delta: number } | undefined;
      const flush = () => {
        if (gap && gap.end - gap.at >= limits.gapSeconds - 1e-6)
          add(w.candidateStart + Math.max(0, gap.at + offset), "sustained_level_gap", 95, true, {
            deltaDb: gap.delta,
            seconds: round(gap.end - gap.at),
            referenceAt: round(w.referenceStart + gap.at),
          });
        gap = undefined;
      };
      for (const point of (res.timeline ?? []) as Args[]) {
        const { at, end, levelDeltaDb: delta } = point;
        if (!finite(delta) || Math.abs(delta) < limits.gapDb || !finite(at) || !finite(end)) {
          flush();
          continue;
        }
        if (gap && (Math.sign(delta) !== Math.sign(gap.delta) || Math.abs(at - gap.end) > 0.0001)) flush();
        if (!gap) gap = { at, end, delta };
        else {
          gap.end = end;
          if (Math.abs(delta) > Math.abs(gap.delta)) gap.delta = delta;
        }
      }
      flush();
      for (const x of (res.issues ?? []) as Args[]) {
        if (finite(x.at) && finite(x.severity) && x.severity >= 70 && dimensions.includes(String(x.dimension)))
          add(w.candidateStart + Math.max(0, x.at + offset), String(x.code), x.severity, false, {
            dimension: x.dimension,
            delta: x.delta,
            referenceAt: round(w.referenceStart + x.at),
          });
      }
      comparisons.push({
        ...w,
        offsetMs: alignment.offsetMs,
        alignmentAccepted: alignment.accepted,
        levelDeltaDb: measurements.levelDeltaDb,
      });
    }
    // Recheck the same immutable receipt and both inputs after every decoder
    // has closed. Never request another render, even on timeout or cancellation.
    const [refAfter, fileAfter] = await Promise.all([hash(referencePath), hash(path)]);
    const final = await poll();
    if (
      refAfter.sha256 !== referenceDigest ||
      fileAfter.sha256 !== candidate.sha256 ||
      !completed(final) ||
      final.path !== path ||
      final.startedAtMs !== startedAtMs ||
      stable(final.audio) !== stable(audio)
    )
      return fail("delivery_changed", "The reference, export or receipt changed during analysis.");
    const metrics = Object.fromEntries(
      [...totals].map(([k, v]) => [
        k,
        {
          score: round(v.score / v.seconds),
          confidence: Math.min(1, round(v.confidence / expectedSeconds)),
          seconds: v.seconds,
        },
      ]),
    );
    const fileVerified = !issues.some((x) => x.blocking) && comparisons.length === windows.length;
    issues.sort((a, b) => Number(b.blocking) - Number(a.blocking) || b.severity - a.severity);
    return {
      ...details,
      status: fileVerified ? "verified" : "unverified",
      code: fileVerified ? undefined : "delivery_review",
      fileVerified,
      checks,
      comparison: {
        metrics,
        windowCount: windows.length,
        completed: comparisons.length,
        windows: comparisons.slice(0, 12),
      },
      issues: issues.slice(0, 20),
      issueCount: issues.length,
      message: fileVerified
        ? "File checks completed. Review the musical differences separately."
        : "Inspect the indicated export positions before delivery.",
    };
  } catch (e) {
    return fail(signal?.aborted ? "cancelled" : "delivery_check", String(e).slice(0, 300));
  }
}
