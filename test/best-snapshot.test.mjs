import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { join, resolve, sep } from "node:path";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  cpSync,
  readFileSync,
  renameSync,
  writeFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { saveFixture } from "./score-fixtures.mjs";
import { Masters, pinBest } from "../src/master.ts";
import { checkSpace, loadBook, pathOf, saveBook } from "../src/master-state.ts";
import { sha } from "../src/local.ts";

const data = "Alternatives/000/ProjectData";
function digest(path) {
  const core = sha(readFileSync(join(path, data)));
  return {
    digest: sha("package" + core),
    projectDataSHA256: core,
    payloadDigest: sha("payload" + core),
    autosaveState: "none",
  };
}
// A synthetic package with an opaque trailing record. No native command,
// project UI or global machine lock can run in this fixture.
function fixture(t) {
  const base = resolve(".build/350/bestqa");
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, "mock-")));
  const source = saveFixture(root);
  const options = { busy: false, dirty: false, changeAfterCopy: false, copyCount: 0 };
  function change(path = source) {
    const bytes = readFileSync(join(path, data));
    bytes[bytes.length - 1]++;
    writeFileSync(join(path, data), bytes);
    return digest(path).digest;
  }
  const inside = (p) => assert.ok(p.startsWith(root + sep));
  let held = false;
  function dispatch({ op, args: a }) {
    if (op === "doctor") return { status: "observed", instances: 0 };
    if (op === "masterReload") {
      assert.ok(a.closedOnly && held);
      assert.equal(a.path, source);
      inside(a.candidate);
      const tmp = join(root, "swap");
      renameSync(source, tmp);
      renameSync(a.candidate, source);
      renameSync(tmp, a.candidate);
      return { status: "verified", swapped: true, ...digest(source) };
    }
    assert.equal(op, "template");
    inside(a.source);
    if (options.dirty && a.requireSaved && a.source === source)
      return { status: "refused", message: "unsaved" };
    const d = digest(a.source);
    if (a.action === "inspect") return { status: "observed", ...d };
    assert.equal(a.action, "instantiate");
    assert.ok(held);
    assert.equal(a.expectedDigest, d.digest);
    inside(a.destination);
    assert.ok(!existsSync(a.destination));
    cpSync(a.source, a.destination, { recursive: true });
    options.copyCount++;
    if (options.changeAfterCopy) change();
    return { status: "verified", ...d };
  }
  const stub = t.mock.method(childProcess, "spawn", (_file, args) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
    });
    const lock = args.includes("--master-lock");
    const pipe = new EventEmitter();
    child.stdio = [child.stdin, child.stdout, child.stderr, pipe];
    child.stdin.on("data", (bytes) => {
      const text = bytes.toString();
      if (lock) {
        if (text === "release\n") {
          held = false;
          child.stdout.write("released\n");
        } else {
          const { path, mode } = JSON.parse(text);
          inside(path);
          if (options.busy || held) child.stdout.write("busy\n");
          else if (mode === "query") child.stdout.write("free\n");
          else {
            held = true;
            child.stdout.write("held\n");
          }
        }
      } else {
        const request = JSON.parse(text);
        if (request.permissionPipe) {
          let allowed = false;
          pipe.end = (v) => {
            allowed = v === "Y";
          };
          pipe.emit("data", Buffer.from([63]));
          assert.ok(allowed);
        }
        child.stdout.write(JSON.stringify(dispatch(request)));
      }
    });
    child.stdin.on("finish", () => {
      child.stdout.end();
      child.exitCode = 0;
      child.emit("close", 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  const masters = new Masters();
  const call = (action, extra = {}) => masters.call({ source, action, ...extra });
  return { source, change, options, call, initial: digest(source).digest };
}

test("legacy journal, idempotent pin, independent best and normal restore preview/stage/apply", async (t) => {
  const { source, change, options, call, initial } = fixture(t);
  await checkSpace(source, true);
  await saveBook(await loadBook(source));
  const best = await pinBest(source, initial);
  assert.deepEqual(await pinBest(source, initial), best);
  assert.equal(options.copyCount, 1);
  const status = await call("status");
  assert.deepEqual(status.bestRecovery, best);
  assert.deepEqual(status.untrackedSlots, []);
  assert.equal(status.pending, false);
  const expectedDigest = change();
  const preview = await call("restorePreview", { restore: best.id, expectedDigest });
  assert.equal(preview.status, "observed", JSON.stringify(preview));
  const stage = await call("stage", { plan: preview.plan, confirm: true });
  assert.equal(stage.status, "verified", JSON.stringify(stage));
  assert.notEqual(stage.revision, best.id);
  assert.equal(digest(source).digest, expectedDigest);
  await assert.rejects(pinBest(source, expectedDigest), /pending/);
  const applied = await call("apply", {
    revision: stage.revision,
    expectedDigest,
    closedOnly: true,
    confirm: true,
  });
  assert.equal(applied.status, "verified", JSON.stringify(applied));
  assert.equal(digest(source).digest, initial);
  const book = await loadBook(source);
  assert.equal(book.best.id, best.id);
  assert.equal(book.history[0].digest, expectedDigest);
  const newer = await pinBest(source, change());
  const updated = await loadBook(source);
  assert.deepEqual(updated.history, book.history);
  assert.equal(updated.best.id, newer.id);
  assert.ok(!existsSync(pathOf(book, book.best)));
  assert.ok(existsSync(pathOf(book, book.history[0])));
});

test("stale, unsaved, locked, recovery and changing masters preserve the previous best", async (t) => {
  const { source, change, options, initial } = fixture(t);
  const best = await pinBest(source, initial);
  const current = change();
  await assert.rejects(pinBest(source, initial), /digest/);
  options.dirty = true;
  await assert.rejects(pinBest(source, current), /unsaved/);
  options.dirty = false;
  options.busy = true;
  await assert.rejects(pinBest(source, current), /Another connection/);
  options.busy = false;
  const book = await loadBook(source);
  book.attachment = { pid: 7, project: "synthetic", core: best.core };
  await saveBook(book);
  await assert.rejects(pinBest(source, current), /recovery/);
  delete book.attachment;
  await saveBook(book);
  options.changeAfterCopy = true;
  await assert.rejects(pinBest(source, current), /changed/);
  assert.equal((await loadBook(source)).best.id, best.id);
  assert.equal(digest(pathOf(book, best)).digest, initial);
});

test("modified best cannot be restored or silently retired and duplicate slots fail validation", async (t) => {
  const { source, call, initial, change } = fixture(t);
  const best = await pinBest(source, initial);
  const book = await loadBook(source);
  const path = pathOf(book, best);
  const altered = change(path);
  await assert.rejects(pinBest(source, initial));
  const current = change();
  const preview = await call("restorePreview", { expectedDigest: current, restore: best.id });
  assert.equal(preview.status, "refused");
  await pinBest(source, current);
  const updated = await loadBook(source);
  assert.equal(updated.retired[0].id, best.id);
  assert.equal(digest(path).digest, altered);
  updated.history.push(updated.best);
  await saveBook(updated);
  await assert.rejects(loadBook(source), /duplicated/);
});

test("a restore preview cannot follow a replaced best ID", async (t) => {
  const { source, call, initial, change } = fixture(t);
  const first = await pinBest(source, initial);
  const current = change();
  const preview = await call("restorePreview", { expectedDigest: current, restore: first.id });
  assert.equal(preview.status, "observed");
  const second = await pinBest(source, current);
  const staged = await call("stage", { plan: preview.plan, confirm: true });
  assert.notEqual(staged.status, "verified");
  const status = await call("status");
  assert.equal(status.pending, false);
  assert.deepEqual(status.bestRecovery, second);
  assert.equal(status.digest, current);
});
