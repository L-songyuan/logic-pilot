import { join } from "node:path";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { type Args } from "./catalog.ts";
import { fields, list } from "./compact.ts";
import { type Outcome } from "./bridge.ts";
import { insist, readLocal, sha, stable } from "./local.ts";
import { projectModel } from "./score-format.ts";
import { eventKey } from "./score-events.ts";

export type Target = { source?: string; project?: string; events?: boolean; mixer?: boolean; piano?: boolean };
export type Driver = (op: string, a: Args, signal?: AbortSignal) => Promise<Outcome>;
export type View = { identity: string; revision: string; data: Args; rows: Record<string, Args> };
export const finger = (v: unknown) => sha(stable(v)).slice(0, 24);
const compactTrack =
  "name kind row depth index mute solo arm monitor selected pan volumeDb volumeRaw input output protect power freeze stack";
const compactRegion =
  "name kind selected start end length lengthText loopTicks notes events trim frames startFrame protected";
const refFields = new Set([
  "track",
  "region",
  "other",
  "soloTrack",
  "destination",
  "strip",
  "sourceTrack",
  "members",
  "stackTracks",
]);
export class Names {
  private byRef = new Map<string, string>();
  private byId = new Map<string, string>();
  private count: Record<string, number> = {};
  id(prefix: string, ref: unknown) {
    insist(typeof ref === "string" && ref.length, "Missing object reference.");
    const key = prefix + ":" + ref,
      old = this.byRef.get(key);
    if (old) return old;
    const id = prefix + (this.count[prefix] = (this.count[prefix] ?? 0) + 1);
    this.byRef.set(key, id);
    this.byId.set(id, ref);
    return id;
  }
  expand(args: Args, view: View): Args {
    const walk = (v: unknown, k: string, depth: number): unknown => {
      insist(depth < 22, "Excessively nested request.");
      if (Array.isArray(v)) return v.map((x) => walk(x, k, depth + 1));
      if (v && typeof v === "object")
        return Object.fromEntries(Object.entries(v).map(([name, val]) => [name, walk(val, name, depth + 1)]));
      if (typeof v === "string" && refFields.has(k) && /^@[trs]\d+$/.test(v)) {
        const id = v.slice(1),
          ref = this.byId.get(id);
        insist(ref && Object.hasOwn(view.rows, id), "Unrecognized or removed short ID " + v);
        return ref;
      }
      return v;
    };
    return walk(args, "", 0) as Args;
  }
}

