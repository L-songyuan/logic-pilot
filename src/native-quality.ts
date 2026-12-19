import { voiceKeys } from "./solo-proof.ts";
import type { Args } from "./catalog.ts";
import type { Outcome } from "./bridge.ts";
import { sha, stable } from "./local.ts";
import { type Score, describeTrack, tickFromBar } from "./score-format.ts";
import { audioEnd } from "./score-media.ts";
import { projectRange } from "./score-safety.ts";
import { pilotUnits } from "./direct-template.ts";
import { readMaps } from "./score-maps.ts";
import { lanes } from "./score-automation.ts";
import { returns, bus } from "./score-plugins.ts";
import { checkAnchors } from "./reference-check.ts";
import { windows } from "./workflow.ts";

export type ResponseKind = "midi" | "effect" | "automation";
export type ResponseProof = {
  routeInstance?: string;
  kind: ResponseKind;
  track: string;
  source: string;
  core: string;
  pid: number;
  device: number;
  time: number;
  edit: string;
  delta: number;
  drift: number;
};
export type SampleProof = {
  routeInstance?: string;
  restoredTo?: { project: string; core: string; payload: string };
  source: string;
  core: string;
  project: string;
  pid: number;
  device: number;
  receipt: string;
  at: Args;
  duration: number;
  solo?: string;
  controlled?: boolean;
  voiceKey?: string;
  clientAudio: boolean;
  time: number;
};
const rows = (x: unknown): Args[] => (Array.isArray(x) ? x : []);
export function sampleProof(meta: Args): SampleProof | undefined {
  return checkedSample(meta, false);
}
function checkedSample(meta: Args, restoredSolo: boolean): SampleProof | undefined {
  const c = meta.context as Args | undefined;
  const solo = c?.solo;
  if (
    !c ||
    typeof c.documentPath !== "string" ||
    !c.diskSHA256 ||
    !Array.isArray(solo) ||
    solo.length > 1 ||
    meta.method !== "audition" ||
    meta.source !== "logic_process_output" ||
    typeof c.dirty !== "boolean" ||
    c.dirty !== meta.editedAfter ||
    (c.dirty && (!restoredSolo || solo.length !== 1 || !c.soloTrack)) ||
    meta.playheadRestored !== true ||
    meta.reviewRequired ||
    !meta.observedStart ||
    (meta.sourceLevels as Args)?.silent !== false
  )
    return;
  const duration = Number(meta.frames) / Number(meta.sampleRate);
  if (!Number.isFinite(duration) || duration <= 0) return;
  return {
    routeInstance: typeof c.routeInstance === "string" ? c.routeInstance : undefined,
    source: c.documentPath,
    core: String(c.diskSHA256),
    project: String(meta.project),
    pid: Number(meta.pid),
    device: Number(meta.outputDevice),
    receipt: String(meta.receipt),
    at: meta.observedStart as Args,
    duration,
    solo: solo[0],
    clientAudio: !meta.localOnly,
    time: Date.now(),
  };
}
export class ProductionEvidence {
  private probes: ResponseProof[] = [];
  private audio: SampleProof[] = [];
  addResponse(proof: ResponseProof) {
    this.probes.push(proof);
    if (this.probes.length > 512) this.probes.shift();
  }
  capture(meta: Args, frames?: number) {
    const s = sampleProof(meta);
    if (s) {
      if (frames !== undefined) s.duration = Math.min(s.duration, frames / Number(meta.sampleRate));
      this.remove(s.receipt);
      this.audio.push(s);
      if (this.audio.length > 1024) this.audio.shift();
    }
  }
  controlledSolo(meta: Args, keys: Map<string, string>) {
    const c = meta.context as Args;
    if (
      !c ||
      !c.soloTrack ||
      !Array.isArray(c.solo) ||
      c.solo.length !== 1 ||
      meta.reviewRequired === true ||
      typeof c.dirty !== "boolean" ||
      c.dirty !== meta.editedAfter ||
      meta.localOnly
    )
      return false;
    // Accepted only by the private set-restoration callback. Preserve raw
    // dirty flags in the audio receipt; never promote a mix by this route.
    const s = checkedSample(meta, true);
    if (!s?.solo) return false;
    this.remove(s.receipt);
    this.audio.push({ ...s, controlled: true, voiceKey: keys.get(s.solo) });
    if (this.audio.length > 1024) this.audio.shift();
    return true;
  }
  extend(receipt: unknown, first: number, frames: number, rate: number) {
    const p = this.audio.find((t) => t.receipt === receipt);
    if (p && Math.round(p.duration * rate) >= first) p.duration = Math.max(p.duration, (first + frames) / rate);
  }
  // Keep only bounded proof metadata for a production session, never PCM.
  remove(receipt: unknown) {
    this.audio = this.audio.filter((r) => r.receipt !== receipt);
  }
  clear() {
    this.probes = [];
    this.audio = [];
  }
  // Only a completed, same-job probe can attest to a change of Logic's
  // window token. Never rewrite the original capture or extend its lifetime.
  restoreSolos(before: SampleProof, after: SampleProof, payload: string, m: Score) {
    if (
      !payload ||
      !before.project ||
      !after.project ||
      !before.routeInstance ||
      before.routeInstance !== after.routeInstance ||
      before.source.normalize("NFC") !== after.source.normalize("NFC") ||
      before.core !== after.core ||
      before.pid !== after.pid ||
      before.device !== after.device ||
      before.solo ||
      after.solo ||
      before.clientAudio ||
      after.clientAudio
    )
      return 0;
    const { audio } = this.forSource(before.source, before.core, before.pid, before.device, {
      project: before.project,
      clean: true,
      m,
      payload,
      routeInstance: before.routeInstance,
    });
    let carried = 0;
    for (const s of audio) {
      if (!s.controlled || !s.solo || s.routeInstance !== before.routeInstance) continue;
      s.restoredTo = { project: after.project, core: before.core, payload };
      carried++;
    }
    return carried;
  }
  forSource(
    source: string,
    core: string,
    pid: unknown,
    device: unknown,
    live?: { project: unknown; clean: boolean; m: Score; payload?: string; routeInstance?: string },
  ) {
    const valid = (x: SampleProof | ResponseProof) =>
      x.source.normalize("NFC") === source.normalize("NFC") &&
      x.core === core &&
      x.pid === pid &&
      x.device === device &&
      (!x.routeInstance || x.routeInstance === live?.routeInstance) &&
      Date.now() - x.time < 12 * 3600000;
    let checks: Map<string, string> | undefined;
    const audio = this.audio.filter((s) => {
      if (!s.controlled) return valid(s);
      if (!s.solo || !live?.clean || !valid({ ...s, core })) return false;
      if (s.restoredTo)
        return (
          s.restoredTo.project === live.project &&
          s.restoredTo.core === core &&
          s.restoredTo.payload === live.payload
        );
      if (s.project !== live.project) return false;
      if (s.core === core) return true;
      if (!s.voiceKey) return false;
      checks ??= voiceKeys(live.m);
      return s.voiceKey === checks.get(s.solo);
    });
    return { probes: this.probes.filter(valid), audio };
  }
}

