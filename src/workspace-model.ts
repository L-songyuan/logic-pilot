import { lstat } from "node:fs/promises";
import type { Args } from "./catalog.ts";
import { native, type Outcome } from "./bridge.ts";
import { insist, sha, stable } from "./local.ts";
import { fold, livePath, type SlotProfile } from "./template.ts";
import { baseLayout, type Clip } from "./layout.ts";
import type { Project } from "./sync.ts";

export type Link = {
  id: string;
  name: string;
  label?: string;
  kind?: string;
  sourceClip?: string;
  bounds?: { from: number; to: number };
};
export type Values = { id: string; volumeDb?: number; pan?: number; from?: number; to?: number };
export type Field = "volumeDb" | "pan" | "move" | "trimStart" | "trimEnd";
export type Change = { id: string; field: Field; value: number };
export type Live = {
  project: string;
  path: string;
  identity: string;
  stamp: string;
  clock: string;
  tempo: number;
  meter: string;
  tracks: Args[];
  regions: Args[];
  active: boolean;
  blocked: string[];
  dirty: boolean;
};
export type Ref = { track: Args; region?: Args; values: Values };
export type Target = { path: string; plan: string };
export type Move = Change & { before: Values; target: Values };
export type Driver = typeof native;

export const clipEdit = (field: Field) => ["move", "trimStart", "trimEnd"].includes(field);
export const equivalent = (key: string, l: unknown, r: unknown) =>
  l === r || (key === "volumeDb" && typeof l === "number" && typeof r === "number" && Math.abs(l - r) <= 0.051);
export const clean = (v: unknown) =>
  String(v ?? "")
    .normalize("NFC")
    .replace(/(?:，已静音|, muted)$/i, "")
    .trim();