export async function observe(
  target: Target,
  names: Names,
  invoke: Driver,
  signal?: AbortSignal,
): Promise<View> {
  let identity: string;
  const rows: Record<string, Args> = {};
  let data: Args;
  const add = (id: string, row: Args) => {
    insist(!Object.hasOwn(rows, id), "Ambiguous reference in session view.");
    rows[id] = row;
  };
  if (target.source) {
    const s = await invoke("score", { action: "inspect", source: target.source }, signal);
    insist(
      s.status === "observed" && s.path === (await realpath(target.source)) && s.digest,
      String(s.message ?? "Reopen the exact saved source."),
    );
    identity = String(s.path);
    data = {
      ...fields(s, "path digest ppq tempos meters markers"),
      origin: "logic_package",
      inLogic: false,
      savedByLogic: false,
      audioVerified: false,
    };
    for (const t of [...list(s.tracks), ...list(s.returns), ...(s.output ? [s.output as Args] : [])]) {
      const id = names.id("t", t.id);
      add(id, { ...fields(t, compactTrack), sends: t.sends, plugins: t.plugins, automation: t.automation });
    }
    for (const r of list(s.regions)) {
      const track = names.id("t", r.track);
      add(names.id("r", r.id), { ...fields(r, compactRegion), track: "@" + track, content: r.content });
    }
    if (target.events) {
      const bytes = await readLocal(
        join(target.source, "Alternatives/000/ProjectData"),
        [""],
        128 * 1024 * 1024,
        signal,
      );
      insist(sha(bytes) === s.projectDataSHA256, "Project changed during MIDI capture.");
      let count = 0;
      for (const c of projectModel(bytes).clips) {
        if (!c.words) continue;
        const region = names.id("r", c.id);
        count += c.words.length;
        insist(count <= 50000, "Too many events for detailed tracking. Use region-level deltas.");
        for (const [i, w] of c.words.entries())
          add(region + "." + String(i + 1), { region: "@" + region, key: eventKey(w, i), ...w.event });
      }
      data.events = count;
    }
  } else {
    insist(target.project, "Supply the current live project token.");
    const s = await invoke(
      "snapshot",
      { project: target.project, regions: true, mixer: !!target.mixer, piano: !!target.piano, limit: 5000 },
      signal,
    );
    const windows = list(s.windows),
      arrange = windows.filter((x) => x.arrange),
      w = arrange[0];
    insist(
      s.status === "observed" &&
        s.project === target.project &&
        arrange.length === 1 &&
        w.document &&
        !s.temporaryProject,
      String(s.message ?? "Select the sole named Logic project and refresh."),
    );
    identity = fileURLToPath(String(w.document)).replace(/\/$/, "");
    const { panels, ...transport } = (s.transport ?? {}) as Args;
    data = {
      origin: "logic_visible",
      mode: s.mode,
      path: identity,
      edited: w.edited,
      project: s.project,
      pid: s.pid,
      window: w.window,
      frontWindow: s.frontWindow,
      windows: windows.map((x) => fields(x, "window modal sheets")),
      visibleOnly: true,
      active: s.active,
      inputBusy: s.inputBusy,
      hidden: s.hidden,
      blocked: !!s.blockingWindow || windows.some((v) => v.modal || v.sheets),
      transport,
      warnings: s.warnings,
      omittedTracks: s.omittedTrackCount,
      omittedRegions: s.omittedRegionCount,
      regionsVisible: Array.isArray(s.regions),
    };
    const solo = list(s.tracks).some((t) => t.solo === true);
    for (const t of list(s.tracks)) {
      const row = fields(t, compactTrack);
      // While a track is soloed Logic pulses the mute LEDs on the others.
      // Only use a stable readback as an edit precondition.
      if (solo && !t.solo) {
        delete row.mute;
        row.muteMasked = true;
      }
      add(names.id("t", t.track), row);
    }
    for (const r of list(s.regions))
      add(names.id("r", r.region), { ...fields(r, compactRegion), track: "@" + names.id("t", r.track) });
    if (target.mixer) {
      data.mixerVisible = !!s.mixer;
      data.omittedStrips = Number(s.renderedStrips ?? 0) - list(s.mixer).length;
      for (const strip of list(s.mixer)) add(names.id("s", strip.strip), fields(strip, "name activeSlots"));
    }
    if (target.piano && s.piano) {
      const piano = s.piano as Args;
      data.piano = fields(piano, "visible total omitted reason scope");
      for (const item of list(piano.items)) add("p" + String(item.row), item);
    }
    if (target.events) {
      const exposed = await invoke(
        "events",
        { action: "list", project: target.project, window: w.window, limit: 200 },
        signal,
      );
      insist(
        exposed.status === "observed" &&
          exposed.window === w.window &&
          Number(exposed.rowCount) === list(exposed.events).length,
        "Expose a complete Event List (up to 200 rows) in the arrangement window, or use events=false.",
      );
      data.eventContext = fields(exposed, "path window rowCount");
      for (const e of list(exposed.events)) add("e" + String(e.row), e);
    }
  }
  // App activation is diagnostic only. Keep the exact target context,
  // transport and selection in a session's one-shot edit precondition.
  const { active, inputBusy, ...observed } = data;
  const revision = finger([observed, rows]);
  return { identity, revision, data, rows };
}

