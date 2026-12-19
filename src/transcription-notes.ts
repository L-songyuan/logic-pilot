import { createHash } from "node:crypto";
import type { Args } from "./catalog.ts";
import { insist, readLocal, sha, stable } from "./local.ts";
import { parseStrict } from "./midi.ts";
import { integer, timeLimit } from "./score-events.ts";
import type { Score } from "./score-format.ts";

type Note = {
  track: string;
  tick: number;
  pitch: number;
  duration?: number;
  velocity?: number;
  channel?: number;
  tolerance: number;
};
type Part = { id: string; name: string };
type ScoreData = { notes: Note[]; parts: Part[]; digest: string; ambiguous: number };
type Issue = {
  dimension: "pitch" | "rhythm" | "voices";
  code: string;
  atTick: number;
  severity: number;
  track: string;
  pitch: number;
  [key: string]: unknown;
};
const PPQ = 960;
const round = (x: number) => Math.round(x * 100) / 100;
const label = (x: unknown) => {
  insist(typeof x === "string" && x.trim() && x.length <= 300, "Use a track ID or unique track name.");
  return x.normalize("NFC");
};
const order = (a: Note, b: Note) =>
  a.tick - b.tick || a.pitch - b.pitch || a.track.localeCompare(b.track) || (a.channel ?? 0) - (b.channel ?? 0);

async function midi(path: unknown, tolerance: number, signal?: AbortSignal): Promise<ScoreData> {
  insist(typeof path === "string", "Supply an absolute local MIDI file.");
  const bytes = await readLocal(path, [".mid", ".midi"], 16 * 1024 * 1024, signal);
  signal?.throwIfAborted();
  const { tracks, header } = parseStrict(bytes);
  const tick = (n: number) => integer(Math.round((n * PPQ) / header.ticksPerBeat!));
  const notes: Note[] = [],
    parts: Part[] = [];
  let ambiguous = 0;
  for (const [i, track] of tracks.entries()) {
    signal?.throwIfAborted();
    const id = "midi:" + (i + 1);
    let name = "",
      at = 0;
    // FIFO for repeated pitches on one channel. Overlap makes release
    // assignment ambiguous, so it limits confidence in the rhythm score.
    const active = new Map<number, { head: number; queue: Note[] }>();
    for (const e of track) {
      at += e.deltaTime;
      if (e.type === "trackName") {
        try {
          name = new TextDecoder("utf8", { fatal: true }).decode(Buffer.from(e.text, "latin1"));
        } catch {
          name = e.text;
        }
        name = name.normalize("NFC").slice(0, 300);
      }
      if (e.type !== "noteOn" && e.type !== "noteOff") continue;
      const key = e.channel * 128 + e.noteNumber;
      const pending = active.get(key);
      if (e.type === "noteOn" && e.velocity > 0) {
        const n = {
          track: id,
          tick: tick(at),
          pitch: e.noteNumber,
          velocity: e.velocity,
          channel: e.channel + 1,
          tolerance,
        };
        if (pending) {
          pending.queue.push(n);
          ambiguous++;
        } else active.set(key, { head: 0, queue: [n] });
        notes.push(n);
      } else {
        insist(pending, "Unpaired MIDI note-off. Repair the file before comparison.");
        const n = pending.queue[pending.head++];
        n.duration = tick(at) - n.tick;
        insist(n.duration > 0, "A MIDI note is shorter than the 960 PPQ grid.");
        if (pending.head === pending.queue.length) active.delete(key);
      }
    }
    insist(!active.size, "Unclosed MIDI note. Repair the file before comparison.");
    parts.push({ id, name });
  }
  return { notes, parts, ambiguous, digest: sha(bytes) };
}

