import { test } from "node:test";
import assert from "node:assert/strict";
import { SwitchConsent } from "../src/switch-consent.ts";
import { validate } from "../src/catalog.ts";
import { Engine } from "../src/engine.ts";
import { Sessions } from "../src/session.ts";

const q = {
  kind: "switch",
  pid: 42,
  project: "p_" + "1".repeat(20),
  source: "/Music/Source.logicx",
  target: "/Music/Take.logicx",
  digest: "a".repeat(64),
};
const paths = [q.source, q.target, "/Music/Other.logicx"];
const reverse = {
  ...q,
  project: "p_" + "2".repeat(20),
  source: q.target,
  target: q.source,
  digest: "b".repeat(64),
};
const approve = {
  action: "authorizeSwitch",
  project: q.project,
  path: q.target,
  expectedDigest: q.digest,
  confirm: true,
  userAuthorized: true,
};

test("A conversation declaration is distinct from execution flags. No local approval window exists", () => {
  const g = new SwitchConsent();
  assert.equal(g.status().consent, "none");
  for (const a of [undefined, false, "true", 1]) assert.equal(g.request(q, a).status, "refused");
  const out = g.request(q, true);
  assert.equal(out.consent, "approved");
  assert.equal(out.mode, "once");
  assert.equal(out.authority, "client_declaration");
  assert(!("window" in out));
  assert(!("expiresInSeconds" in out));
  for (const v of [
    { kind: "reload" },
    { pid: 123 },
    { target: paths[2] },
    { digest: reverse.digest },
    { project: reverse.project },
    { source: paths[2] },
  ]) {
    assert(!g.consume({ ...q, ...v }));
  }
  assert(!g.consume(q, "other-job"));
  assert(g.consume(q));
  assert(!g.consume(q));
  assert.equal(g.status().consent, "consumed");
});
test("Task paths allow round trips, not unrelated documents, processes or connections", () => {
  const g = new SwitchConsent();
  const copy = paths.slice();
  for (const v of [
    [q.target],
    [q.source, q.source],
    [q.source, "../wrong.logicx"],
    [...paths, "/tmp/\u202eabc.logicx"],
  ])
    assert.equal(g.request(q, true, "job", v).status, "refused");
  assert.equal(g.request(q, true, undefined, paths).status, "refused");
  assert.equal(g.request(q, true, "job", copy).mode, "task");
  copy.push("/Music/C.logicx");
  g.status().allowedPaths.push("/Music/C.logicx");
  assert(!g.consume({ ...q, target: copy.at(-1) }, "job"));
  assert(!g.consume({ ...q, source: copy.at(-1) }, "job"));
  assert(!g.consume({ ...q, pid: 94 }, "job"));
  assert(!g.consume(q, "other"));
  assert(!new SwitchConsent().consume(q, "job"));
  assert(g.consume(q, "job"));
  assert(g.consume(reverse, "job"));
  assert(g.consume({ ...q, target: paths[2] }, "job"));
  assert(!g.consume({ ...q, target: q.source, kind: "reload" }, "job"));
  const v = g.generation;
  g.revoke();
  assert.notEqual(g.generation, v);
  assert(!g.consume(q, "job"));
  assert.equal(g.status().consent, "revoked");
});
test("malformed identities cannot authorize a switch", () => {
  for (const patch of [
    { pid: 0 },
    { project: "wrong" },
    { digest: "x" },
    { kind: "reload" },
    { target: q.source },
    ...["a.logicx", "/tmp/../x.logicx", "/a\nb.logicx", "/tmp/file.aif"].map((target) => ({ target })),
  ])
    assert.equal(new SwitchConsent().request({ ...q, ...patch }, true).status, "refused");
});
test("Legacy generic confirmation never grants permission, task scope is opt-in, and switch fields stay out of other operations", async () => {
  const check = (a) => validate("logic_project", a);
  assert(!check(approve));
  assert(!check({ ...approve, allowedPaths: paths }));
  assert(check({ ...approve, userAuthorized: false }));
  const { userAuthorized, ...legacy } = approve;
  assert(check(legacy));
  const load = { ...approve, action: "loadVersion", allowSwitch: true, checkpoint: "check" };
  assert(!check(load));
  assert(check({ ...load, allowedPaths: paths }));
  assert(check({ ...load, checkpoint: "" }));
  assert(check({ action: "save", userAuthorized: true }));
  for (const action of ["authorize", "authorization", "revoke"]) assert(validate("logic_master", { action }));
  const e = new Engine(true);
  try {
    assert.equal((await e.call("logic_project", approve)).code, "read_only");
    assert.equal((await e.call("logic_project", load)).code, "read_only");
    assert.equal((await e.call("logic_project", { action: "switchStatus" })).consent, "none");
  } finally {
    e.shutdown();
  }
});
test("session commit carries a chat declaration only on its inspected switch after a verified checkpoint", async () => {
  const writes = [];
  const host = async (op, a) => {
    if (op === "snapshot")
      return {
        status: "observed",
        mode: "background",
        project: q.project,
        active: false,
        pid: q.pid,
        windows: [{ arrange: true, document: "file://" + q.source, edited: false, window: "w" }],
        tracks: [],
        regions: [],
        mixer: [],
        transport: { play: false, record: false },
      };
    if (op === "score" && a.action === "inspect")
      return { status: "observed", digest: a.source === q.target ? q.digest : reverse.digest };
    if (op === "score" && a.action === "verify")
      return { status: "verified", projectDataSHA256: "core", arrangementMatched: true };
    writes.push(a);
    if (op === "project" && a.action === "checkpoint")
      return { status: "verified", checkpoint: "ticket", sha256: reverse.digest };
    if (op === "project" && a.action === "loadVersion")
      return { status: "verified", project: reverse.project, projectDataSHA256: "core" };
    throw Error(op);
  };
  const s = new Sessions(host);
  const { session, revision } = await s.run({ action: "open", project: q.project });
  const p = await s.run({
    action: "preview",
    session,
    revision,
    steps: [
      {
        tool: "project",
        args: { action: "loadVersion", path: q.target, expectedDigest: q.digest, allowSwitch: true },
      },
    ],
  });
  assert.equal(p.status, "observed", p.message);
  assert.equal(writes.length, 0);
  const committed = await s.run({
    action: "commit",
    session,
    plan: p.plan,
    confirm: true,
    userAuthorized: true,
  });
  assert.equal(committed.status, "verified", committed.message);
  assert.deepEqual(
    writes.map((w) => w.action),
    ["checkpoint", "loadVersion"],
  );
  assert.equal(writes[1].userAuthorized, true);
  assert.equal(writes[1].checkpoint, "ticket");
  assert.equal(writes[1].expectedDigest, q.digest);
  assert.equal(writes[0].userAuthorized, undefined);
});

