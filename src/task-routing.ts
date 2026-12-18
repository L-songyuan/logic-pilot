import type { Args } from "./catalog.ts";
import type { Outcome } from "./bridge.ts";

export type Binding = { instance: string; expectedTag: number; expectedPID?: number; project?: string };

// Tags are not globally unique. Require one live Logic process, one project,
// and one attributable Bridge. An old unnumbered instance is fine if unique.
export function isProject(s: Outcome, project: string) {
  const windows = Array.isArray(s.windows) ? s.windows.filter((w) => w.arrange === true) : [];
  return (
    !!project &&
    s.status === "observed" &&
    s.project === project &&
    !s.temporaryProject &&
    !s.blockingWindow &&
    typeof s.pid === "number" &&
    s.pid > 0 &&
    windows.length === 1 &&
    windows[0].window === s.arrangeWindow &&
    typeof windows[0].document === "string" &&
    windows[0].document.startsWith("file:")
  );
}
export function logicDisplay(s: Outcome, units: Outcome, project: string): Binding | undefined {
  if (!isProject(s, project) || units.status !== "observed" || !Array.isArray(units.instances)) return;
  const matches = units.instances.filter(
    (u: Args) => u.logicHostPID === s.pid && u.progressUI === true && u.requestsUI === true,
  );
  if (matches.length !== 1) return;
  const u = matches[0],
    tag = u.parameters?.tag;
  if (
    !/^au-[0-9a-f]{16}$/.test(u.instance) ||
    !Number.isSafeInteger(tag) ||
    tag < 0 ||
    tag > 999 ||
    !Number.isSafeInteger(u.pid) ||
    u.pid < 1
  )
    return;
  return { instance: u.instance, expectedTag: tag, expectedPID: u.pid, project };
}

const starts: Record<string, Set<string>> = {
  master: new Set(["prepare", "apply"]),
  tracks: new Set(["pan", "volume", "mute", "solo", "power", "protect", "freeze", "rename", "create", "stack"]),
  batch: new Set(["apply"]),
  mixer: new Set(["level", "bypass", "pan", "volume", "automation"]),
  edit: new Set(["apply", "restore"]),
  events: new Set(["set", "insert", "delete", "applySequence"]),
  regions: new Set(["move", "duplicate", "split", "join", "delete", "trim"]),
  notes: new Set(["applySync", "applyPatch"]),
  plugins: new Set(["apply", "set"]),
  synth: new Set(["apply"]),
  surface: new Set(["fader", "panStep", "instrumentStep", "pageStep", "createMarker"]),
  transport: new Set(["tempo", "range"]),
};
// Never launch UI from discovery, passive session refreshes, analysis, a
// preflight, or an emergency stop. The skill starts long tasks explicitly.
export function startsProduction(op: string, a: Args) {
  return (
    typeof a.project === "string" &&
    /^p_[a-f0-9]{20}$/.test(a.project) &&
    Object.hasOwn(starts, op) &&
    starts[op].has(String(a.action))
  );
}
export function trackLabel(row: Args, rows: Args[]) {
  const name = String(row.name ?? "").trim();
  const ambiguous =
    Array.from(name).length > 48 || rows.filter((v) => String(v.name ?? "").trim() === name).length > 1;
  return Array.from(ambiguous && row.index ? String(row.index) + " · " + name : name)
    .slice(0, 48)
    .join("");
}
export function activityTracks(a: Args, s: Outcome) {
  const rows = (s.tracks ?? []) as Args[],
    regions = (s.regions ?? []) as Args[];
  const ids = new Set<string>();
  const include = (arg: Args) => {
    if (typeof arg.track === "string") ids.add(arg.track);
    if (arg.region) for (const r of regions) if (r.region === arg.region) ids.add(String(r.track));
  };
  include(a);
  if (Array.isArray(a.changes)) for (const ch of a.changes) include(ch);
  return rows
    .filter((row) => ids.has(String(row.track)))
    .map((t) => trackLabel(t, rows))
    .filter(Boolean);
}

// Saved edit IDs are distinct from AX track tokens. Associate a numeric
// region change only with a name read from the same saved package digest.
export class SavedTrackNames {
  private labels = new Map<string, Map<string, string>>();
  clear() {
    this.labels.clear();
  }
  collect(op: string, out: Outcome): string[] {
    if (!["score", "production"].includes(op) || typeof out.digest !== "string") return [];
    const rows = (
      Array.isArray(out.tracks) ? out.tracks : Array.isArray(out.channels) ? out.channels : []
    ) as Args[];
    if (rows.length) {
      const index = new Map<string, string>();
      for (const [i, row] of rows.entries())
        if (row.id && row.name) {
          const name = trackLabel({ ...row, index: row.row ?? i + 1 }, rows);
          index.set(String(row.id), name);
        }
      if (this.labels.size >= 8) this.labels.delete(this.labels.keys().next().value!);
      this.labels.set(out.digest, index);
    }
    if (out.status !== "verified" || !out.packageWritten || !out.diff) return [];
    const names = new Set<string>();
    const lookup = new Map(this.labels.get(out.digest));
    const diff = out.diff as Args;
    for (const group of ["tracks", "returns", "regions"]) {
      if (!Array.isArray(diff[group])) continue;
      for (const row of diff[group] as Args[]) {
        const obj = (row.after ?? row.before) as Args;
        if (group === "regions") {
          const name = lookup.get(String(obj?.track));
          if (name) names.add(name);
        } else if (obj?.id && obj.name) {
          names.add(String(obj.name));
          lookup.set(String(obj.id), String(obj.name));
        }
      }
    }
    if (diff.output) names.add("Stereo Out");
    return [...names];
  }
}
