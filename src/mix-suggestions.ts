import type { Args } from "./catalog.ts";
import { validate } from "./catalog.ts";
import { type Outcome, problem } from "./bridge.ts";
import { insist, folderPath, stable } from "./local.ts";
import { load, type Stem } from "./sync.ts";
import { baseLayout } from "./layout.ts";
import { mix } from "./mix.ts";

const clamp = (x: number, low: number, high: number) => Math.max(low, Math.min(high, x));
const rounded = (x: number) => Math.round(x * 100) / 100;
type TrackReport = {
  track: number;
  name: string;
  postFader: Args;
  spectrum: { lowSideEnergyRatio?: number; bands: { name: string; percent: number }[] };
};
const energy = (s: TrackReport, band: string) => s.spectrum.bands.find((b) => b.name === band)?.percent ?? 0;
export function proposeStrips(
  tracks: TrackReport[],
  stems: Stem[],
  style: string,
  overlaps: Args[],
  intensity: number,
  focus?: number,
) {
  const usable = tracks.filter(
    (t) => typeof t.postFader.integratedLUFS === "number" && Number(t.postFader.integratedLUFS) > -60,
  );
  insist(usable.length, "No usable non-silent stems in this time range.");
  const sorted = usable.map((t) => Number(t.postFader.integratedLUFS)).sort((a, b) => a - b);
  const median = (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
  const notes: Args[] = [],
    strips: Args[] = [];
  const keepCenter = ["vocals", "lead", "drums", "bass"];
  const ids = new Set(usable.map((t) => t.track));
  if (focus !== undefined) insist(ids.has(focus), "The focus track is not active in this window.");
  for (const t of usable) {
    const stem = stems[t.track - 1];
    const role = stem.role,
      level = Number(t.postFader.integratedLUFS);
    const primary = focus ? t.track === focus : ["lead", "vocals"].includes(role);
    const pad = ["pad", "strings"].includes(role);
    const reason: string[] = [];
    // Move relative balances gently toward the active median without trying
    // to make intentionally quiet or silent parts as loud as a lead.
    const bias = primary ? 1.6 : pad ? -1.4 : role === "bass" ? 0.35 : 0;
    const move = usable.length === 1 ? 0 : rounded(clamp((median - level) * 0.34 + bias, -3, 2.5) * intensity);
    const p: Args = { track: t.track };
    if (Math.abs(move) >= 0.1) {
      p.gainDb = move;
      reason.push("按有效分轨的响度中位数和声部位置微调");
    }
    const low = energy(t, "bass") + energy(t, "sub");
    if (!["bass", "drums", "audio"].includes(role) && low < 8 && energy(t, "sub") > 0.08) {
      p.highPassHz = role === "vocals" ? 55 : 42;
      reason.push("在低音能量占比较小的轨道上试切次低频");
    }
    if ((t.spectrum.lowSideEnergyRatio ?? 0) > 0.3 && low > 18) {
      p.widthPct = rounded(100 - 22 * intensity);
      reason.push("低频侧声道占比较高，试收窄声场");
    } else if (
      style === "open" &&
      pad &&
      Number(t.postFader.stereoCorrelation) > 0.2 &&
      Number(t.postFader.sideEnergyRatio) > 0.001
    ) {
      p.widthPct = rounded(100 + 10 * intensity);
      reason.push("轻微拓宽已有立体声铺底");
    }
    if (style === "open" && !keepCenter.includes(role) && usable.length > 1 && role !== "audio") {
      p.panOffset = rounded((t.track % 2 === 0 ? -0.12 : 0.12) * intensity);
      reason.push("给非中心声部留出左右空间");
    }
    if (Number(t.postFader.crestDb) > 12 && typeof t.postFader.rmsDbFS === "number") {
      p.compressor = {
        thresholdDb: rounded(clamp(Number(t.postFader.rmsDbFS) + 7, -44, -8)),
        ratio: rounded(1 + 0.95 * intensity),
        attackMs: role === "drums" ? 28 : 14,
        releaseMs: pad ? 200 : 110,
      };
      reason.push("峰均比较大，试用轻压缩并保留起音");
    }
    const eq: Args[] = [];
    if (style === "warm" && energy(t, "presence") + energy(t, "high") > 6) {
      eq.push({ kind: "highShelf", hz: 4200, gainDb: rounded(-1.3 * intensity) });
      reason.push("柔化已有高频成分");
    }
    const clash = overlaps.find((o) => {
      const pair = o.tracks as number[];
      return (
        !primary &&
        pair.includes(t.track) &&
        pair.some((j) => (focus ? j === focus : ["lead", "vocals"].includes(stems[j - 1]?.role))) &&
        Number(o.secondsTogether) >= 0.5 &&
        ["lowMid", "mid", "upperMid", "presence"].includes(String(o.band))
      );
    });
    if (clash && !["drums", "bass"].includes(role)) {
      const [lo, hi] = clash.rangeHz as number[];
      eq.push({ kind: "bell", hz: Math.round(Math.sqrt(lo * hi)), gainDb: rounded(-1.2 * intensity), q: 1 });
      reason.push("与主声部频段重叠，提出小幅让位供回听，尚未判定遮蔽");
    }
    if (eq.length) p.eq = eq;
    if (style === "open" && ["pad", "keys", "pluck", "lead", "strings"].includes(role)) {
      p.reverbSendDb = rounded((pad ? -20 : -25) + 20 * Math.log10(intensity));
      if (role === "pluck" || role === "lead") p.delaySendDb = rounded(-24 + 20 * Math.log10(intensity));
      reason.push("尝试短混响或回声返回");
    }
    notes.push({ track: t.track, name: stem.name, role, measuredLUFS: level, reason, settings: p });
    if (Object.keys(p).length > 1) strips.push(p);
  }
  return { tracks: strips, decisions: notes, median: rounded(median) };
}
function summary(r: Outcome) {
  return { plan: r.plan, recipe: r.recipe, output: r.output, master: r.master, checks: r.checks };
}

type WorkspaceReader = (args: Args, signal?: AbortSignal) => Promise<Outcome>;
export async function projectLevels(
  workspace: WorkspaceReader,
  directory: string,
  project: string,
  source: string,
  sourcePlan: string,
  stems: Stem[],
  strips: Args[],
  origins: { id: string; track: number }[],
  signal?: AbortSignal,
) {
  const check = await workspace({ action: "check", project, directory }, signal);
  const link = check.source as Args | undefined;
  insist(
    check.status === "observed" &&
      check.activeProject === project &&
      check.newSession === false &&
      !check.needsReview &&
      !(check.manualChanges as Args[])?.length &&
      !(check.blocked as string[])?.length &&
      !check.tempoChanged &&
      !check.meterChanged &&
      link?.path === source &&
      link?.plan === sourcePlan,
    "Use an unchanged, verified workspace bound to this exact timeline.",
  );
  const changes: Args[] = [];
  const mapped: Args[] = [];
  for (const strip of strips) {
    if (typeof strip.gainDb !== "number" || !strip.gainDb) continue;
    const stem = stems[Number(strip.track) - 1];
    const rows = (check.links as Args[]).filter((l) => l.name === stem.name && l.sourceClip);
    insist(
      rows.length === 1 && stems.filter((s) => s.name === stem.name).length === 1,
      "A gain has no unique named link to the original stem.",
    );
    insist(
      origins.some((clip) => clip.id === rows[0].sourceClip && clip.track === strip.track),
      "The linked source clip belongs to a different stem.",
    );
    const slot = rows[0],
      observed = (check.current as Args[]).find((t) => t.id === slot.id);
    insist(
      observed && typeof observed.volumeDb === "number" && observed.volumeDb > -96,
      "Check the linked fader first.",
    );
    const target = rounded(observed.volumeDb + strip.gainDb);
    insist(target >= -96 && target <= 6, "One gain would put the Logic fader out of range.");
    changes.push({ id: slot.id, field: "volumeDb", value: target });
    mapped.push({
      track: strip.track,
      id: slot.id,
      name: stem.name,
      fromDb: observed.volumeDb,
      deltaDb: strip.gainDb,
      toDb: target,
    });
  }
  if (!changes.length) return { available: false, reason: "no_gain_moves" };
  const request = { project, directory, changes };
  const preview = await workspace({ ...request, action: "preview" }, signal);
  insist(
    preview.status === "observed" && preview.allowed && preview.head === check.head && preview.plan,
    "The project or workspace changed. Review the links and faders.",
  );
  return {
    available: true,
    mapped,
    preview,
    request: { ...request, plan: preview.plan },
    applied: false,
    scope:
      "Optional relative fader changes only. This preview does not apply EQ, spatial effects, dynamics or mastering to Logic. Check and confirm via logic_workspace. Use its previewRestore before any rollback.",
  };
}
export async function suggestMix(a: Args, signal?: AbortSignal, session?: WorkspaceReader): Promise<Outcome> {
  try {
    const { style = "balanced", intensity = 0.7, focusTrack, action, master, project, workspace, ...input } = a;
    const root = await folderPath(input.source, true);
    const { p, plan } = await load(root, signal);
    // Control suggestions never contain audio. The caller can request the
    // standard, clearly labelled offline preview from a chosen recipe.
    const base = await mix({ ...input, action: "preview" }, signal);
    insist(
      base.status === "observed" && base.sourcePlan === plan,
      String(base.message ?? "The source revision changed."),
    );
    const target = {
      targetLUFS: -16,
      ceilingDbTP: -1.2,
      maxBoostDb: 6,
      maxReductionDb: 2,
      ...(master as Args),
    };
    const build = async (scale: number) => {
      const changes = proposeStrips(
        base.tracks as TrackReport[],
        p.tracks,
        String(style),
        base.overlaps as Args[],
        scale,
        focusTrack as number | undefined,
      );
      const recipe: Args = { ...input, action: "preview", master: target };
      if (changes.tracks.length) recipe.tracks = changes.tracks;
      const invalid = validate("logic_mix", recipe);
      insist(!invalid, invalid ?? "Invalid processing range.");
      const check = await mix(recipe, signal);
      insist(
        check.status === "observed" && check.sourcePlan === plan,
        "The candidate could not be measured on the same timeline.",
      );
      const meters = check.output as Args,
        limiter = check.master as Args;
      const flags: string[] = [];
      if (
        meters.silent !== false ||
        Number(meters.samplesAtOrAboveFullScale) !== 0 ||
        Number(meters.estimatedTruePeakDbTP) > target.ceilingDbTP
      )
        flags.push("peak_or_silence");
      if (Number(meters.stereoCorrelation) < 0.05) flags.push("check_phase");
      if (Number(limiter.limiterReductionDb) > 2 || Number(limiter.limitedPercent) > 8)
        flags.push("check_dynamics");
      if (limiter.withinHalfLU === false) flags.push("target_not_reached");
      return { scale, changes, check, flags };
    };
    let result = await build(Number(intensity));
    const trials = [{ intensity: result.scale, flags: result.flags, output: result.check.output }];
    if (result.flags.some((s) => s === "check_phase" || s === "check_dynamics") && Number(intensity) >= 0.4) {
      const softer = await build(rounded(Number(intensity) * 0.5));
      trials.push({ intensity: softer.scale, flags: softer.flags, output: softer.check.output });
      if (softer.flags.length < result.flags.length) result = softer;
    }
    insist(result.flags.indexOf("peak_or_silence") < 0, "No usable candidate.");
    const diff = stable((result.check.audition as Args).clips) !== stable((base.audition as Args).clips);
    const chosen = summary(result.check);
    let faderPreview: Args | undefined;
    if (workspace && project && session) {
      try {
        faderPreview = await projectLevels(
          session,
          String(workspace),
          String(project),
          root,
          plan,
          p.tracks,
          result.changes.tracks,
          (p.layout ?? baseLayout(p, 120)).clips,
          signal,
        );
      } catch (e) {
        faderPreview = { available: false, reason: String(e).slice(0, 300), applied: false };
      }
    }
    return {
      status: "observed",
      style,
      sourcePlan: plan,
      baseline: summary(base),
      candidate: chosen,
      decisions: result.changes.decisions,
      medianLUFS: result.changes.median,
      overlaps: base.overlaps,
      trials,
      faderPreview,
      checks: result.flags,
      measuredDifference: diff,
      applied: false,
      inLogic: false,
      scope:
        "An offline processing hypothesis and a separate baseline. Compare by listening. Use the selected recipe with logic_mix preview, or map only reviewed gain changes to existing tracks. Files, Logic and automation are unchanged.",
    };
  } catch (e) {
    return problem("mix_suggestion", String(e).slice(0, 360));
  }
}