function project(m: Score, from: number, to: number, signal?: AbortSignal): ScoreData {
  const notes: Note[] = [];
  const parts = m.tracks
    .filter((t) => t.kind === "instrument")
    .map((t) => ({ id: t.id, name: t.name.normalize("NFC") }));
  const digest = createHash("sha256").update(m.format.header);
  for (const r of m.rs) digest.update(r.header).update(r.p);
  let inspected = 0;
  for (const c of m.clips) {
    if (c.kind !== "midi" || c.start >= to) continue;
    signal?.throwIfAborted();
    const loop = !!(c.placement[13] & 2),
      length = c.length ?? 0;
    const span = loop ? c.placement.readUInt32LE(28) : length;
    if (span > 0 && c.start + span <= from) continue;
    insist(
      c.words && !c.protected && !c.trim && length > 0 && span > 0,
      "Unsupported or trimmed MIDI region. Export the selected performance as MIDI.",
    );
    const stop = Math.min(to, c.start + span);
    for (
      let base = c.start + Math.max(0, Math.floor((from - c.start) / length)) * length;
      base < stop;
      base += length
    ) {
      inspected += c.words.length + 1;
      insist(inspected <= 2_000_000, "Use a shorter range for repeated regions.");
      for (const { event: e } of c.words) {
        if (e.type !== "note" || e.tick >= length) continue;
        const tick = base + e.tick;
        if (tick < from || tick >= stop) continue;
        insist(notes.length < 150000, "Use a shorter MIDI comparison window.");
        notes.push({
          track: c.track.id,
          tick,
          pitch: e.pitch!,
          duration: e.duration!,
          velocity: e.velocity!,
          channel: e.channel,
          tolerance: 0,
        });
      }
    }
  }
  return { notes, parts, digest: digest.digest("hex"), ambiguous: 0 };
}

function anchors(value: unknown, tolerance: number): ScoreData {
  insist(
    Array.isArray(value) && value.length > 0 && value.length <= 20000,
    "Supply 1–20000 independent anchors.",
  );
  const notes: Note[] = value
    .map((v: Args) => {
      insist(v && typeof v === "object", "Invalid note anchor.");
      return {
        track: label(v.track),
        tick: integer(v.tick),
        pitch: integer(v.pitch, 0, 127),
        duration: v.duration === undefined ? undefined : integer(v.duration, 1),
        velocity: v.velocity === undefined ? undefined : integer(v.velocity, 1, 127),
        channel: v.channel === undefined ? undefined : integer(v.channel, 1, 16),
        tolerance: v.tolerance === undefined ? tolerance : integer(v.tolerance, 0, PPQ),
      };
    })
    .sort(order);
  const parts = [...new Set(notes.map((n) => n.track))].map((id) => ({ id, name: id }));
  insist(parts.length <= 512, "Use at most 512 reference voices.");
  return { notes, parts, digest: sha(stable(notes)), ambiguous: 0 };
}

function mapping(value: unknown, r: Part[], c: Part[], isAnchors: boolean) {
  const map = new Map<string, string>(),
    used = new Set<string>();
  const resolve = (parts: Part[], id: string) => {
    const direct = parts.find((p) => p.id === id);
    if (direct) return direct.id;
    const names = parts.filter((p) => p.name === id);
    if (names.length === 1) return names[0].id;
  };
  if (value !== undefined) {
    insist(Array.isArray(value) && value.length <= 512, "Use up to 512 track pairs.");
    for (const v of value) {
      const a = resolve(r, label(v?.reference)),
        b = resolve(c, label(v?.candidate));
      insist(a && b && !map.has(a) && !used.has(b), "Choose one-to-one track IDs or unique names in trackMap.");
      map.set(a, b);
      used.add(b);
    }
  }
  for (const p of r) {
    if (map.has(p.id)) continue;
    const id = isAnchors
      ? resolve(c, p.id)
      : p.name
        ? r.filter((q) => q.name === p.name).length === 1
          ? resolve(c, p.name)
          : undefined
        : c.find((q) => q.id === p.id && !q.name)?.id;
    if (id && !used.has(id)) {
      map.set(p.id, id);
      used.add(id);
    }
  }
  return map;
}

