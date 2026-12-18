import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { Diagnostics } from "../src/diagnostics.ts";
import { observeNative, sessionResult } from "../src/diagnostic-events.ts";
import { safe, validate } from "../src/catalog.ts";
import { connect } from "./client.mjs";

const privateText = "UNIQUE_PRIVATE_DIALOGUE_71239";
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "lp-diag-")),
    root = join(home, "Library/Application Support/Logic Pilot"),
    dir = join(root, "Diagnostics"),
    file = join(dir, "operations.sqlite");
  const handles = [];
  function fresh(ro = false, off = false) {
    const d = new Diagnostics("test", root, ro, off);
    handles.push(d);
    return d;
  }
  const env = { HOME: home, LOGIC_PILOT_DIAGNOSTICS: "1", LOGIC_PILOT_READ_ONLY: "0" };
  t.after(() => {
    for (const d of handles) d.close();
    rmSync(home, { recursive: true, force: true });
  });
  const cli = (...args) =>
    spawnSync(process.execPath, [fileURLToPath(new URL("../dist/main.mjs", import.meta.url)), ...args], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
  return { home, root, dir, file, fresh, env, cli };
}
const record = (d, tool, args, out, job = {}) =>
  d.record(
    "logic_" + tool,
    args,
    "mcp",
    () => job,
    async () => out,
  );
const rows = (d, opts = {}) => d.query({ action: "events", ...opts }).events;
const summary = (d, opts = {}) => d.query({ action: "summary", ...opts });

