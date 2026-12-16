import type { Args } from "./catalog.ts";
import { insist, sha } from "./local.ts";
import { readSource, summarize } from "./midi.ts";
import { type Track, type Score, unique, effectName } from "./score-format.ts";
import { fields, slotOf } from "./score-plugins.ts";
import { suggestMix } from "./mix-suggestions.ts";
import { importPerformance } from "./score-events.ts";
import { lanes } from "./score-automation.ts";

const sameName = (x: string, y: string) =>
  !!x.trim() && x.trim().normalize("NFC") === y.trim().normalize("NFC");
function exactTrack(m: Score, name: string, id?: unknown) {
  return unique(
    m.tracks.filter((t) => (id ? t.id === id : sameName(t.name, name))),
    id ? "assigned channel" : "complete track name " + name,
  );
}
export async function mapPerformance(m: Score, path: string, bindings: Args[] = []) {
  const data = await readSource(path),
    meta = summarize(data, { limit: 0 });
  const list = (meta.tracks as Args[]).filter((x) => Number(x.notes) > 0);
  insist(list.length && list.length <= 48, "Choose an SMF with 1–48 note tracks.");
  const assigned = new Set(bindings.map((x) => x.trackIndex));
  insist(
    assigned.size === bindings.length && bindings.every((x) => list.some((t) => t.trackIndex === x.trackIndex)),
    "Choose unique SMF note tracks, counting the conductor.",
  );
  const edits: Args[] = [],
    report: Args[] = [],
    used = new Set<string>();
  const notes = list.filter((t) => !bindings.length || assigned.has(t.trackIndex));
  for (const smf of notes) {
    const trackIndex = Number(smf.trackIndex);
    const binding = bindings.find((x) => x.trackIndex === trackIndex);
    const automatic = binding ? undefined : exactTrack(m, String(smf.name));
    const c = binding
      ? unique(
          m.clips.filter((c) => c.id === binding.region),
          "assigned MIDI region",
        )
      : unique(
          m.clips.filter((c) => c.track === automatic && c.kind === "midi" && c.start === 0),
          "region at tick zero",
        );
    insist(
      c.words && c.trim === 0 && c.start === 0 && c.length && !(c.placement[13] & 2) && !used.has(c.id),
      "Only unique untrimmed, unlooped regions at tick zero may be synchronized.",
    );
    insist(
      binding || !c.words.length,
      "An existing performance requires explicit midiAssignments or a three-way merge.",
    );
    used.add(c.id);
    const words = await importPerformance(path, trackIndex);
    const end = words.reduce((v, w) => Math.max(v, w.event.tick + (w.event.duration ?? 1)), 1);
    if (end > c.length) edits.push({ op: "resize", region: c.id, length: end });
    edits.push({ op: "replace", region: c.id, midiPath: path, trackIndex });
    report.push({
      source: String(smf.name),
      trackIndex,
      destination: c.track.name,
      region: c.id,
      previousEvents: c.words.length,
      nextEvents: words.length,
      endTick: end,
    });
  }
  return {
    edits,
    report,
    sourcePPQ: meta.ppq,
    unassigned: list.filter((t) => !notes.includes(t)).map((t) => t.trackIndex),
    scope:
      "Full source-relative performance at 960 PPQ. Tempo, markers and meter remain the project's unless separately specified.",
  };
}
const clamp = (x: number, min: number, max: number) => Math.min(max, Math.max(min, x));
const round = (x: number) => Math.round(100 * x) / 100;
function staticGain(m: Score, t: Track, db: number, pan?: number): Args | undefined {
  const raw = t.strip.p[85];
  insist(raw > 0, "The saved fader is closed.");
  const absolute = clamp(40 * Math.log10(raw / 90) + db, -60, 6);
  const target = Math.round(90 * 10 ** (absolute / 40));
  const lane = lanes(m.automation(t).p);
  const changes: Args = {};
  if (raw !== target && !lane.some((l) => l.address === "0/7")) changes.volumeDb = round(absolute);
  if (pan && !lane.some((l) => l.address === "0/10"))
    changes.pan = clamp(Math.round(t.strip.p[89] - 64 + pan * 64), -64, 63);
  return Object.keys(changes).length ? { op: "mix", track: t.id, ...changes } : undefined;
}
export function fromTake(m: Score, proof: Args, digest: string, a: Args) {
  const context = proof.context as Args,
    levels = proof.sourceLevels as Args;
  insist(
    context?.diskSHA256 === digest && proof.source === "logic_process_output" && proof.project === a.project,
    "Use a receipt for this exact saved revision.",
  );
  const solo = context.solo as string[],
    full = solo.length === 0;
  insist(!context.dirty, "Saved faders cannot be compared to an already modified project.");
  const measured = Number(levels.integratedLUFS),
    peak = Number(levels.estimatedTruePeakDbTP);
  insist(
    Number.isFinite(measured) && Number.isFinite(peak) && a.targetLUFS !== undefined,
    "A gated loudness reading and a chosen listening target are required.",
  );
  const ceiling = Number(a.ceilingDbTP ?? -1);
  const change = round(clamp(Math.min(Number(a.targetLUFS) - measured, ceiling - peak), -3, 3));
  let edit;
  if (!full) {
    insist(solo.length === 1 && context.soloTrack, "Use a targeted, single-solo receipt.");
    edit = staticGain(m, exactTrack(m, solo[0]), change);
  }
  return {
    id: proof.receipt,
    origin: proof.source,
    solo,
    measuredLUFS: measured,
    peakDbTP: peak,
    trialGainDb: change,
    edits: edit ? [edit] : [],
    review: proof.reviewRequired === true,
    scope: full
      ? "Whole output excerpt. Recheck the full mix before changing mastering gain."
      : "Single solo plus routed returns. A bounded trial only. Listen again after reloading. Never infer a preference from LUFS.",
  };
}
export async function mapMix(m: Score, a: Args, style: string, signal?: AbortSignal) {
  const summary = await suggestMix(
    { source: a.mixSource, action: "suggest", style, intensity: a.intensity ?? 0.7 },
    signal,
  );
  insist(summary.status === "observed", String(summary.message ?? "No mix analysis available."));
  const edits: Args[] = [],
    skipped: Args[] = [],
    mapped: Args[] = [];
  const links = (a.mixAssignments ?? []) as Args[];
  const decisions = summary.decisions as Args[];
  insist(
    links.every((x) => decisions.some((d) => x.trackIndex === d.track)) &&
      new Set(links.map((x) => x.trackIndex)).size === links.length,
    "Select unique measured stem numbers.",
  );
  const used = new Set<string>();
  for (const d of decisions) {
    const binding = links.find((x) => x.trackIndex === d.track);
    if (links.length && !binding) {
      skipped.push({ track: d.track, reason: "not_assigned" });
      continue;
    }
    const t = exactTrack(m, String(d.name), binding?.track);
    insist(!used.has(t.id), "Each measured source needs a different channel.");
    used.add(t.id);
    const settings = d.settings as Args;
    const gain = staticGain(m, t, Number(settings.gainDb ?? 0), Number(settings.panOffset ?? 0));
    if (gain) edits.push(gain);
    const deferred = Object.keys(settings).filter((k) => !["track", "gainDb", "panOffset"].includes(k));
    if (settings.gainDb && gain?.volumeDb === undefined) deferred.push("gainDb");
    if (settings.panOffset && gain?.pan === undefined) deferred.push("panOffset");
    function apply(plugin: string, category: string, parameters: Map<number, number>) {
      const hits = t.plugins.filter((r) => effectName(r) === plugin);
      if (hits.length !== 1 || !parameters.size) return;
      const slot = slotOf(t, hits[0]);
      if (lanes(m.automation(t).p).some((x) => x.address.startsWith(slot + "/"))) return;
      const { values } = fields(hits[0]);
      const moves = [...parameters.entries()]
        .map(([index, value]) => ({ index, value, expected: values[index] }))
        .filter((x) => x.expected !== x.value);
      if (moves.length)
        edits.push({ op: "parameters", track: t.id, slot, expectedPluginDigest: sha(hits[0].p), moves });
      const i = deferred.indexOf(category);
      if (i >= 0) deferred.splice(i, 1);
    }
    if (settings.compressor) {
      const x = settings.compressor as Args;
      apply(
        "Compressor",
        "compressor",
        new Map([
          [0, Number(x.thresholdDb)],
          [1, Number(x.ratio)],
          [2, Number(x.attackMs)],
          [3, Number(x.releaseMs)],
        ]),
      );
    }
    const eq = new Map<number, number>();
    if (settings.highPassHz) {
      eq.set(0, 1);
      eq.set(1, Number(settings.highPassHz));
    }
    let peak = 8,
      all = true;
    for (const x of (settings.eq ?? []) as Args[]) {
      const band = x.kind === "highShelf" ? 24 : x.kind === "bell" ? peak : -1;
      if (band < 0 || peak > 20) {
        all = false;
        continue;
      }
      eq.set(band, 1);
      eq.set(band + 1, Number(x.hz));
      eq.set(band + 2, Number(x.gainDb));
      if (x.q) eq.set(band + 3, Number(x.q));
      if (x.kind === "bell") peak += 4;
    }
    if (eq.size) apply("Channel EQ", all ? "eq" : "", eq);
    if (
      settings.highPassHz &&
      edits.some(
        (x) =>
          x.track === t.id &&
          x.op === "parameters" &&
          (x.moves as Args[]).some((y) => y.index === 1 && y.value === settings.highPassHz),
      )
    )
      deferred.splice(deferred.indexOf("highPassHz"), 1);
    mapped.push({ source: d.track, track: t.id, name: t.name, reason: d.reason, deferred });
  }
  return {
    sourcePlan: summary.sourcePlan,
    style,
    mapped,
    edits,
    skipped,
    scope:
      "Measured offline stems. Applies static fader/pan and supported controls on identified existing inserts. Deferred settings require separate routing or review.",
  };
}