// Intervals sorted by earliest right endpoint take the earliest remaining
// point. The successor table avoids rescanning dense runs of unisons.
// This maximizes the number of in-window pairs even for mixed tolerances.
function pair(ref: Note[], candidate: Note[], key: (n: Note, isRef: boolean) => string) {
  const groups = new Map<string, Note[]>();
  for (const n of candidate) {
    const id = key(n, false),
      group = groups.get(id);
    if (group) group.push(n);
    else groups.set(id, [n]);
  }
  const next = new Map<Note[], Int32Array>();
  const matches = new Map<Note, Note>();
  for (const n of ref) {
    const group = groups.get(key(n, true));
    if (!group) continue;
    let lo = 0,
      hi = group.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (group[mid].tick < n.tick - n.tolerance) lo = mid + 1;
      else hi = mid;
    }
    let cursor = next.get(group);
    if (!cursor) {
      cursor = Int32Array.from({ length: group.length + 1 }, (_, i) => i);
      next.set(group, cursor);
    }
    let i = lo;
    while (cursor[i] !== i) {
      cursor[i] = cursor[cursor[i]];
      i = cursor[i];
    }
    if (i < group.length && group[i].tick <= n.tick + n.tolerance) {
      matches.set(n, group[i]);
      cursor[i] = i + 1;
    }
  }
  // If a surplus early attack took the place of an exact attack, exchange
  // only with an unused attack. No reference or candidate is consumed twice.
  if (matches.size < candidate.length && matches.size) {
    const used = new Set(matches.values()),
      free = new Map<string, Note[]>();
    for (const c of candidate)
      if (!used.has(c)) {
        const id = key(c, false) + ":" + c.tick,
          group = free.get(id);
        if (group) group.push(c);
        else free.set(id, [c]);
      }
    for (const [n, c] of matches)
      if (n.tick !== c.tick) {
        const better = free.get(key(n, true) + ":" + n.tick)?.pop();
        if (better) matches.set(n, better);
      }
  }
  return matches;
}

