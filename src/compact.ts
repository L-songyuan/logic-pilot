import { randomBytes } from "node:crypto";
import type { Args } from "./catalog.ts";
import { problem, type Outcome } from "./bridge.ts";
import { insist, stable } from "./local.ts";

export const token = (prefix: string) => prefix + "_" + randomBytes(12).toString("base64url");
export const fields = (v: Args, names: string) =>
  Object.fromEntries(
    names
      .split(" ")
      .filter((k) => Object.hasOwn(v, k) && v[k] !== undefined)
      .map((k) => [k, v[k]]),
  );
export const list = (v: unknown): Args[] => (Array.isArray(v) ? v : []);

// No file, expression or object references supplied by a caller are evaluated.
// Keep immutable serialized data, never editor image/audio payloads or reusable
// credentials. Tickets are per MCP connection; using a plan consumes it.
export class Tickets<T> {
  private entries = new Map<string, { until: number; text: string; size: number }>();
  private used = 0;
  private prefix: string;
  private ttl: number;
  private max: number;
  constructor(prefix: string, ttl = 120000, max = 16 * 1024 * 1024) {
    this.prefix = prefix;
    this.ttl = ttl;
    this.max = max;
  }
  private drop(key: string) {
    const e = this.entries.get(key);
    if (e) {
      this.used -= e.size;
      this.entries.delete(key);
    }
  }
  private sweep() {
    for (const [key, r] of this.entries) if (Date.now() >= r.until) this.drop(key);
  }
  put(value: T) {
    const text = JSON.stringify(value);
    const size = Buffer.byteLength(text);
    insist(size <= this.max, "Plan or receipt too large. Use smaller batches or a MIDI file.");
    this.sweep();
    while (this.entries.size >= 64 || this.used + size > this.max) this.drop(this.entries.keys().next().value!);
    const key = token(this.prefix);
    this.entries.set(key, { until: Date.now() + this.ttl, text, size });
    this.used += size;
    return key;
  }
  get(key: unknown, consume = false): T {
    this.sweep();
    const k = String(key),
      value = this.entries.get(k);
    insist(value, "No current ticket here. Inspect again. Never replay a write after a missing receipt.");
    if (consume) this.drop(k);
    return JSON.parse(value.text) as T;
  }
  reset() {
    this.entries.clear();
    this.used = 0;
  }
}

export class Details {
  private items = new Tickets<Args>("d", 300000, 24 * 1024 * 1024);
  reset() {
    this.items.reset();
  }
  hold(out: Args) {
    const { _image, _audio, _clips, ...data } = out;
    try {
      return this.items.put(data);
    } catch {
      return undefined;
    }
  }
  read(a: Args): Outcome {
    try {
      let data: unknown = this.items.get(a.ref);
      for (const key of (a.path as string[] | undefined) ?? []) {
        insist(
          typeof data === "object" &&
            data !== null &&
            Object.hasOwn(data, key) &&
            !["__proto__", "prototype", "constructor"].includes(key),
          "Choose an existing receipt field.",
        );
        data = (data as Args)[key];
      }
      if (Array.isArray(data)) {
        const off = Number(a.offset ?? 0),
          end = off + Number(a.limit ?? 40);
        return {
          status: "observed",
          ref: a.ref,
          total: data.length,
          offset: off,
          more: data.length > end,
          data: data.slice(off, end),
        };
      }
      if (a.limit !== undefined || a.offset !== undefined)
        return problem("detail_page", "Choose an array with path to page it.");
      if (Buffer.byteLength(JSON.stringify(data)) > 512 * 1024 && data && typeof data === "object")
        return { status: "observed", ref: a.ref, choosePath: true, keys: Object.keys(data) };
      return { status: "observed", ref: a.ref, data };
    } catch (e) {
      return problem("detail", String(e));
    }
  }
}