test("bounded cross-process history with CLI-only controls, connection and task isolation", async (t) => {
  const f = fixture(t);
  const [a, b] = await Promise.all([connect({ env: f.env }), connect({ env: f.env })]);
  t.after(async () => {
    await a.close();
    await b.close();
  });
  assert.equal((await a.call("diagnostics", { action: "status" })).stored, 0);
  const tool = (await a.client.listTools()).tools.find((x) => x.name === "logic_diagnostics");
  assert(tool.annotations.readOnlyHint);
  assert(!tool.inputSchema.properties.action.enum.includes("clear"));
  assert.equal(
    (
      await a.call("progress", {
        action: "begin",
        display: "manual",
        title: privateText,
        total: 2,
        milestone: { stage: "plan" },
      })
    ).status,
    "verified",
  );
  const [mark, bad] = await Promise.all([
    a.call("progress", {
      action: "update",
      done: 1,
      note: privateText,
      milestone: {
        stage: "soundDesign",
        method: "localScript",
        decision: "recheckNeeded",
        expectedEvents: 17,
        actualEvents: 14,
      },
    }),
    b.call("mode", { action: privateText }),
  ]);
  assert.equal(mark.status, "verified");
  assert.equal(bad.code, "invalid_arguments");
  assert(Number.isSafeInteger(bad.diagnosticId));
  await a.call("progress", { action: "finish", note: privateText });
  const report = await b.call("diagnostics", { action: "summary" });
  assert.deepEqual([report.total, report.connections, report.tasks, report.needsReview], [4, 2, 1, 2]);
  const recent = await b.call("diagnostics", { action: "events", issuesOnly: true });
  assert(!JSON.stringify(recent).includes(privateText));
  assert.equal(recent.events.length, 2);
  const milestone = recent.events.find((e) => e.task);
  assert.equal(milestone.details.expectedEvents, 17);
  assert.equal(milestone.details.stage, "soundDesign");
  assert.equal((await b.call("diagnostics", { action: "events", task: milestone.task })).events.length, 3);
  const failure = await a.call("diagnostics", { action: "events", eventId: bad.diagnosticId });
  assert.equal(report.phases.find((p) => p.stage === "soundDesign").decision, "recheckNeeded");
  assert.equal(failure.events[0].issue, "invalid_arguments");
  assert.equal(failure.events[0].details.reason, "unexpected_field");
  assert.equal(failure.events[0].details.dispatchCount, 0);
  assert.equal(f.cli("diagnostics", "clear").status, 2);
  assert.equal(f.cli("diagnostics", "disable", "--confirm").status, 0);
  await a.call("mode", {});
  assert.equal(JSON.parse(f.cli("diagnostics", "summary").stdout).total, 4);
  assert.equal(f.cli("diagnostics", "enable", "--confirm").status, 0);
  await b.call("mode", {});
  const page = JSON.parse(f.cli("call", "diagnostics", JSON.stringify({ action: "events", limit: 2 })).stdout);
  assert.equal(page.events[0].details.native.calls, 1);
  assert(page.more);
  assert.equal((await a.call("diagnostics", { action: "events", before: page.nextBefore })).events.length, 3);
  assert.equal(f.cli("diagnostics", "clear", "--confirm").status, 0);
  assert.equal((await a.call("diagnostics", { action: "summary" })).total, 0);
});
test("only bounded facts survive, even in database pages, sidecars, nested failures and invalid requests", async (t) => {
  const f = fixture(t),
    d = f.fresh();
  const secret = privateText,
    source = join(f.home, secret + ".logicx");
  const a = {
    action: "commit",
    source,
    project: secret,
    plan: secret,
    edits: [{ op: "replace", name: secret, noteRows: [[12345, 63, 240, 42]] }, { op: secret }],
    notes: [secret],
    steps: [secret],
  };
  await d.record(
    "logic_session",
    a,
    "mcp",
    () => ({ job: secret }),
    async () => {
      sessionResult("batch", "apply", { status: "partial", message: secret, code: "unverified_move" });
      return {
        status: "partial",
        message: secret,
        code: "unverified_move",
        name: secret,
        ref: secret,
        session: secret,
        details: { input: secret },
        partialBatch: {
          verified: Array(8).fill(secret),
          review: [secret],
          unsent: Array(11).fill(secret),
          changes: Array(9).fill(secret),
        },
      };
    },
  );
  await record(
    d,
    "hear",
    { action: "audition", project: secret, durationMs: 1000, expectedName: secret },
    {
      status: "uncertain",
      code: secret,
      diagnostic: secret,
      details: { clockChecks: 120, stopConfirmed: false, audioDiscarded: true, blockingWindow: secret },
    },
  );
  await record(
    d,
    "hear",
    { action: "listen", project: secret },
    {
      status: "verified",
      sourceVerified: true,
      source: "logic_process_output",
      _audio: Buffer.from(secret).toString("base64"),
      _image: secret,
      receipt: secret,
    },
  );
  await record(
    d,
    secret,
    { action: secret, milestone: { decision: secret } },
    { status: secret, code: secret, issue: secret },
  );
  const r = rows(d);
  assert.equal(r[0].tool, "unknown");
  assert.equal(r[1].details.audioBytes, Buffer.byteLength(secret));
  assert.equal(summary(d).audio[0].origin, "logic_process_output");
  assert.equal(r[2].details.stopConfirmed, false);
  assert.equal(r[2].details.blockingWindow, true);
  assert.equal(r[3].details.completedMoves, 8);
  assert.equal(r[3].details.recoveryCandidates, 9);
  assert.deepEqual(r[3].details.editKinds, { replace: 1 });
  assert.equal(r[3].details.steps[0].operation, "apply");
  const s = summary(d);
  assert.deepEqual(
    [s.total, s.needsReview, s.reviewMoves, s.unsentMoves, s.verifiedOutputReceipts],
    [4, 3, 1, 11, 1],
  );
  assert.equal(statSync(f.dir).mode & 0o777, 0o700);
  for (const file of readdirSync(f.dir)) {
    const path = join(f.dir, file);
    assert.equal(statSync(path).mode & 0o077, 0);
    for (const raw of [secret, Buffer.from(secret).toString("base64"), f.home, "12345,63,240,42"]) {
      assert(!readFileSync(path).includes(raw));
      assert(!JSON.stringify([r, s]).includes(raw));
    }
  }
});
test("live project and normalized .logicx are linked across launches without storing a path", async (t) => {
  const f = fixture(t),
    d = f.fresh(),
    project = "p_demo",
    source = join(f.home, "Café.logicx");
  const windows = [{ arrange: true, window: "w", document: pathToFileURL(source).href }];
  const snap = { status: "observed", project, windows, arrangeWindow: "w", revision: "same" };
  await record(d, "state", {}, snap);
  await record(d, "state", {}, snap);
  await record(d, "session", { action: "open", project }, { status: "observed", session: "s_A" });
  await record(d, "session", { action: "delta", session: "s_A" }, { status: "observed", session: "s_A" });
  const other = f.fresh();
  await record(
    other,
    "score",
    { action: "inspect", source: source.normalize("NFD") + "/" },
    { status: "observed" },
  );
  await record(other, "score", { action: "inspect", source: source + "2.logicx" }, { status: "observed" });
  const r = summary(other, { source });
  assert.deepEqual([r.total, r.sameReads, r.connections, r.projects], [5, 1, 2, 1]);
  assert.equal(rows(d, { projectKey: r.recent[0].projectKey }).length, 5);
  assert.equal(rows(d, { sessionKey: rows(d, { tool: "logic_session" })[0].sessionKey }).length, 2);
  const prior = r.recent[0].projectKey;
  assert(other.control("clear", true).cleared);
  await record(d, "state", {}, snap);
  assert.notEqual(rows(d)[0].projectKey, prior);
});
test("exits leave reviewable pending rows, and a concurrent clear cannot resurrect an in-flight call", async (t) => {
  const f = fixture(t),
    d = f.fresh();
  const script =
    'import {Diagnostics} from "./src/diagnostics.ts"; const d=new Diagnostics("test",undefined,false,false); await d.record("logic_batch",{action:"apply"},"cli",()=>({}),async()=>process.exit(31))';
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    { cwd: fileURLToPath(new URL("../", import.meta.url)), env: { ...process.env, ...f.env } },
  );
  assert.equal(child.status, 31, child.stderr.toString());
  assert.equal(rows(d)[0].status, "pending");
  const db = new DatabaseSync(f.file);
  db.exec("update events set started=started-301000");
  db.close();
  assert.equal(rows(d, { issuesOnly: true })[0].issue, undefined);
  assert.equal(summary(d).problems[0].issue, "unfinished");
  const other = f.fresh();
  let complete;
  const slow = d.record(
    "logic_batch",
    { action: "apply" },
    "mcp",
    () => ({}),
    () =>
      new Promise((r) => {
        complete = r;
      }),
  );
  assert.equal(summary(other).pending, 2);
  other.control("clear", true);
  complete({ status: "verified" });
  assert.equal((await slow).status, "verified");
  assert.equal(summary(d).total, 0);
});
test("diagnostics fail open for tool execution, fail closed for unsafe storage and never follow symlinks", async (t) => {
  const f = fixture(t);
  const disabled = f.fresh(false, true),
    ro = f.fresh(true);
  for (const d of [disabled, ro]) {
    await record(d, "state", {}, { status: "observed" });
    assert.equal(d.query({ action: "status" }).enabled, false);
    assert.equal(d.control("enable", true).status, "refused");
    assert(!existsSync(f.file));
  }
  mkdirSync(f.root, { recursive: true, mode: 0o700 });
  symlinkSync(f.home, f.dir);
  const d = f.fresh();
  let calls = 0;
  const run = () =>
    d.record(
      "logic_mode",
      {},
      "cli",
      () => ({}),
      async () => {
        calls++;
        return { status: "verified" };
      },
    );
  assert.deepEqual(await run(), { status: "verified" });
  assert.equal(d.query({ action: "status" }).status, "refused");
  assert(!existsSync(join(f.home, "operations.sqlite")));
  rmSync(f.dir);
  mkdirSync(f.dir, { mode: 0o700 });
  writeFileSync(f.file, "foreign file", { mode: 0o600 });
  assert.deepEqual(await run(), { status: "verified" });
  assert.equal(readFileSync(f.file, "utf8"), "foreign file");
  chmodSync(f.file, 0o644);
  assert.equal(d.query({ action: "status" }).status, "refused");
  assert.equal(calls, 2);
});
test("retention and pagination stay bounded and diagnostic queries do not record themselves", async (t) => {
  const f = fixture(t),
    d = f.fresh();
  const read = () => record(d, "state", {}, { status: "observed" });
  await read();
  const db = new DatabaseSync(f.file);
  db.exec("UPDATE events SET started=started-31*86400000");
  assert.equal(summary(d, { hours: 720 }).total, 0);
  db.prepare(
    "WITH RECURSIVE s(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM s WHERE n<30000) INSERT INTO events(started,run,tool,operation,status,facts) SELECT ?, 'test','logic_mode','call','observed','{}' FROM s",
  ).run(Date.now());
  db.close();
  await read();
  assert.equal(d.query({ action: "status" }).stored, 30000);
  assert.equal(rows(d, { limit: 50 }).length, 50);
  assert.equal(d.query({ action: "events", limit: 51 }).status, "refused");
  assert.equal(f.fresh(true).query({ action: "status" }).stored, 30000);
  for (const args of [
    { action: "clear" },
    { action: "status", hours: 1 },
    { action: "events", before: 0 },
    { action: "events", before: 2, eventId: 1 },
    { action: "summary", source: "unrelated" },
    { action: "summary", run: "secret" },
  ])
    assert(validate("logic_diagnostics", args));
  assert(safe("logic_diagnostics", { action: "events" }));
});
test("nested native metrics are request-local and do not bypass existing consent", async (t) => {
  const d = fixture(t).fresh();
  await Promise.all(
    ["play", "stop"].map((action) =>
      d.record(
        "logic_transport",
        { action },
        "mcp",
        () => ({}),
        async () => {
          const outcome =
            action === "play"
              ? { status: "refused", code: "background_only", dispatched: [] }
              : { status: "verified" };
          return observeNative("transport", { action }, Promise.resolve(outcome));
        },
      ),
    ),
  );
  const r = rows(d);
  assert.equal(r[0].details.native.slowest, "logic_transport.stop");
  assert.equal(r[1].details.native.firstFailure, "logic_transport.play");
  assert.equal(r[1].details.dispatchCount, 0);
});

