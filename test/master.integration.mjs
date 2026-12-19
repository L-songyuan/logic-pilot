// Exercises real disk swaps on disposable, closed packages. Never opens a
// project, requests a permission window, or touches playback.
import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  existsSync,
  writeFileSync,
  symlinkSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { saveFixture, track } from "./score-fixtures.mjs";
import { Engine, native } from "../src/engine.ts";
import { spaceFor, loadBook, saveBook, slot } from "../src/master-state.ts";
import { withMasterLock } from "../src/master-lock.ts";
import { connect } from "./client.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "logic master-")));
const source = saveFixture(join(root, "测试"));
const original = readFileSync(join(source, "Alternatives/000/ProjectData"));
const space = spaceFor(source);
const work = () => readdirSync(space).filter((n) => n.startsWith("work-"));
const cli = process.env.LOGIC_PILOT_TEST_SERVER ? { script: process.env.LOGIC_PILOT_TEST_SERVER } : {};
let c = await connect(cli);
const master = (action, a = {}) => c.call("master", { source, action, ...a });
const good = async (p, status = "verified") => {
  const x = await p;
  assert.equal(x.status, status, JSON.stringify(x).slice(0, 650));
  return x;
};
const state = () => good(master("status"), "observed");
const inspect = (path) => good(c.call("score", { action: "inspect", source: path }), "observed");
const preview = async (pan, s = null) =>
  good(
    master("preview", {
      expectedDigest: (s || (await state())).editDigest,
      edits: [{ op: "mix", track, pan }],
    }),
    "observed",
  );