function difference(row: Args) {
  const b = (row.before ?? {}) as Args,
    a = (row.after ?? {}) as Args;
  const names = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter(
    (k) => stable(b[k]) !== stable(a[k]),
  );
  const from: Args = {},
    to: Args = {};
  for (const key of names) {
    if (["id", "content", "digest", "sha256"].includes(key)) continue;
    if (JSON.stringify([b[key], a[key]]).length > 150) continue;
    if (b[key] !== undefined) from[key] = b[key];
    if (a[key] !== undefined) to[key] = a[key];
  }
  return { id: row.id ?? row.kind, name: a.name ?? b.name, changed: names, from, to };
}
export function compactWrite(out: Outcome, details: Details, plan?: string): Outcome {
  if (!["observed", "verified", "preview"].includes(out.status)) return out;
  const ref = details.hold(out);
  const evidence = fields(
    out,
    "source inLogic audioVerified savedByLogic packageWritten diskOnly output outputDigest candidateSHA256 sampler resumeFile project code warnings range sequences pending partial digest projectDataSHA256 readyForReview readyForDelivery productionAccepted blockers packageChecked delivered target evidence",
  );
  const result: Outcome = { status: out.status, ...evidence, ref, plan };
  if (!ref) result.detailUnavailable = true;
  const changes = list(out.changes);
  const diff = out.diff as Args | undefined;
  if (diff) {
    const counts: Args = {};
    for (const row of changes) {
      const name = String(row.operation);
      counts[name] = Number(counts[name] ?? 0) + 1;
    }
    result.operations = counts;
    if (out.status !== "verified") {
      const full: Args = {};
      for (const k of ["tracks", "regions", "returns", "maps", "output"]) {
        const v = k === "output" ? (diff.output ? [diff.output as Args] : []) : list(diff[k]);
        if (!v.length) continue;
        full[k] = v.slice(0, 12).map(difference);
        if (v.length > 12) full[k + "Total"] = v.length;
      }
      result.changes = full;
    }
    if (list(out.media).length) result.mediaCount = list(out.media).length;
    const manual = changes.filter((x) => x.manualEvents || list(x.conflicts).length);
    if (manual.length) result.manual = manual.map((x) => fields(x, "region manualEvents conflicts"));
    if (out.mix) {
      const mix = out.mix as Args;
      result.mix = {
        ...fields(mix, "unmapped skipped warnings"),
        deferred: list(mix.mapped)
          .filter((x) => Array.isArray(x.deferred) && x.deferred.length)
          .map((x) => fields(x, "name track deferred")),
      };
    }
  } else {
    if (changes.length) result.changes = changes.slice(0, 16);
    if (changes.length > 16) result.totalChanges = changes.length;
    if (out.evidence) result.evidence = out.evidence;
    if (out.results) result.checked = list(out.results).length;
  }
  return result;
}
export function noteTable(result: Outcome, details: Details) {
  const events = list(result.events),
    r = result.region as Args | undefined;
  if (!r || !events.every((x) => x.type === "note" && x.subTick === 0)) return result;
  return {
    status: result.status,
    source: result.source,
    inLogic: false,
    digest: result.digest,
    region: r.id,
    offset: result.offset,
    total: r.events,
    more: result.more,
    nextOffset: result.nextOffset,
    ref: details.hold(result),
    columns: ["tick", "pitch", "duration", "velocity", "channel"],
    ppq: 960,
    noteRows: events.map((x) => [x.tick, x.pitch, x.duration, x.velocity, x.channel]),
  };
}

type SavedRequest = { tool: string; args: Args };
export class ShortPlans {
  private cache = new Tickets<SavedRequest>("q");
  reset() {
    this.cache.reset();
  }
  async run(
    tool: string,
    a: Args,
    details: Details,
    execute: (args: Args) => Promise<Outcome>,
  ): Promise<Outcome> {
    const { reply, ...args } = a;
    const delivery = tool === "production" && ["previewDelivery", "deliver"].includes(String(a.action));
    const action = delivery ? "deliver" : tool === "production" ? "build" : "commit";
    const preview = delivery ? "previewDelivery" : "preview";
    if (a.action === action && String(a.plan).startsWith("q_")) {
      let known: SavedRequest;
      try {
        insist(
          a.confirm === true && Object.keys(args).every((k) => ["action", "plan", "confirm"].includes(k)),
          "Use only the exact plan and confirm. No input overrides.",
        );
        known = this.cache.get(a.plan, true);
        insist(known.tool === tool && known.args.action === preview, "This plan belongs to a different tool.");
      } catch (e) {
        return problem("short_plan", String(e));
      }
      const out = await execute({ ...known.args, action, confirm: true });
      return reply === "full" ? out : compactWrite(out, details);
    }
    const result = await execute(args);
    if (tool === "score" && a.action === "events" && reply === "brief") return noteTable(result, details);
    if (reply !== "brief" || ![preview, action].includes(String(a.action))) return result;
    if (a.action === preview && typeof result.plan === "string" && result.status === "observed") {
      try {
        const plan = this.cache.put({ tool, args: { ...args, plan: result.plan } });
        return { ...compactWrite(result, details, plan), expiresInSeconds: 120 };
      } catch (e) {
        return problem("short_plan", String(e));
      }
    }
    return compactWrite(result, details);
  }
}