export async function transcriptionNotes(a: Args, m?: Score, signal?: AbortSignal): Promise<Args> {
  signal?.throwIfAborted();
  const tolerance = integer(a.tolerance ?? 48, 0, PPQ),
    fromTick = integer(a.fromTick ?? 0),
    toTick = integer(a.toTick ?? timeLimit + 1, fromTick + 1, timeLimit + 1);
  insist(!(m && a.midiPath !== undefined), "Use a saved score or candidate MIDI, not both.");
  insist(!(a.anchors !== undefined && a.referenceMidi !== undefined), "Use a single independent reference.");
  insist(
    a.completeReference === undefined || typeof a.completeReference === "boolean",
    "Invalid reference scope.",
  );
  if (a.referenceMidi !== undefined)
    insist(a.referenceMidi !== a.midiPath, "Cannot compare a MIDI file to itself.");
  const candidate = m ? project(m, fromTick, toTick, signal) : await midi(a.midiPath, 0, signal);
  const reference =
    a.referenceMidi !== undefined
      ? await midi(a.referenceMidi, tolerance, signal)
      : a.anchors !== undefined
        ? anchors(a.anchors, tolerance)
        : undefined;
  insist(
    !reference || candidate.digest !== reference.digest,
    "Reference and candidate contain identical data. Use an independent reference.",
  );
  const completeReference = !!reference && (a.completeReference ?? a.referenceMidi !== undefined);
  const referenceKind = a.referenceMidi !== undefined ? "midi" : reference ? "anchors" : "none";
  const referenceDigest = reference?.digest;
  const comparisonDigest = sha(
    stable([
      "notes-1",
      referenceKind,
      referenceDigest,
      completeReference,
      fromTick,
      toTick,
      tolerance,
      a.trackMap ?? [],
    ]),
  );
  const inRange = (n: Note) => n.tick >= fromTick && n.tick < toTick;
  const ref = (reference?.notes ?? [])
    .filter(inRange)
    .sort((a, b) => a.tick + a.tolerance - b.tick - b.tolerance || order(a, b));
  const cand = candidate.notes.filter(inRange).sort(order);
  const mapped = mapping(a.trackMap, reference?.parts ?? [], candidate.parts, referenceKind === "anchors");
  const summary = {
    referenceKind,
    candidateKind: m ? "project" : "midi",
    referenceDigest,
    candidateDigest: candidate.digest,
    comparisonDigest,
    completeReference,
    fromTick,
    toTick,
    tolerance,
    referenceNotes: ref.length,
    candidateNotes: cand.length,
    referenceTracks: new Set(ref.map((n) => n.track)).size,
    candidateTracks: new Set(cand.map((n) => n.track)).size,
    ambiguousPairs: (reference?.ambiguous ?? 0) + candidate.ambiguous,
  };
  const scope =
    "960 ticks per quarter. Onsets in [fromTick,toTick). MIDI IDs start at midi:1 including conductor. Map by unique name or trackMap to MIDI IDs / Logic track UUIDs. Written notes only; no pedal, bends, routing or audibility inference.";
  // Judge density against the whole independent reference, not the current
  // slice. A single sustained note or a rest inside a detailed score is valid.
  const supportOf = (notes: Note[]) =>
    Math.min(1, Math.sqrt(notes.length / 12), Math.sqrt(new Set(notes.map((n) => n.tick)).size / 10));
  const globalSupport = reference && completeReference ? supportOf(reference.notes) : 0;
  const noOnsets = !ref.length && !cand.length;
  if (!reference || (!ref.length && (!completeReference || (noOnsets && globalSupport < 0.6))))
    return {
      summary: { ...summary, unchecked: cand.length },
      metrics: {},
      issues: [],
      scope,
      tracks: candidate.parts.slice(0, 24),
      reason: !reference ? "missing_reference" : "empty_reference_window",
    };
  signal?.throwIfAborted();
  // Pitch and onset are checked independently of instrumentation. Voice credit
  // additionally requires the corresponding track and any specified channel.
  const voiced = new Map<Note, Note>();
  const assigned = new Set<Note>();
  for (const exactChannel of [true, false]) {
    const subset = ref.filter((n) => mapped.has(n.track) && (n.channel !== undefined) === exactChannel);
    if (!subset.length) continue;
    const pairs = pair(
      subset,
      cand.filter((n) => !assigned.has(n)),
      (n, isRef) =>
        JSON.stringify([isRef ? mapped.get(n.track) : n.track, n.pitch, exactChannel ? n.channel : 0]),
    );
    for (const [r, c] of pairs) {
      voiced.set(r, c);
      assigned.add(c);
    }
  }
  const byPitch = (n: Note) => String(n.pitch);
  let pitch = pair(ref, cand, byPitch);
  // For unisons, keep each duration and velocity with its named voice whenever
  // doing so preserves the maximum number of pitch matches.
  if (voiced.size && [...voiced].some(([n, c]) => pitch.get(n) !== c)) {
    const other = pair(
      ref.filter((n) => !voiced.has(n)),
      cand.filter((n) => !assigned.has(n)),
      byPitch,
    );
    if (other.size + voiced.size === pitch.size) pitch = new Map([...voiced, ...other]);
  }
  const used = new Set(pitch.values());
  const residual = pair(
    ref.filter((n) => !pitch.has(n)),
    cand.filter((n) => !used.has(n)),
    () => "",
  );
  const matched = pitch.size,
    missing = ref.length - matched,
    unmatched = cand.length - matched;
  const denominator = completeReference ? (ref.length + cand.length) / 2 : ref.length;
  const fraction = (amount: number) => (noOnsets ? 1 : amount / denominator);
  const spans = new Map<
    number,
    { fromTick: number; toTick: number; missing: number; extra: number; misplaced: number; timing: number }
  >();
  const span = (n: Note) => {
    const t = fromTick + Math.floor((n.tick - fromTick) / (PPQ * 4)) * PPQ * 4;
    let x = spans.get(t);
    if (!x) {
      x = { fromTick: t, toTick: Math.min(t + PPQ * 4, toTick), missing: 0, extra: 0, misplaced: 0, timing: 0 };
      spans.set(t, x);
    }
    return x;
  };
  const issues: Issue[] = [];
  let issueCount = 0;
  const issue = (n: Note, dimension: Issue["dimension"], code: string, severity: number, detail: Args = {}) => {
    issueCount++;
    const item = { dimension, code, atTick: n.tick, track: n.track, pitch: n.pitch, severity, ...detail };
    // Keep bounded diagnostics, including the strongest issue even if late.
    if (issues.length < 24 || severity > issues[issues.length - 1].severity) {
      issues.push(item);
      issues.sort((a, b) => b.severity - a.severity || a.atTick - b.atTick);
      if (issues.length > 24) issues.pop();
    }
  };
  const counts = new Map<string, { expected: number; matched: number; first: Note }>();
  const actual = new Map<string, number>();
  for (const c of cand) actual.set(c.track, (actual.get(c.track) ?? 0) + 1);
  const clusters = new Map<number, { pitches: Set<number>; matched: number; total: number }>();
  let expressive = 0,
    offset = 0,
    durations = 0,
    velocities = 0,
    late = 0,
    early = 0;
  for (const n of ref) {
    const voice = counts.get(n.track) ?? { expected: 0, matched: 0, first: n };
    counts.set(n.track, voice);
    voice.expected++;
    if (voiced.has(n)) voice.matched++;
    const x = pitch.get(n),
      c = x ?? residual.get(n);
    const chord = clusters.get(n.tick) ?? { pitches: new Set<number>(), matched: 0, total: 0 };
    clusters.set(n.tick, chord);
    chord.pitches.add(n.pitch);
    chord.total++;
    if (x) chord.matched++;
    if (!x) {
      span(n).missing++;
      issue(
        n,
        "pitch",
        c && completeReference ? "pitch_difference" : "missing_note",
        60,
        c && completeReference
          ? { candidatePitch: c.pitch, candidateTick: c.tick, candidateTrack: c.track }
          : {},
      );
    } else if (!voiced.has(n)) {
      span(n).misplaced++;
      issue(n, "voices", mapped.get(n.track) === x.track ? "channel_difference" : "voice_difference", 55, {
        candidateTrack: x.track,
        expectedTrack: mapped.get(n.track),
        channel: n.channel,
        candidateChannel: x.channel,
      });
    }
    if (!c) {
      span(n).timing++;
      issue(n, "rhythm", "missing_onset", 50);
      continue;
    }
    const shift = c.tick - n.tick;
    offset += Math.abs(shift);
    if (shift > 0) late++;
    if (shift < 0) early++;
    let credit = 0.65 * (1 - (0.5 * Math.abs(shift)) / Math.max(1, n.tolerance)),
      weight = 0.65;
    if (Math.abs(shift) > n.tolerance / 2) {
      span(n).timing++;
      issue(n, "rhythm", "onset_offset", 40, { offsetTicks: shift, candidateTick: c.tick });
    }
    let expressionIssue = false;
    if (n.duration !== undefined) {
      durations++;
      const ratio = Math.min(n.duration, c.duration!) / Math.max(n.duration, c.duration!);
      credit += 0.2 * ratio;
      weight += 0.2;
      if (ratio < 0.65) {
        expressionIssue = true;
        issue(n, "rhythm", "duration_difference", 35, { duration: n.duration, candidateDuration: c.duration });
      }
    }
    if (n.velocity !== undefined) {
      velocities++;
      const gap = Math.abs(n.velocity - c.velocity!);
      credit += 0.15 * Math.max(0, 1 - gap / 64);
      weight += 0.15;
      if (gap >= 25) {
        expressionIssue = true;
        issue(n, "rhythm", "velocity_difference", 30, { velocity: n.velocity, candidateVelocity: c.velocity });
      }
    }
    if (expressionIssue && Math.abs(shift) <= n.tolerance / 2) span(n).timing++;
    expressive += credit / weight;
  }
  if (completeReference)
    for (const c of cand)
      if (!used.has(c)) {
        span(c).extra++;
        issue(c, "pitch", "extra_note", 45);
      }
  const activeParts = new Set<string>();
  let macro = 0,
    unmapped = 0,
    missingVoices = 0;
  const tracks: Args[] = [];
  for (const [track, v] of counts) {
    const id = mapped.get(track);
    const observed = id ? (actual.get(id) ?? 0) : 0;
    if (id) activeParts.add(id);
    else unmapped++;
    macro += completeReference ? (2 * v.matched) / (v.expected + observed) : v.matched / v.expected;
    tracks.push({
      track,
      name: reference.parts.find((p) => p.id === track)?.name,
      candidate: id,
      expected: v.expected,
      observed,
      matched: v.matched,
    });
    if (!v.matched) {
      missingVoices++;
      issue(v.first, "voices", id ? "missing_voice" : "unmapped_voice", 85);
    }
  }
  const extraParts = [...actual.keys()].filter((id) => !activeParts.has(id));
  if (completeReference) {
    const first = new Map<string, Note>();
    for (const n of cand) if (!first.has(n.track)) first.set(n.track, n);
    for (const id of extraParts) issue(first.get(id)!, "voices", "extra_voice", 55);
  }
  const chords = [...clusters.values()].filter((c) => c.pitches.size > 1);
  const chordHits = chords.filter((c) => c.matched === c.total).length;
  // A handful of landmarks does not warrant high confidence in an entire
  // arrangement. Unchecked notes lower certainty, never count as additions.
  const support = Math.min(1, Math.sqrt(ref.length / 12), Math.sqrt(clusters.size / 10));
  const density = Math.min(1, ref.length / Math.max(1, cand.length));
  const confidence = completeReference
    ? Math.max(support, Math.min(globalSupport, noOnsets ? 0.72 : 0.85))
    : support * 0.55 * Math.sqrt(density);
  const metric = (quality: number, certainty: number, details: Args) => ({
    score: round(100 * quality),
    confidence: round(certainty),
    details,
  });
  const onsetPairs = matched + residual.size;
  const voiceCount = counts.size + (completeReference ? extraParts.length : 0);
  const metrics = {
    pitch: metric(
      fraction(matched) * (chords.length ? 0.85 + (0.15 * chordHits) / chords.length : 1),
      confidence,
      {
        matched,
        missing,
        extra: completeReference ? unmatched : undefined,
        chordOnsets: chords.length,
        completeChords: chordHits,
      },
    ),
    rhythm: metric(fraction(expressive), confidence * (summary.ambiguousPairs ? 0.5 : 1), {
      onsetPairs,
      early,
      late,
      meanAbsoluteTicks: onsetPairs ? round(offset / onsetPairs) : undefined,
      durations,
      velocities,
    }),
    voices: metric(
      noOnsets ? 1 : 0.5 * (fraction(voiced.size) + macro / Math.max(1, voiceCount)),
      confidence * (unmapped ? 0.5 : 1),
      {
        assigned: voiced.size,
        missingVoices,
        unmapped,
        extraVoices: completeReference ? extraParts.length : undefined,
      },
    ),
  };
  const weight = (v: ReturnType<typeof span>) => v.missing + v.extra + v.misplaced + v.timing;
  const weakSpans = [...spans.values()]
    .sort((a, b) => weight(b) - weight(a) || a.fromTick - b.fromTick)
    .slice(0, 6);
  signal?.throwIfAborted();
  return {
    summary: {
      ...summary,
      noOnsets,
      referenceTotal: reference.notes.length,
      matched,
      missing,
      extra: completeReference ? unmatched : 0,
      unchecked: completeReference ? 0 : unmatched,
      issueCount,
    },
    metrics,
    issues,
    tracks: tracks.slice(0, 24),
    weakSpans,
    scope,
    unmappedCandidates: candidate.parts.filter((p) => extraParts.includes(p.id)).slice(0, 12),
  };
}