export function bar(p: unknown) {
  const x = p as Args | undefined;
  if (
    !x ||
    !Number.isInteger(x.bar) ||
    Number(x.bar) < 1 ||
    Number(x.beat ?? 1) !== 1 ||
    Number(x.tick ?? 1) !== 1 ||
    Number(x.division ?? 1) !== 1
  )
    return undefined;
  return Number(x.bar);
}
export async function observe(project: string, run: Driver = native, signal?: AbortSignal): Promise<Live> {
  const s = await run("snapshot", { project, limit: 5000, regions: true, mixer: false }, signal);
  insist(
    s.status === "observed" &&
      s.project === project &&
      s.mode === "background" &&
      s.windowsAccessible &&
      Array.isArray(s.tracks) &&
      Array.isArray(s.regions) &&
      s.omittedRegionCount === 0 &&
      s.omittedTrackCount === 0,
    "Use the current background project's complete exposed track and clip list.",
  );
  const path = await livePath(s),
    file = await lstat(path, { bigint: true });
  const identity = sha(stable([path, String(file.dev), String(file.ino)]));
  const { panels, ...transport } = (s.transport ?? {}) as Args;
  const window = (s.windows as Args[]).find((w) => w.window === s.arrangeWindow);
  const dirty = window?.edited === true;
  const blocked: string[] = [];
  if (s.inputBusy) blocked.push("user_input");
  if (s.hidden !== false || window?.minimized || window?.main !== true || s.arrangeWindow !== s.frontWindow)
    blocked.push("tracks_unavailable");
  if (s.blockingWindow) blocked.push("dialog");
  if (transport?.play !== false || transport?.record !== false) blocked.push("transport_busy");
  const tracks = s.tracks as Args[],
    regions = s.regions as Args[];
  const solo = tracks.some((t) => t.solo === true);
  const stamp = sha(
    stable({
      identity,
      project,
      dirty,
      transport,
      window: s.arrangeWindow,
      tracks: solo ? tracks.map((t) => (t.solo ? t : { ...t, mute: "masked" })) : tracks,
      regions,
      blocked,
    }),
  );
  return {
    project,
    path,
    identity,
    stamp,
    clock: sha(stable(transport)),
    tempo: Number(transport.tempo ?? 0),
    meter: String(transport.meter ?? ""),
    tracks,
    regions,
    active: !!s.active,
    blocked,
    dirty,
  };
}
export function byLink(s: Live, link: Link): Ref {
  const matches = s.tracks.filter((t) => fold(String(t.name)) === fold(link.name));
  insist(matches.length === 1, "Missing or ambiguous track for " + link.id + ". Reconcile the track names.");
  const track = matches[0];
  const values: Values = { id: link.id };
  if (typeof track.volumeDb === "number") values.volumeDb = track.volumeDb;
  if (typeof track.pan === "number") values.pan = track.pan;
  if (!link.label) return { track, values };
  const hit = s.regions.filter(
    (r) =>
      r.track === track.track &&
      r.kind === link.kind &&
      clean(r.name) === link.label &&
      (!link.bounds || (bar(r.start) === link.bounds.from && bar(r.end) === link.bounds.to)),
  );
  insist(hit.length === 1, "Region absent or ambiguous for " + link.id + ". Refresh this link before writing.");
  const region = hit[0];
  values.from = bar(region.start);
  values.to = bar(region.end);
  return { track, region, values };
}
export function bindings(s: Live, rows: Args[], profile: SlotProfile[] = []): Link[] {
  const list: Args[] = rows.length
    ? rows
    : profile.map((t) => ({
        id: t.id,
        track: s.tracks.find((k) => fold(String(k.name)) === fold(t.name))?.track,
      }));
  insist(
    list.length > 0 && list.length <= 48,
    "Give up to 48 named links using current track and optional region references, or use a matching profile.",
  );
  const keys = new Set<string>();
  const unique = (k: string) => {
    insist(!keys.has(k), "Duplicate link, target or source clip.");
    keys.add(k);
  };
  return list.map((q) => {
    insist(typeof q.id === "string" && /^[a-zA-Z][\w-]{0,31}$/.test(q.id), "Use a stable channel or clip id.");
    unique("id/" + q.id);
    const t = s.tracks.find((t) => t.track === q.track);
    insist(
      t && typeof t.name === "string" && t.name.trim() !== "" && t.name.length <= 240,
      "Use a fresh track reference.",
    );
    const out: Link = { id: q.id, name: t.name };
    if (q.region !== undefined) {
      const r = s.regions.find((r) => r.track === t.track && r.region === q.region);
      insist(
        r && ["midi", "audio"].includes(String(r.kind)) && clean(r.name),
        "Choose one named MIDI or audio region on that track.",
      );
      out.label = clean(r.name);
      out.kind = String(r.kind);
      if (q.pinBounds === true) {
        const from = bar(r.start),
          to = bar(r.end);
        insist(from && to && to > from, "Pin only an observed whole-bar interval.");
        out.bounds = { from, to };
      }
    }
    if (q.sourceClip !== undefined) {
      insist(
        out.label && typeof q.sourceClip === "string" && /^[a-zA-Z][\w-]{0,23}$/.test(q.sourceClip),
        "Attach an exact source clip id to a region link.",
      );
      out.sourceClip = q.sourceClip;
      unique("source/" + q.sourceClip);
    }
    const proof = byLink(s, out);
    insist(proof.track.track === q.track && proof.region?.region === q.region, "Unstable target identity.");
    unique("target/" + (q.region ?? q.track));
    return out;
  });
}
export function diff(base: Values[], current: Values[]) {
  const changes: Args[] = [];
  for (const row of base) {
    const now = current.find((t) => t.id === row.id);
    insist(now, "Missing link " + row.id);
    for (const k of ["from", "to", "volumeDb", "pan"] as const)
      if (!equivalent(k, row[k], now[k]))
        changes.push({ id: row.id, field: k, previous: row[k] ?? null, current: now[k] ?? null });
  }
  return changes;
}
export function goals(links: Link[], base: Values[], live: Live, changes: Change[], keepManual = false) {
  const current = links.map((t) => byLink(live, t).values);
  const drift = diff(base, current);
  const conflicts: Args[] = [],
    ready: Move[] = [],
    satisfied: Change[] = [];
  const seen = new Set<string>();
  for (const change of changes) {
    const { id, field, value } = change;
    const link = links.find((t) => t.id === id),
      old = base.find((t) => t.id === id),
      now = current.find((t) => t.id === id);
    insist(link && old && now && Number.isFinite(value), "Unknown target or value.");
    const shape = clipEdit(field);
    const unique = shape ? "clip/" + link.id : field + "/" + fold(link.name);
    insist(
      !seen.has(unique),
      "Specify one change per control or clip. Apply compound boundary edits in separate revisions.",
    );
    seen.add(unique);
    const target = { ...now };
    let altered = false,
      already = false;
    if (field === "volumeDb" || field === "pan") {
      insist(old[field] !== undefined && now[field] !== undefined, "The control is not exposed on " + id);
      insist(
        field === "pan" ? Number.isInteger(value) && value >= -64 && value <= 63 : value >= -96 && value <= 6,
        "Out-of-range fader or pan request.",
      );
      target[field] = value;
      altered = !equivalent(field, old[field], now[field]);
      already = equivalent(field, now[field], value);
    } else {
      insist(
        shape &&
          !link.bounds &&
          link.label &&
          Number.isInteger(value) &&
          value >= 1 &&
          value <= 9999 &&
          old.from &&
          old.to &&
          old.to > old.from,
        "Use a unique unpinned label and a whole-bar interval. Rename and relink pinned parts before moving them.",
      );
      if (field === "move") {
        target.from = value;
        target.to = value + old.to - old.from;
      }
      if (field === "trimStart") {
        insist(value > old.from && value < old.to, "Choose a left edge inside the source.");
        target.from = value;
        target.to = old.to;
      }
      if (field === "trimEnd") {
        insist(value > old.from && value < old.to, "Choose a right edge inside the source.");
        target.to = value;
        target.from = old.from;
      }
      altered = old.from !== now.from || old.to !== now.to;
      already = now.from === target.from && now.to === target.to;
    }
    if (already) satisfied.push(change);
    else if (altered) conflicts.push({ id, field, baseline: old, live: now, requested: target });
    else ready.push({ ...change, before: now, target });
  }
  const allowed = live.blocked.length === 0 && (keepManual || conflicts.length === 0);
  return { drift, current, conflicts, ready, satisfied, allowed };
}
export function fromProfile(profile: SlotProfile[], links: Link[]): Change[] {
  const changes: Change[] = [];
  for (const t of profile) {
    const link = links.find((l) => l.id === t.id);
    if (t.volumeDb === undefined && t.pan === undefined) continue;
    insist(
      link && fold(link.name) === fold(t.name),
      "Template channel identity differs from the bound target.",
    );
    if (t.volumeDb !== undefined) changes.push({ id: t.id, field: "volumeDb", value: t.volumeDb });
    if (t.pan !== undefined) changes.push({ id: t.id, field: "pan", value: t.pan });
  }
  insist(changes.length > 0, "No volume or pan requirements in this template.");
  return changes;
}
export function grid(c: Clip, p: Project, bpm: number) {
  function bars(frames: number) {
    const exact = (frames * bpm) / (240 * p.rate),
      value = Math.round(exact);
    insist(
      Math.abs((value * 240 * p.rate) / bpm - frames) <= 0.501,
      "A linked clip boundary is not on a whole bar.",
    );
    return value;
  }
  return { at: bars(c.at) + 1, duration: bars(c.frames), source: bars(c.source) };
}
export function linkSource(p: Project, live: Live, links: Link[], checkLive: boolean) {
  const bpm = p.layout?.bpm ?? live.tempo;
  insist(
    live.meter === "4/4" && bpm >= 20 && bpm <= 320 && Math.abs(live.tempo - bpm) < 0.001,
    "A revision needs matching fixed BPM and 4/4.",
  );
  const l = p.layout ?? baseLayout(p, bpm);
  const linked = links.filter((t) => t.sourceClip);
  insist(linked.length, "Provide explicit sourceClip ids for this session.");
  const relation = new Map<number, string>();
  for (const t of linked) {
    const c = l.clips.find((x) => x.id === t.sourceClip);
    insist(c, "Region missing from the source revision: " + t.id);
    const pos = grid(c, p, bpm);
    const existing = relation.get(c.track);
    insist(!existing || existing === t.name, "Map one source lane to only one Logic track.");
    relation.set(c.track, t.name);
    if (checkLive) {
      const v = byLink(live, t).values;
      insist(
        pos.at === v.from && pos.at + pos.duration === v.to,
        "Verify this link's start and length first: " + t.id,
      );
    }
  }
  return l;
}

