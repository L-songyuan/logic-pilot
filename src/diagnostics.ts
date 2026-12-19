import { createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { type Args, validate } from "./catalog.ts";
import type { Outcome } from "./bridge.ts";
import {
  outcomeFacts,
  rememberDocument,
  requestFacts,
  route,
  trace,
  type Scope,
  type Trace,
} from "./diagnostic-events.ts";

// Separate from the recovery journal. No paths from tool arguments are ever
// opened here. Only the installed user's private diagnostics DB is writable.
const hour = 3600000,
  retentionHours = 720,
  maxEvents = 30000;
const base = () => join(homedir(), "Library", "Application Support", "Logic Pilot");
const failure = (code: string): Outcome => ({
  status: "refused",
  code,
  dispatched: [],
  message:
    "Local diagnostics unavailable. Check the diagnostics switch, owner, permissions and storage. No Logic action requested.",
});
function directory(path: string, privateOnly: boolean) {
  const d = lstatSync(path);
  if (!d.isDirectory() || d.uid !== process.getuid!() || d.mode & (privateOnly ? 0o077 : 0o022))
    throw Error("directory");
}
function checkFile(path: string) {
  const f = lstatSync(path);
  if (!f.isFile() || f.uid !== process.getuid!() || f.nlink !== 1 || f.mode & 0o077) throw Error("file");
}
function openStore(root: string, readOnly: boolean, query: boolean) {
  const dir = join(root, "Diagnostics");
  const path = join(dir, "operations.sqlite");
  if ((query || readOnly) && !lstatSync(path, { throwIfNoEntry: false })) {
    if (lstatSync(root, { throwIfNoEntry: false })) directory(root, false);
    if (lstatSync(dir, { throwIfNoEntry: false })) directory(dir, true);
    return;
  }
  if (!readOnly) mkdirSync(root, { recursive: true, mode: 0o700 });
  directory(root, false);
  if (!readOnly) mkdirSync(dir, { recursive: true, mode: 0o700 });
  directory(dir, true);
  if (!readOnly) {
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
  }
  checkFile(path);
  for (const ext of ["-wal", "-shm", "-journal"]) {
    const f = lstatSync(path + ext, { throwIfNoEntry: false });
    if (f) checkFile(path + ext);
  }
  // Lazy loading keeps the other tools usable on a build without SQLite.
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const db = new sqlite.DatabaseSync(path, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout=110; PRAGMA trusted_schema=OFF;");
    const { schema, app, populated } = db
      .prepare(
        "SELECT user_version AS schema,application_id AS app,EXISTS(SELECT 1 FROM sqlite_schema) AS populated FROM pragma_user_version,pragma_application_id",
      )
      .get()!;
    if (schema === 1) {
      if (app !== 0x4c504447) throw Error("foreign database");
    } else if (schema !== 0 || app !== 0 || readOnly || populated) {
      throw Error("schema");
    }
    if (!readOnly) {
      db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON; PRAGMA wal_autocheckpoint=128; PRAGMA max_page_count=16384;",
      );
      if (schema === 0)
        db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE IF NOT EXISTS settings (
            id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, epoch INTEGER NOT NULL,
            salt TEXT NOT NULL
          ) STRICT;
          INSERT OR IGNORE INTO settings VALUES (1,1,0,hex(randomblob(32)));
          CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY AUTOINCREMENT, started INTEGER NOT NULL, version TEXT,
            entry TEXT, run TEXT, task TEXT, projectKey TEXT, sessionKey TEXT, tool TEXT,
            operation TEXT, status TEXT DEFAULT 'pending', issue TEXT, elapsedMs INTEGER,
            waitMs INTEGER, facts TEXT NOT NULL
          ) STRICT;
          CREATE INDEX IF NOT EXISTS events_time ON events(started);
          CREATE TRIGGER IF NOT EXISTS cap_events AFTER INSERT ON events WHEN NEW.id>${maxEvents}
            BEGIN DELETE FROM events WHERE id<=NEW.id-${maxEvents}; END;
          PRAGMA application_id=0x4c504447;
          PRAGMA user_version=1;
          COMMIT;
        `);
    }
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
type Prefs = { enabled: number; epoch: number; salt: string };
const entries = ["mcp", "resource", "cli", "panel", "protocol", "script"] as const;
type Entry = (typeof entries)[number];
type Pending = {
  id: number;
  epoch: number;
  tool: string;
  request: Args;
  before: Scope;
  trace: Trace;
  projectKey: string | null;
};
const prefs = (db: DatabaseSync) => db.prepare("SELECT * FROM settings WHERE id=1").get() as Prefs;
const stamp = (v: unknown) => (typeof v === "string" && v.length > 0 && v.length <= 4096 ? v : undefined);
function projectPath(v: unknown) {
  const path = stamp(v);
  if (!path || !isAbsolute(path) || !/[.]logicx\/?$/i.test(path)) return;
  return normalize(path).replace(/\/$/, "").normalize("NFC");
}
const prune = (db: DatabaseSync) =>
  db
    .prepare("DELETE FROM events WHERE started<? OR id <= (SELECT max(id) FROM events)-?")
    .run(Date.now() - hour * retentionHours, maxEvents);
const limits = { retentionHours, maxEvents };
export class Diagnostics {
  private root: string;
  private version: string;
  private readOnly: boolean;
  private off: boolean;
  private db?: DatabaseSync;
  private run = randomBytes(8).toString("hex");
  private dropped = 0;
  private salt = "";
  private aliases = new Map<string, string>();
  private previous = new Map<string, string>();
  private nextPurge = 0;
  constructor(
    version: string,
    root = base(),
    readOnly = process.env.LOGIC_PILOT_READ_ONLY === "1",
    off = process.env.LOGIC_PILOT_DIAGNOSTICS === "0",
  ) {
    this.root = root;
    this.version = version;
    this.readOnly = readOnly;
    this.off = off;
  }
  private store(query = false) {
    if (this.off) return;
    if (this.db) return this.db;
    // SQLite can report BUSY immediately when two new processes enable WAL
    // on the same empty file. Reopen only the logger, never the tool call.
    for (let attempt = 0; ; attempt++) {
      try {
        return (this.db = openStore(this.root, this.readOnly, query));
      } catch (error) {
        if (attempt >= 2 || ((error as { errcode?: number }).errcode ?? 0) % 256 !== 5) throw error;
      }
    }
  }
  close() {
    try {
      this.db?.close();
    } catch {}
    this.db = undefined;
  }
  private refresh(config: Prefs) {
    if (this.salt === config.salt) return;
    this.salt = config.salt;
    this.aliases.clear();
    this.previous.clear();
  }
  private key(kind: string, v: unknown) {
    const raw = stamp(v);
    return raw
      ? createHmac("sha256", this.salt)
          .update(kind + "\0" + raw)
          .digest("hex")
          .slice(0, 16)
      : null;
  }
  private link(raw: unknown, key: string) {
    const v = stamp(raw);
    if (!v) return;
    if (this.aliases.size >= 512) this.aliases.delete(this.aliases.keys().next().value!);
    this.aliases.set(v, key);
  }
  private project(a: Args, scope: Scope) {
    const explicit = this.key("path", projectPath(a.source));
    if (explicit) return explicit;
    for (const v of [a.project, a.session, a.plan, a.ticket, a.receipt, scope.project]) {
      const id = stamp(v);
      if (!id) continue;
      const known = this.aliases.get(id);
      if (known) return known;
      if (v === a.project || v === scope.project) return this.key("live", id);
    }
    return null;
  }
  private start(name: string, a: Args, entry: Entry, before: Scope): Pending | undefined {
    const db = this.store();
    if (!db) return;
    const config = prefs(db);
    if (!config.enabled) return;
    this.refresh(config);
    const now = Date.now();
    if (now >= this.nextPurge) {
      prune(db);
      this.nextPurge = now + hour;
    }
    const { tool, operation } = route(name, a);
    const request = requestFacts(name, a);
    if (tool === "logic_bounce" && typeof a.bounceId === "string")
      request.bounceKey = this.key("bounce", a.bounceId.toLowerCase());
    const projectKey = this.project(a, before);
    // A killed call remains pending. Never recreate a row cleared or disabled
    // by another process while this operation was running.
    const row = db
      .prepare(
        "INSERT INTO events(started,version,entry,run,task,projectKey,sessionKey,tool,operation,facts) SELECT ?,?,?,?,?,?,?,?,?,? FROM settings WHERE enabled=1 AND epoch=?",
      )
      .run(
        now,
        this.version,
        entries.includes(entry) ? entry : "unknown",
        this.run,
        this.key("job", before.job),
        projectKey,
        this.key("session", a.session),
        tool,
        operation,
        JSON.stringify(request),
        config.epoch,
      );
    if (!row.changes) return;
    const id = Number(row.lastInsertRowid);
    return {
      id,
      tool,
      request,
      before,
      projectKey,
      epoch: config.epoch,
      trace: { start: performance.now(), nativeCalls: 0, nativeMs: 0, slowestMs: 0, activations: 0 },
    };
  }
  private finish(p: Pending, a: Args, out: Outcome, scope: Scope) {
    const db = this.db;
    if (!db) return;
    const t = p.trace;
    const elapsed = Math.round(performance.now() - t.start);
    const config = prefs(db);
    if (!config.enabled || config.epoch !== p.epoch) return;
    rememberDocument(t, out);
    if (t.document && t.live) {
      try {
        const tag = this.key("path", projectPath(fileURLToPath(t.document)));
        if (tag) this.link(t.live, tag);
      } catch {
        /* Ignore invalid host URLs. */
      }
    }
    const explicit = projectPath(a.source) ?? projectPath(out.master) ?? projectPath(out.path);
    const projectKey =
      this.key("path", explicit) ??
      this.project(a, {}) ??
      this.project({ project: out.project ?? t.live }, {}) ??
      this.project({}, scope) ??
      p.projectKey;
    if (projectKey) {
      for (const token of [out.session, out.plan, out.ticket, out.receipt]) this.link(token, projectKey);
    }
    const { status, issue, facts } = outcomeFacts(p.tool, a, out, t, scope);
    if (
      out.status === "observed" &&
      typeof out.revision === "string" &&
      ["logic_state", "logic_snapshot", "logic_tracks", "logic_regions", "logic_score"].includes(p.tool)
    ) {
      const k = p.tool + "/" + projectKey;
      if (this.previous.get(k) === out.revision) facts.sameRead = true;
      if (this.previous.size >= 256) this.previous.clear();
      this.previous.set(k, out.revision);
    }
    if (p.tool === "logic_bounce" || (p.tool === "logic_files" && a.action === "save")) {
      const id = out.bounceId ?? (out.details as Args | undefined)?.bounceId;
      if (typeof id === "string") facts.bounceKey = this.key("bounce", id.toLowerCase());
    }
    if (p.tool === "logic_listen" && (a.action === "blind" || a.action === "reveal"))
      facts.trial = this.key("trial", out.ticket ?? a.ticket);
    const row = db
      .prepare(
        "UPDATE events SET task=?,projectKey=?,sessionKey=?,status=?,issue=?,elapsedMs=?,waitMs=?,facts=? WHERE id=? AND EXISTS (SELECT 1 FROM settings WHERE enabled=1 AND epoch=?)",
      )
      .run(
        this.key("job", scope.job ?? p.before.job),
        projectKey,
        this.key("session", out.session ?? a.session),
        status,
        issue ?? null,
        elapsed,
        t.waitMs ?? null,
        JSON.stringify({ ...p.request, ...facts }),
        p.id,
        p.epoch,
      );
    return row.changes && issue ? p.id : undefined;
  }
  // All instrumentation is best effort. A full disk, stale schema, permission
  // problem or busy database must never change or repeat a Logic operation.
  async record(
    name: string,
    a: Args,
    entry: Entry,
    scope: () => Scope,
    execute: () => Promise<Outcome>,
  ): Promise<Outcome> {
    if (this.off || this.readOnly || name === "logic_diagnostics") return execute();
    let p: Pending | undefined;
    try {
      p = this.start(name, a, entry, scope());
    } catch {
      this.dropped++;
    }
    if (!p) return execute();
    let out: Outcome;
    try {
      out = await trace.run(p.trace, execute);
    } catch (e) {
      try {
        this.finish(p, a, { status: "uncertain", code: "engine_exception" }, scope());
      } catch {
        this.dropped++;
      }
      throw e;
    }
    try {
      const diagnosticId = this.finish(p, a, out, scope());
      if (diagnosticId && ["partial", "uncertain", "refused", "failed", "unverified"].includes(out.status))
        return { ...out, diagnosticId };
    } catch {
      this.dropped++;
    }
    return out;
  }
  // Controls are local CLI operations only, never exposed as MCP write tools.
  control(op: string, confirm: boolean): Outcome {
    if (!confirm || !["enable", "disable", "clear"].includes(op))
      return {
        status: "refused",
        code: "diagnostics_control",
        message: "Choose diagnostics enable, disable or clear and supply --confirm.",
      };
    if (this.off || this.readOnly) return failure("diagnostics_control");
    try {
      const db = this.store()!;
      if (op === "clear") {
        db.exec(
          "BEGIN IMMEDIATE;DELETE FROM events;UPDATE settings SET epoch=epoch+1,salt=hex(randomblob(32));COMMIT;",
        );
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } else db.prepare("UPDATE settings SET enabled=?,epoch=epoch+1").run(op === "enable" ? 1 : 0);
      return { status: "verified", enabled: !!prefs(db).enabled, cleared: op === "clear" };
    } catch {
      this.close();
      return failure("diagnostics_storage");
    }
  }
  query(a: Args): Outcome {
    if (validate("logic_diagnostics", a)) return failure("invalid_arguments");
    try {
      const db = this.store(true);
      const config = db && prefs(db);
      if (config) this.refresh(config);
      const common = {
        status: "observed",
        ...limits,
        version: this.version,
        initialized: !!db,
        enabled: !this.off && !this.readOnly && (!config || !!config.enabled),
        persistentlyEnabled: config ? !!config.enabled : undefined,
        environmentOff: this.off,
        readOnly: this.readOnly,
        droppedThisRun: this.dropped,
      };
      if (a.action === "status")
        return {
          ...common,
          stored:
            db
              ?.prepare("SELECT count(*) AS n FROM events WHERE started>=?")
              .get(Date.now() - hour * retentionHours)?.n ?? 0,
        };
      if (this.off) return failure("diagnostics_off");
      if (!db) return { ...common, total: 0, events: [] };
      return { ...common, ...report(db, a, this.key("path", projectPath(a.source))) };
    } catch {
      return failure("diagnostics_storage");
    }
  }
}

// All identifiers in SQL are constants from this module. Filters are bound,
// and the next page uses a stable ID even when other sessions append events.
function report(db: DatabaseSync, a: Args, sourceKey: string | null) {
  const now = Date.now();
  const hours = Number(a.hours ?? (a.eventId ? retentionHours : 24));
  const args: SQLInputValue[] = [now - hours * hour];
  const where = ["started>=?"];
  for (const key of ["tool", "operation", "run", "task", "sessionKey", "projectKey"]) {
    const value = key === "projectKey" ? (sourceKey ?? a.projectKey) : a[key];
    if (typeof value === "string") {
      where.push(key + "=?");
      args.push(value);
    }
  }
  const pending = "(status='pending' AND started<" + (now - 300000) + ")";
  const attention = "(issue IS NOT NULL OR " + pending + ")";
  if (a.issuesOnly) where.push(attention);
  if (a.eventId) {
    where.push("id=?");
    args.push(Number(a.eventId));
  }
  if (a.before) {
    where.push("id<?");
    args.push(Number(a.before));
  }
  const from = " FROM events WHERE " + where.join(" AND ");
  const field = (k: string) => "json_extract(facts,'$." + k + "')";
  const count = (k: string) => "coalesce(sum(" + field(k) + "),0)";
  const scope =
    "Local tool calls only. Times are UTC. Pending means no final receipt. A pending call older than five minutes is flagged for review. Never infer a write or retry without checking the host.";
  if (a.action === "events") {
    const limit = Number(a.limit ?? 12);
    const rows = db
      .prepare("SELECT *, " + attention + " AS attention" + from + " ORDER BY id DESC LIMIT ?")
      .all(...args, limit + 1);
    const events = rows.slice(0, limit).map((row) => {
      const { started, attention, facts, ...fields } = row;
      return {
        ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null)),
        time: new Date(Number(started)).toISOString(),
        needsReview: !!attention,
        details: JSON.parse(String(facts)),
      };
    });
    return {
      hours,
      events,
      more: rows.length > limit,
      nextBefore: rows.length > limit ? rows[limit - 1].id : undefined,
      scope,
    };
  }
  db.exec("BEGIN");
  try {
    const all = (sql: string) => db.prepare(sql).all(...args);
    const same = `count(*) FILTER(WHERE ${field("unchanged")} OR ${field("sameRead")})`;
    const totals = db
      .prepare(
        `
      SELECT count(*) total, count(DISTINCT run) connections, count(DISTINCT task) tasks,
        count(DISTINCT projectKey) projects, count(*) FILTER(WHERE ${attention}) needsReview,
        count(*) FILTER(WHERE status='pending') pending, count(*) FILTER(WHERE elapsedMs>=1000) overOneSecond,
        ${count("archivedFiles")} archivedFiles, ${count("quarantinedFiles")} quarantinedFiles,
        ${count("restoredFiles")} restoredFiles, ${count("deltaRead")} deltaReads,
        count(DISTINCT ${field("bounceKey")}) bounceJobs,
        coalesce(max(waitMs),0) maxQueueMs, ${same} sameReads, ${count("audioBytes")} audioBytes,
        ${count("reviewMoves")} reviewMoves, ${count("remainingMoves")} unsentMoves,
        count(*) FILTER(WHERE ${field("sourceVerified")} AND ${field("origin")}='logic_process_output') verifiedOutputReceipts
      ${from}`,
      )
      .get(...args);
    const statuses = Object.fromEntries(
      all(`SELECT status,count(*) n ${from} GROUP BY status`).map((r) => [r.status, r.n]),
    );
    const entries = Object.fromEntries(
      all(`SELECT entry,count(*) n ${from} GROUP BY entry`).map((r) => [r.entry, r.n]),
    );
    const steps =
      all(`SELECT json_extract(s.value,'$.tool') tool, json_extract(s.value,'$.operation') operation,
        json_extract(s.value,'$.status') status, count(*) calls
        FROM (SELECT facts ${from}) e,json_each(e.facts,'$.steps') s
        GROUP BY tool,operation,status ORDER BY calls DESC LIMIT 24`);
    const qualityCodes = (key: "issuesByCode" | "warningsByCode") =>
      Object.fromEntries(
        all(`SELECT c.key AS code, sum(c.value) n FROM (SELECT facts ${from}) e,json_each(e.facts,'$.quality.${key}') c
           GROUP BY c.key ORDER BY n DESC`).map((r) => [r.code, r.n]),
      );
    const issuesByCode = qualityCodes("issuesByCode");
    const warningsByCode = qualityCodes("warningsByCode");
    const phases =
      all(`SELECT ${field("stage")} stage, ${field("decision")} decision, count(*) reports, max(id) lastId
      ${from} AND ${field("reported")} AND ${field("stage")} IS NOT NULL
      GROUP BY stage,decision ORDER BY lastId DESC LIMIT 10`);
    const audio = all(`SELECT ${field("origin")} origin, count(*) replies, ${count("audioBytes")} bytes
      ${from} AND ${field("origin")} IS NOT NULL GROUP BY origin ORDER BY replies DESC`);
    const recent =
      all(`SELECT run,projectKey,task, count(*) calls, sum(${attention}) needsReview, max(id) lastId
      ${from} GROUP BY run,projectKey,task ORDER BY lastId DESC LIMIT 8`);
    const problems = all(`SELECT tool,operation, coalesce(issue,'unfinished') issue, ${field("reason")} reason,
      count(*) calls,max(id) lastId ${from} AND ${attention}
      GROUP BY tool,operation,issue,reason ORDER BY calls DESC,lastId DESC LIMIT 10`);
    const frequent = all(`SELECT tool,operation, count(*) calls, round(avg(elapsedMs),1) avgMs,
      max(elapsedMs) maxMs, ${same} sameReads ${from} GROUP BY tool,operation ORDER BY calls DESC,maxMs DESC LIMIT 10`);
    const quality = all(`SELECT id,status,operation, ${field("productionAccepted")} accepted,
       ${field("quality.issues")} issues,${field("quality.mutedPerformances")} muted,
       ${field("quality.longAudio")} longAudio,${field("quality.responses")} responses,
       ${field("controlledSolos")} controlledSolos, ${field("soloPending")} soloPending,
       ${field("alignment.confidence")} confidence, ${field("probeKind")} probe,${field("responseVerified")} responseVerified
       ${from} AND tool='logic_production' AND operation IN ('audit','certify','probe','deliver') ORDER BY id DESC LIMIT 8`);
    const slowest = all(`SELECT id,tool,operation,elapsedMs,waitMs ${from}
      AND elapsedMs IS NOT NULL ORDER BY elapsedMs DESC LIMIT 5`);
    return {
      hours,
      ...totals,
      statuses,
      entries,
      steps,
      issuesByCode,
      warningsByCode,
      problems,
      frequent,
      slowest,
      recent,
      phases,
      audio,
      quality,
      scope,
    };
  } finally {
    db.exec("COMMIT");
  }
}
