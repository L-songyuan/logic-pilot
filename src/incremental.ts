import type { Outcome } from "./bridge.ts";
import type { Args } from "./catalog.ts";
import { sha, stable } from "./local.ts";

type Section = { idKey: string; order: string; hashes: string[] };
type Baseline = { revision: string; sections: Map<string, Section> };

const identities = { tracks: "track", regions: "region", mixer: "strip" };
function index(out: Outcome, score: boolean) {
  const sections = new Map<string, Section>();
  let remaining = 4096;
  for (const [key, field] of Object.entries(identities)) {
    const rows = out[key];
    if (!Array.isArray(rows) || !rows.length || rows.length > remaining) continue;
    const idKey = score ? "id" : field;
    const ids = rows.map((row) => row?.[idKey]);
    if (ids.some((id) => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) continue;
    sections.set(key, { idKey, order: sha(stable(ids)), hashes: rows.map((row) => sha(stable(row))) });
    remaining -= rows.length;
  }
  return sections;
}

// Connection-local output compression. Only hashes survive the call. Neither
// the engine's actual read nor the freshness checks can be satisfied from here.
export class IncrementalReads {
  private readonly recent = new Map<string, Baseline>();
  clear() {
    this.recent.clear();
  }

  reply(name: string, args: Args, out: Outcome, enabled = true): Outcome {
    if (
      out.status !== "observed" ||
      !(
        (["logic_state", "logic_snapshot"].includes(name) && args.action === undefined) ||
        (["logic_tracks", "logic_regions"].includes(name) && args.action === "list") ||
        (name === "logic_score" && args.action === "inspect")
      )
    )
      return out;
    const { ifRevision, full, incremental, ...input } = args;
    enabled = enabled && incremental !== false;
    const revision = sha(stable([name, input, out]));
    const result = { ...out, revision };
    const score = name === "logic_score";
    const target = score ? (out.path ?? input.source) : (out.project ?? input.project);
    const key =
      (enabled || this.recent.size) && typeof target === "string" && target
        ? sha(stable([name, input, target]))
        : undefined;
    if (!enabled) {
      // Legacy and one-off full replies may supersede a prior opt-in baseline.
      if (key) this.recent.delete(key);
      return full !== true && revision === ifRevision
        ? { status: "observed", unchanged: true, revision, project: out.project, digest: out.digest }
        : result;
    }
    const prior = key ? this.recent.get(key) : undefined;
    const unchanged = revision === (ifRevision ?? prior?.revision);
    let current: Baseline | undefined;
    if (key) {
      current = prior?.revision === revision ? prior : { revision, sections: index(out, score) };
      this.recent.delete(key);
      if (this.recent.size >= 24) this.recent.delete(this.recent.keys().next().value!);
      this.recent.set(key, current);
    }
    if (full === true) return result;
    if (unchanged) {
      // Retain live controls, windows, transport, paths and version identifiers.
      // A repeated read must not hide a blocking dialog or a dirty project.
      const concise: Outcome = { ...result, unchanged: true };
      for (const k of Object.keys(identities)) if (Array.isArray(concise[k])) delete concise[k];
      return concise;
    }
    if (!current || !prior || ifRevision !== undefined) return result;
    const changes: Args = {};
    const delta: Outcome = { ...result, delta: true, baseRevision: prior.revision, changes };
    for (const [key, next] of current.sections) {
      const before = prior.sections.get(key);
      if (before?.order !== next.order) continue;
      const rows = out[key] as Args[];
      const changed = rows.filter((_, i) => next.hashes[i] !== before.hashes[i]);
      if (changed.length === rows.length) continue;
      changes[key] = { idKey: next.idKey, total: rows.length, changed };
      delete delta[key];
    }
    return Object.keys(changes).length &&
      Buffer.byteLength(JSON.stringify(delta)) < Buffer.byteLength(JSON.stringify(result))
      ? delta
      : result;
  }
}