export function fromRevision(
  before: Project,
  plan: string,
  after: Project,
  live: Live,
  links: Link[],
  baseline?: Values[],
) {
  const start = linkSource(before, live, links, false),
    end = after.layout;
  insist(
    end && end.previous === plan && start.bpm === end.bpm && before.rate === after.rate,
    "Choose a direct child of the current sync revision at the same rate and tempo.",
  );
  insist(
    before.tracks.length === after.tracks.length &&
      before.tracks.every((t, i) => t.sha256 === after.tracks[i].sha256),
    "Changed media needs a separate explicit import.",
  );
  const changes: Change[] = [],
    deferred: Args[] = [];
  const linked = new Map<string, Link>();
  for (const link of links) if (link.sourceClip) linked.set(link.sourceClip, link);
  const same = (a: Clip, b: Clip) =>
    a.track === b.track && a.source === b.source && a.at === b.at && a.frames === b.frames;
  for (const a of start.clips) {
    const b = end.clips.find((c) => c.id === a.id),
      t = linked.get(a.id);
    if (!b) {
      deferred.push({ clip: a.id, reason: "removed" });
      continue;
    }
    if (same(a, b)) continue;
    if (!t) {
      deferred.push({ clip: a.id, reason: "not_linked" });
      continue;
    }
    const x = grid(a, before, start.bpm),
      y = grid(b, after, end.bpm);
    const bound = baseline?.find((v) => v.id === t.id);
    if (baseline && (!bound || x.at !== bound.from || x.at + x.duration !== bound.to)) {
      deferred.push({ clip: a.id, reason: "baseline_differs_from_source_relink" });
      continue;
    }
    if (a.track !== b.track) {
      deferred.push({ clip: a.id, reason: "track_changed" });
      continue;
    }
    // A split shortens the original and adds an adjacent slice. Do not
    // shorten the real clip when the other half cannot be materialized.
    const continuation = end.clips.find(
      (c) =>
        c.track === b.track &&
        c.id !== b.id &&
        !start.clips.some((old) => old.id === c.id) &&
        c.source >= a.source &&
        c.source < a.source + a.frames &&
        b.frames < a.frames,
    );
    if (continuation) {
      deferred.push({ clip: a.id, reason: "split_requires_both_parts" });
      continue;
    }
    if (x.duration === y.duration && x.source === y.source)
      changes.push({ id: t.id, field: "move", value: y.at });
    else if (y.duration < x.duration && x.at === y.at && x.source === y.source)
      changes.push({ id: t.id, field: "trimEnd", value: y.at + y.duration });
    else if (
      y.duration < x.duration &&
      x.at + x.duration === y.at + y.duration &&
      x.source + x.duration === y.source + y.duration
    )
      changes.push({ id: t.id, field: "trimStart", value: y.at });
    else deferred.push({ clip: a.id, reason: "compound_or_source_edit" });
  }
  for (const c of end.clips)
    if (!start.clips.some((b) => b.id === c.id)) deferred.push({ clip: c.id, reason: "new_region" });
  if (stable(start.lanes) !== stable(end.lanes)) deferred.push({ reason: "native_automation_required" });
  if (before.tracks.some((t, i) => t.name !== after.tracks[i].name)) deferred.push({ reason: "track_rename" });
  return { changes, deferred };
}