export function assertAvailable(v: View) {
  if (v.data.origin !== "logic_visible") return;
  const transport = v.data.transport as Args;
  insist(
    v.data.mode === "background" &&
      transport?.play === false &&
      transport.record === false &&
      !v.data.inputBusy &&
      !v.data.blocked &&
      !v.data.hidden,
    "Use background mode with Logic visible, transport stopped, no active gesture, text edit or dialog.",
  );
  insist(
    !v.data.omittedTracks && !v.data.omittedRegions && v.data.regionsVisible,
    "Incomplete exposed track/region view. Inspect and narrow the target before editing.",
  );
}
export function changes(before: View, after: View) {
  const changed: Args[] = [];
  const diff = (id: string, a: Args = {}, b: Args = {}) => {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
      (k) => stable(a[k]) !== stable(b[k]),
    );
    if (keys.length) changed.push({ id, set: Object.fromEntries(keys.map((k) => [k, b[k] ?? null])) });
  };
  diff("project", before.data, after.data);
  for (const [id, row] of Object.entries(before.rows)) {
    if (!after.rows[id]) changed.push({ id: "@" + id, removed: true });
    else diff("@" + id, row, after.rows[id]);
  }
  for (const [id, row] of Object.entries(after.rows))
    if (!before.rows[id]) changed.push({ id: "@" + id, added: row });
  return changed;
}
export function shortView(v: View, limit = 40) {
  const summary: Args = {
    ...fields(
      v.data,
      "origin path project visibleOnly edited active inputBusy hidden blocked omittedTracks omittedRegions regionsVisible mixerVisible omittedStrips eventContext events inLogic savedByLogic audioVerified warnings",
    ),
  };
  if (v.data.piano)
    summary.piano = {
      ...(v.data.piano as Args),
      items: Object.entries(v.rows)
        .filter(([k]) => /^p\d+$/.test(k))
        .slice(0, 12)
        .map(([, r]) => fields(r, "row label length selected position")),
    };
  if (v.data.transport)
    summary.transport = fields(v.data.transport as Args, "tempo meter play record position cycle");
  if (v.data.tempos)
    Object.assign(summary, {
      ppq: v.data.ppq,
      tempo: list(v.data.tempos)[0]?.bpm,
      meter: list(v.data.meters)[0],
    });
  const index = Object.entries(v.rows).filter(([id]) => /^[trs]\d+$/.test(id));
  summary.items = index.length;
  summary.objects = index.slice(0, limit).map(([id, v]) => ({
    id: "@" + id,
    ...fields(v, "name track kind row index notes selected start length mute muteMasked solo volumeDb pan"),
    ...(v.plugins ? { plugins: list(v.plugins).map((p) => [p.slot, p.name]) } : {}),
  }));
  if (index.length > limit) {
    summary.truncated = true;
    summary.shown = limit;
  }
  return summary;
}

export function pageView(view: View, a: Args): Outcome {
  const kind = String(a.section ?? "tracks");
  const index: Record<string, RegExp> = {
    tracks: /^t\d+$/,
    regions: /^r\d+$/,
    mixer: /^s\d+$/,
    events: /^(?:e\d+|r\d+\.\d+)$/,
    piano: /^p\d+$/,
  };
  insist(Object.hasOwn(index, kind), "Unknown session section.");
  const query = String(a.query ?? "")
    .normalize("NFC")
    .toLowerCase();
  const within = String(a.within ?? "");
  if (within)
    insist(
      (kind === "events" || kind === "regions") &&
        within.startsWith("@") &&
        Object.hasOwn(view.rows, within.slice(1)),
      "Choose a session track for regions or a session region for saved events.",
    );
  const rows = Object.entries(view.rows).filter(
    ([id, t]) =>
      index[kind].test(id) &&
      (!within || t.track === within || t.region === within) &&
      (!query ||
        [t.name, t.label, t.type, t.Status].some(
          (v) => typeof v === "string" && v.normalize("NFC").toLowerCase().includes(query),
        )),
  );
  const offset = Number(a.offset ?? 0),
    n = Number(a.limit ?? 24);
  return {
    status: "observed",
    cached: true,
    section: kind,
    offset,
    total: rows.length,
    more: offset + n < rows.length,
    items: rows.slice(offset, offset + n).map(([id, row]) => ({ ...row, id: "@" + id })),
  };
}