test("JSONL switches require a specific declaration and consume it at the native challenge without opening a panel", async (t) => {
  const { mkdtempSync, copyFileSync, mkdirSync, writeFileSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "lp-chat-test-")));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const source = join(home, "Demo.logicx"),
    path = join(home, "Mix.logicx");
  mkdirSync(source);
  mkdirSync(join(path, "Alternatives/000"), { recursive: true });
  writeFileSync(join(path, "Alternatives/000/ProjectData"), "abc");
  const dir = join(home, "dist");
  mkdirSync(dir);
  copyFileSync("dist/main.mjs", join(dir, "main.mjs"));
  // An isolated driver simulates Logic's ready state and the final dispatch
  // challenge. This fixture never starts a real bridge or an application.
  writeFileSync(
    join(dir, "logic-bridge"),
    `#!/usr/bin/env node
const fs=require("node:fs")
const {op,args,permissionPipe}=JSON.parse(fs.readFileSync(0,"utf8"))
const out=x=>console.log(JSON.stringify(x))
if(op==="template")out({status:"observed",digest:"a".repeat(64),autosaveState:"none",projectDataSHA256:require("node:crypto").createHash("sha256").update("abc").digest("hex")})
else if(op==="state")out({status:"observed",project:"p_"+"1".repeat(20),pid:42,temporaryProject:false,windowsAccessible:true,arrangeWindow:"w",windows:[{arrange:true,window:"w",document:require("node:url").pathToFileURL(process.env.FIXTURE_SOURCE).href,edited:false}],transport:{record:false,play:false}})
else if(op==="project"&&args.action==="loadVersion"&&permissionPipe&&args.userAuthorized===undefined){
  const fd=require("node:net").Socket
  const pipe=new fd({fd:3,readable:true,writable:true})
  pipe.once("data",b=>{out({status:b.toString()==="Y"?"verified":"refused",testOnly:true});pipe.end()})
  pipe.write("?")
}else out({status:"refused",code:"unexpected"})
`,
    { mode: 0o700 },
  );
  const req = { ...approve, path },
    load = { ...req, action: "loadVersion", allowSwitch: true, checkpoint: "checkpoint" };
  const { userAuthorized, ...ordinary } = load;
  const status = { action: "switchStatus" };
  const rows = [
    ordinary,
    req,
    status,
    ordinary,
    status,
    ordinary,
    load,
    ordinary,
    req,
    { action: "revokeSwitch" },
    ordinary,
  ];
  const output = execFileSync(process.execPath, [join(dir, "main.mjs"), "script"], {
    encoding: "utf8",
    input: rows.map((args) => JSON.stringify({ tool: "project", args })).join("\n") + "\n",
    env: {
      ...process.env,
      HOME: home,
      LOGIC_PILOT_DIAGNOSTICS: "0",
      LOGIC_PILOT_READ_ONLY: "0",
      FIXTURE_SOURCE: source,
    },
  });
  const r = output
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x));
  assert.deepEqual(
    r.map((x) => x.consent ?? x.code ?? x.status),
    [
      "switch_consent",
      "approved",
      "approved",
      "verified",
      "consumed",
      "switch_consent",
      "verified",
      "switch_consent",
      "approved",
      "revoked",
      "switch_consent",
    ],
    output,
  );
  assert(r[3].testOnly && r[6].testOnly);
});