export function suggestLinks(p: Project, live: Live) {
  const bpm = p.layout?.bpm ?? live.tempo;
  const layout = p.layout ?? baseLayout(p, bpm);
  const links: Args[] = [],
    unresolved: Args[] = [];
  for (const clip of layout.clips) {
    const t = p.tracks[clip.track - 1],
      prefix = String(clip.track).padStart(2, "0") + " ";
    const names = [t.name, prefix + t.name];
    const fileExt = t.file.slice(t.file.lastIndexOf("."));
    const regions = p.layout ? [t.name + " · " + clip.id] : names.flatMap((n) => [n, n + fileExt]);
    const candidates = live.tracks.filter((row) => names.includes(String(row.name).normalize("NFC")));
    const matches = live.regions.filter((row) => row.kind === "audio" && regions.includes(clean(row.name)));
    try {
      insist(
        candidates.length === 1 && matches.length === 1 && matches[0].track === candidates[0].track,
        "Missing or ambiguous track or clip label.",
      );
      insist(links.length < 48, "Start a separate workspace for additional links.");
      const hint = { id: clip.id, track: candidates[0].track, region: matches[0].region, sourceClip: clip.id };
      const proof = bindings(live, [hint]);
      linkSource(p, live, proof, true);
      links.push(hint);
    } catch (e) {
      unresolved.push({ clip: clip.id, name: t.name, reason: String(e).slice(0, 170) });
    }
  }
  return {
    links,
    unresolved,
    complete: links.length === layout.clips.length && unresolved.length === 0,
    scope:
      "Suggestions from unique track and audio clip labels and whole-bar bounds only. Verify the actual media before binding.",
  };
}
/// Simulate every visible destination in execution order, including clips
/// outside the workspace. Never create a transient overlap or assume that a
/// future step will free a slot. Time certainty matters on that lane only.
export function layoutErrors(live: Live, links: Link[], steps: Move[]) {
  const problems: string[] = [];
  const spans = live.regions.map((r) => ({ track: r.track, id: r.region, from: bar(r.start), to: bar(r.end) }));
  for (const step of steps.filter((m) => clipEdit(m.field))) {
    const t = links.find((v) => v.id === step.id);
    insist(t, "Missing clip identity.");
    const actual = byLink(live, t);
    const item = spans.find((v) => v.id === actual.region?.region);
    const { from, to } = step.target;
    if (
      !item ||
      !from ||
      !to ||
      to <= from ||
      from < 1 ||
      to > 99999 ||
      item.from !== step.before.from ||
      item.to !== step.before.to
    ) {
      problems.push("invalid_bounds/" + step.id);
      continue;
    }
    if (actual.track.protect || actual.track.arm || actual.track.monitor || actual.track.freeze)
      problems.push("protected_track/" + step.id);
    const overlap = spans.some(
      (v) =>
        v.track === item.track &&
        v.id !== item.id &&
        (!v.from || !v.to || v.from >= v.to || (v.from < to && v.to > from)),
    );
    if (overlap) problems.push("possible_overlap/" + step.id);
    item.from = from;
    item.to = to;
  }
  return problems;
}