const stage = (plan) => good(c.call("master", { action: "stage", plan, confirm: true }));
const enter = async (pan) => stage((await preview(pan)).plan);
const confirm = (x) => ({ revision: x.revision, expectedDigest: x.digest, confirm: true });
const apply = async (x) => good(master("apply", { ...confirm(x), closedOnly: true }));
async function crashed(p, swapped) {
  const book = await loadBook(source);
  book.applying = { revision: p.revision, previous: p.digest, previousCore: p.projectDataSHA256 };
  await saveBook(book);
  if (swapped) {
    const old = join(root, "swap.tmp");
    renameSync(source, old);
    renameSync(p.editSource, source);
    renameSync(old, p.editSource);
  }
}
try {
  const initial = await state();
  assert(!initial.pending && !initial.locked && !existsSync(space));
  const a = await preview(8);
  assert(!existsSync(space));
  const readOnly = new Engine(true);
  assert.equal(
    (await readOnly.call("logic_master", { action: "stage", plan: a.plan, confirm: true })).code,
    "read_only",
  );
  readOnly.shutdown();
  const s = await stage(a.plan);
  assert(!s.masterUpdated && s.pending && !s.inLogic);
  assert.equal((await master("stage", { plan: a.plan, confirm: true })).status, "refused");
  assert.equal((await inspect(source)).tracks[0].pan, 0);
  assert.equal((await inspect(s.editSource)).tracks[0].pan, 8);
  assert.equal((await master("apply", confirm(s))).code, "invalid_arguments");
  assert.equal(
    (await master("apply", { ...confirm(s), project: "p_wrong", closedOnly: true })).code,
    "invalid_arguments",
  );
  assert.equal(
    (await master("apply", { ...confirm(s), project: "p_wrong", permissionPipe: true })).code,
    "invalid_arguments",
  );
  assert.equal(
    (
      await c.call("project", {
        action: "loadVersion",
        path: s.editSource,
        confirm: true,
        allowSwitch: true,
        expectedDigest: s.editDigest,
        project: "p_wrong",
        checkpoint: "x",
      })
    ).status,
    "refused",
  );
  assert.equal((await c.call("project", { action: "switchStatus" })).consent, "none");
  await c.close();
  c = await connect(cli);
  assert.equal((await state()).revision, s.revision);
  const combined = await good(
    master("preview", { expectedDigest: s.editDigest, edits: [{ op: "trackName", track, name: "测试键盘" }] }),
    "observed",
  );
  const second = await stage(combined.plan);
  assert(!existsSync(s.editSource));
  assert.equal(work().length, 1);
  assert.equal((await master("apply", { ...confirm(s), closedOnly: true })).status, "refused");
  await withMasterLock(space, async () => {
    assert((await state()).locked);
    assert.equal((await master("discard", confirm(second))).status, "refused");
  });
  const args = {
    action: "apply",
    confirm: true,
    closedOnly: true,
    path: source,
    candidate: second.editSource,
    expectedDigest: second.digest,
    candidateDigest: second.editDigest,
  };
  assert.equal((await native("masterReload", args)).code, "switch_consent");
  assert.equal((await native("masterReload", args, undefined, true, () => false)).code, "switch_consent");
  assert.deepEqual(readFileSync(join(source, "Alternatives/000/ProjectData")), original);
  const main = await apply(second);
  assert(main.masterUpdated && !main.inLogic && !main.savedByLogic && !main.audioVerified);
  assert.equal(main.master, source);
  assert.equal(main.digest, second.editDigest);
  assert.equal((await inspect(source)).tracks[0].pan, 8);
  assert.equal((await inspect(source)).tracks[0].name, "测试键盘");
  assert.deepEqual(
    readdirSync(dirname(source)).filter((n) => n.endsWith(".logicx")),
    [basename(source)],
  );
  assert.equal(main.recoveryPoints.length, 1);
  assert((await good(c.call("score", { source, action: "verifyVersion" }), "observed")).matched);
  const restore = await good(
    master("restorePreview", { restore: main.recoveryPoints[0].id, expectedDigest: main.digest }),
    "observed",
  );
  const restored = await apply(await stage(restore.plan));
  assert.deepEqual(readFileSync(join(source, "Alternatives/000/ProjectData")), original);
  assert.equal(restored.digest, initial.digest);
  const p = await enter(13);
  await crashed(p, false);
  assert((await state()).recoveryRequired);
  assert.equal((await master("apply", { ...confirm(p), closedOnly: true })).status, "refused");
  const r = await good(master("recover", { expectedDigest: p.digest, confirm: true }));
  assert(r.pending && !r.recoveryRequired);
  await crashed(p, true);
  const recovered = await good(master("recover", { expectedDigest: p.editDigest, confirm: true }));
  assert(!recovered.pending && !recovered.recoveryRequired);
  assert.equal(recovered.recoveryPoints.length, 2);
  assert.equal(work().length, 2);
  assert((await good(c.call("score", { source, action: "verifyVersion" }), "observed")).matched);
  const before = await state();
  const extra = await enter(22);
  const user = join(source, "Resources", "human.txt");
  writeFileSync(user, "keep");
  assert((await state()).conflict);
  assert.equal((await master("apply", { ...confirm(extra), closedOnly: true })).status, "refused");
  assert.equal(readFileSync(user, "utf8"), "keep");
  const conflict = await state();
  await good(master("discard", confirm(conflict)));
  assert(!existsSync(extra.editSource) && readFileSync(user, "utf8") === "keep");
  const v = await enter(28);
  const changed = join(v.editSource, "Resources", "changed.txt");
  writeFileSync(changed, "protected");
  for (const op of ["apply", "discard"]) {
    const rejected = await master(op, { ...confirm(v), ...(op === "apply" ? { closedOnly: true } : {}) });
    assert.equal(rejected.status, "refused");
    assert(existsSync(changed));
  }
  rmSync(changed);
  await good(master("discard", confirm(v)));
  const oldest = before.recoveryPoints[1];
  const privateFile = join(slot(space, oldest.id), "outside.txt");
  writeFileSync(privateFile, "unrelated");
  const final = await apply(await enter(12));
  assert.equal(final.cleanupPending, 1);
  assert.equal(readFileSync(privateFile, "utf8"), "unrelated");
  assert.equal(final.recoveryPoints.length, 2);
  assert.equal((await inspect(source)).tracks[0].pan, 12);
  const link = join(root, "alias.logicx");
  symlinkSync(source, link);
  assert.equal((await master("status", { source: link })).status, "refused");
  const unsafe = saveFixture(join(root, "other"));
  symlinkSync(space, join(dirname(unsafe), ".logic-pilot"));
  assert.equal((await master("status", { source: unsafe })).status, "refused");
  console.log(
    "One master path, chained staging, cold resume, fd3 refusal, real closed-package exchanges, restore, both interruption states, conflict guards and bounded retention verified.",
  );
} finally {
  await c.close();
  rmSync(root, { recursive: true, force: true });
}