test("first-use race between independent writers keeps start and finish associated", async (t) => {
  const f = fixture(t);
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const script =
    'import {Diagnostics} from "./src/diagnostics.ts"; const d=new Diagnostics("test"); for(let i=0;i<100;i++)await d.record("logic_mode",{},"cli",()=>({}),async()=>({status:"observed"})); d.close()';
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      const proc = spawn(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", script],
        { cwd: fileURLToPath(new URL("../", import.meta.url)), env: { ...process.env, ...f.env } },
      );
      assert.equal((await once(proc, "exit"))[0], 0);
    }),
  );
  const result = summary(f.fresh());
  assert.deepEqual(
    [result.total, result.connections, result.pending, result.statuses.observed],
    [400, 4, 0, 400],
  );
});
test("timelines distinguish user decisions, evidence, genuine guards and operation failures", async (t) => {
  const d = fixture(t).fresh();
  const scope = { job: "job", project: "p", pause: "editor_takeover" };
  await d.record(
    "logic_progress",
    { action: "status" },
    "panel",
    () => scope,
    async () => ({ status: "observed" }),
  );
  await record(
    d,
    "score",
    { action: "verify" },
    { status: "unverified", verificationIssues: [{ code: "missing_division" }, { code: privateText }] },
  );
  await record(
    d,
    "master",
    { action: "preview" },
    { status: "refused", code: "project_end", range: { overflow: true } },
  );
  await record(
    d,
    "score",
    { action: "preview" },
    {
      status: "refused",
      code: "score_guard",
      message: "Error: Edit 2 (cloneTrack, " + privateText + ") Unknown or forward reference $" + privateText,
    },
  );
  await record(
    d,
    "session",
    { action: "commit" },
    {
      status: "partial",
      issue: { code: "document_check", reason: "package_digest_changed", saveSent: false },
      reason: "package_digest_changed",
    },
  );
  await record(
    d,
    "listen",
    { action: "blind" },
    { status: "observed", ticket: privateText, _clips: ["AQ==", "Ag=="], audioOrigin: "retained_logic_output" },
  );
  await record(
    d,
    "listen",
    { action: "reveal", ticket: privateText },
    { status: "observed", review: { verdict: "keep_both" }, observations: [privateText] },
  );
  const log = rows(d);
  assert.equal(log[0].details.trial, log[1].details.trial);
  assert.equal(log[0].details.verdict, "keep_both");
  assert.equal(log[1].details.audioBytes, 2);
  assert.equal(log[2].details.saveSent, false);
  assert.equal(log[3].details.editIndex, 2);
  assert.equal(log[3].details.reason, "forward_reference");
  assert.equal(log[4].details.endOverflow, true);
  assert.equal(log[5].issue, "missing_division");
  assert.equal(log[6].details.paused, "editor_takeover");
  assert(!JSON.stringify(log).includes(privateText));
});

test("a real page limit validation failure can be located from its diagnosticId without raw inputs", async (t) => {
  const f = fixture(t);
  const result = f.cli(
    "call",
    "score",
    JSON.stringify({
      action: "events",
      source: join(f.home, privateText + ".logicx"),
      region: "m24",
      limit: 500,
    }),
  );
  assert.equal(result.status, 2);
  const entry = rows(f.fresh(), { eventId: JSON.parse(result.stdout).diagnosticId })[0];
  assert.equal(entry.issue, "invalid_arguments");
  assert.equal(entry.details.reason, "page_limit");
  assert(!JSON.stringify(entry).includes(privateText));
});