export function startTick(m: Score, at: Args) {
  if (Number.isSafeInteger(at.absoluteTick) && Number(at.absoluteTick) >= 0) return Number(at.absoluteTick);
  if (Number(at.division ?? 1) !== 1 || Number(at.tick ?? 1) !== 1) return -1;
  try {
    return tickFromBar(Number(at.bar), Number(at.beat ?? 1), 0, readMaps(m).meters);
  } catch {
    return -1;
  }
}
export function clockSeconds(m: Score, tick: number) {
  const tempos = readMaps(m).tempos;
  let seconds = 0;
  for (const [i, t] of tempos.entries()) {
    if (tick <= t.tick) break;
    seconds += ((Math.min(tick, tempos[i + 1]?.tick ?? Infinity) - t.tick) * 60) / (960 * t.bpm);
  }
  return seconds;
}
// A whole-song claim needs continuous time coverage, including joins and
// release tails. Only PCM intervals returned to the client are counted.
export function listeningCoverage(m: Score, audio: SampleProof[], endTick: number) {
  const end = clockSeconds(m, endTick);
  const ranges = audio
    .filter((t) => !t.solo && t.clientAudio)
    .flatMap((t) => {
      const tick = startTick(m, t.at);
      if (tick < 0) return [];
      const start = clockSeconds(m, tick);
      return [{ start, end: Math.min(start + t.duration, end) }];
    })
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start);
  const gaps: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const r of ranges) {
    if (r.start > cursor + 0.002) gaps.push({ start: cursor, end: r.start });
    cursor = Math.max(cursor, r.end);
  }
  if (cursor + 0.002 < end) gaps.push({ start: cursor, end });
  return {
    complete: gaps.length === 0 && end > 0 && ranges.length > 0,
    seconds: end,
    windows: ranges.length,
    missingSeconds: gaps.reduce((s, r) => s + r.end - r.start, 0),
    gaps: gaps.slice(0, 32),
  };
}
export function nativeQuality(
  m: Score,
  a: Args,
  live?: Outcome,
  proofs: { probes: ResponseProof[]; audio: SampleProof[] } = { probes: [], audio: [] },
) {
  const range = projectRange(m);
  const issues: { code: string; track?: string; section?: number }[] = [];
  const warnings: { code: string; track?: string }[] = [];
  const add = (code: string, track?: string, section?: number) => issues.push({ code, track, section });
  const uses = rows(a.audioUses),
    voiceIds = new Set<string>(),
    aux = returns(m);
  const trackRead = rows(live?.trackMatches);
  let rendered = 0,
    disabled = 0,
    activeFx = 0,
    moving = 0,
    audioCount = 0;
  const processing = new Set<string>(),
    automated = new Set<string>();
  const instruments: Args[] = [];
  const tempos = readMaps(m).tempos;
  const ends = new Map<string, number>();
  for (const c of m.clips)
    if (c.audio) {
      try {
        ends.set(c.id, c.placement[13] & 2 ? c.start + c.placement.readUInt32LE(28) : audioEnd(m, c, tempos));
      } catch {
        add("check_audio_duration", c.track.id);
      }
    }
  const evidence = proofs.probes;
  const channels = [...m.tracks, ...aux.filter((t) => !m.tracks.some((x) => x.strip === t.strip))];
  try {
    channels.push(bus(m));
  } catch {
    add("output_missing");
  }
  if (pilotUnits(m).length) add("replace_pilot_processor");
  const repeated = new Map<string, string[]>();
  for (const t of channels) {
    const v = describeTrack(t);
    const clips = m.clips.filter((c) => c.track === t);
    const host = trackRead.find((x) => x.row === t.row && x.matched === true && x.name === t.name);
    const fx = v.plugins.filter((p) => Number(p.slot) >= 2 && !p.bypass);
    const id = t.id;
    let curves: ReturnType<typeof lanes> = [];
    try {
      curves = lanes(m.automation(t).p);
    } catch {
      if (clips.length) add("automation_unreadable", id);
    }
    const isFlat = (addr: string, val: number) =>
      curves.some(
        (c) =>
          c.address === addr &&
          c.points.length > 0 &&
          c.points[0].tick === 0 &&
          c.points.every((p) => p.value === val),
      );
    const muted = isFlat("0/9", 1) || isFlat("0/7", -144) || host?.mute === true || host?.power === false;
    if (host?.solo === true) add("solo_active", id);
    if (t.row && live && clips.length && (!host || typeof host.mute !== "boolean"))
      add("check_live_channel", id);
    const declared = uses.filter((u) => u.track === id);
    const use = declared[0];
    if (declared.length > 1) add("ambiguous_role", id);
    if (use?.role === "alternate" || use?.role === "reference") {
      if (!muted) add("mute_reference_or_alternate", id);
      if (t.kind === "instrument" && use.role === "reference") add("reference_requires_audio", id);
      continue;
    }
    if (t.kind === "instrument" && clips.some((c) => c.seq)) {
      const notes = clips.flatMap((c) => c.words ?? []).filter((w) => w.event.type === "note").length;
      if (!notes) continue;
      const synth = v.plugins.find((p) => p.slot === 1);
      const changed = evidence.some((p) => p.kind === "midi" && p.track === id);
      const isolated = proofs.audio.some((p) => p.solo === t.name);
      const placeholder = /^(谱\s*[·:：-]|占位|placeholder\b)/i.test(t.name);
      instruments.push({
        track: id,
        name: t.name,
        instrument: synth?.name,
        notes,
        muted,
        placeholder,
        isolated,
        changed,
      });
      if (!synth || synth.bypass !== false) add("check_instrument_slot", id);
      if (muted) {
        disabled++;
        add("muted_performance", id);
      }
      if (placeholder && !changed) add("placeholder_instrument", id);
      if (!changed && !isolated) add("verify_voice", id);
      if (!muted && synth?.bypass === false) voiceIds.add(id);
      if (synth) repeated.set(synth.digest, [...(repeated.get(synth.digest) ?? []), id]);
    } else if (t.kind === "audio" && clips.length) {
      audioCount++;
      const long =
        range.contentEnd > 0 &&
        clips.some(
          (c) =>
            c.audio &&
            c.audio.p.readUInt32LE(22) > 0 &&
            c.start <= range.contentEnd * 0.03 &&
            (ends.get(c.id) ?? 0) >= range.contentEnd * 0.8,
        );
      if (long) rendered++;
      if (!use) add("identify_audio_origin", id);
      else if (use.role === "vocal" || use.role === "recording") {
        if (use.authorized !== true) add("confirm_recording_source", id);
      } else if (use.role === "resample") {
        if (
          !m.tracks.some(
            (x) =>
              x.id === use.sourceTrack &&
              x.kind === "instrument" &&
              m.clips.some((c) => c.track === x && c.words?.length),
          )
        )
          add("link_editable_source", id);
        if (long) add("full_length_print", id);
      } else if (use.role === "sample") {
        if (long) add("full_length_print", id);
      } else add("identify_audio_origin", id);
      if (!muted) voiceIds.add(id);
    }
    if ((clips.length || t.kind === "output" || t.kind === "stack" || t.kind === "aux") && !muted) {
      activeFx += fx.length;
      if (fx.length) processing.add(id);
      const dynamic = curves.filter((l) => l.points.some((p) => p.value !== l.points[0].value));
      if (dynamic.length) {
        automated.add(id);
        moving += dynamic.length;
      }
    }
  }
  for (const use of uses)
    if (!m.tracks.some((t) => t.id === use.track)) add("stale_audio_role", String(use.track));
  for (const ids of repeated.values())
    if (ids.length >= 3) warnings.push({ code: "shared_instrument_setting", track: ids[0] });
  if (rendered >= 2) warnings.push({ code: "parallel_full_length_audio" });
  if (!instruments.some((i) => voiceIds.has(String(i.track)))) add("no_performing_instrument");
  if (!instruments.some((i) => i.changed === true && voiceIds.has(String(i.track)))) add("test_midi_response");
  if (activeFx === 0 && a.mixIntent !== "dry") add("check_effect_chain");
  if (activeFx && !evidence.some((p) => p.kind === "effect" && processing.has(p.track)))
    add("test_effect_response");
  if (moving && !evidence.some((p) => p.kind === "automation" && automated.has(p.track)))
    add("test_automation_response");
  const sections = windows(a);
  if (!sections.length || Number(sections.at(-1)?.toTick) < range.contentEnd) add("complete_section_map");
  const listening = listeningCoverage(
    m,
    proofs.audio,
    Math.max(Number(sections.at(-1)?.toTick ?? 0), range.requiredEnd),
  );
  if (!listening.complete) add("listen_remaining_ranges");
  const covered = new Set<string>();
  const coverage = sections.map((s, i) => {
    const from = Number(s.fromTick),
      to = Number(s.toTick);
    const heard = proofs.audio.find((p) => p.receipt === s.receipt && p.clientAudio && !p.solo);
    const tick = heard ? startTick(m, heard.at) : -1;
    if (!heard || tick < from || tick >= to) add("listen_in_logic", undefined, i + 1);
    if (s.result !== "accepted") add("section_review", undefined, i + 1);
    const expected = s.tracks as string[];
    const present = new Set<string>();
    const notes: (string | number)[][] = [];
    for (const c of m.clips) {
      if (!voiceIds.has(c.track.id)) continue;
      if (c.audio) {
        if (c.start < to && (ends.get(c.id) ?? 0) > from) present.add(c.track.id);
        continue;
      }
      if (c.trim || c.placement[13] & 2) {
        if (c.start < to && c.start + (c.placement[13] & 2 ? c.placement.readUInt32LE(28) : c.length!) > from)
          present.add(c.track.id);
      }
      for (const w of c.words ?? []) {
        const e = w.event,
          t = c.start + e.tick;
        if (e.type !== "note") continue;
        if (t < to && t + e.duration! > from) present.add(c.track.id);
        if (t >= from && t < to) notes.push([c.track.id, t, e.pitch!, e.duration!, e.velocity!, e.channel!]);
      }
    }
    for (const id of expected) {
      covered.add(id);
      if (!present.has(id)) add("missing_part", id, i + 1);
    }
    for (const id of present) if (!expected.includes(id)) add("unplanned_part", id, i + 1);
    const noteDigest = sha(stable(notes.sort()));
    if (notes.length > 0 && s.expectedNotes === undefined && s.noteDigest === undefined)
      add("reconcile_notes", undefined, i + 1);
    if (
      (s.expectedNotes !== undefined && s.expectedNotes !== notes.length) ||
      (s.noteDigest !== undefined && s.noteDigest !== noteDigest)
    )
      add("event_difference", undefined, i + 1);
    return {
      section: i + 1,
      fromTick: from,
      toTick: to,
      notes: notes.length,
      noteDigest,
      tracks: [...present],
      heardAt: tick >= 0 ? tick : undefined,
    };
  });
  for (const id of voiceIds) if (!covered.has(id)) add("uncovered_voice", id);
  const anchors = checkAnchors(m, rows(a.referenceNotes));
  if (anchors.unmatched) add("reference_mismatch");
  return {
    eligible: issues.length === 0,
    anchors,
    signals: {
      performances: instruments.length,
      controlledSolos: proofs.audio.filter((t) => t.controlled).length,
      soloPending: instruments.filter((i) => !i.changed && !i.isolated).length,
      mutedPerformances: disabled,
      audioTracks: audioCount,
      longAudio: rendered,
      effects: activeFx,
      movingLanes: moving,
      responses: evidence.length,
      sections: coverage.length,
    },
    issues,
    warnings,
    instruments,
    coverage,
    listening,
    scope:
      "Saved events and routing, current visible channel states, process excerpts and verified response trials. Audio roles and listening decisions are producer declarations. Counts refer to stored note starts.",
  };
}
