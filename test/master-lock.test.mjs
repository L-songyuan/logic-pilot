// Exercise real Darwin directory locks on disposable folders only.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { masterLocked, withMasterLock } from "../src/master-lock.ts";

const mac = { skip: process.platform !== "darwin", timeout: 30000 };
const key = "a".repeat(24);
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "Logic Pilot 锁 ")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const space = join(root, ".logic-pilot", key);
  await mkdir(space, { recursive: true, mode: 0o700 });
  return space;
}

test(
  "queries leave no file, helpers have independent keys, and competing writers cannot enter",
  mac,
  async (t) => {
    const a = await fixture(t),
      b = join(dirname(a), "b".repeat(24));
    assert.equal(await masterLocked(b), false);
    await assert.rejects(lstat(b), { code: "ENOENT" });
    await mkdir(b, { mode: 0o700 });
    await writeFile(join(a, "state.json"), "unchanged");
    const before = await lstat(a);
    assert.equal(await masterLocked(a), false);
    const result = await withMasterLock(a, async () => {
      assert.equal(await masterLocked(a), true);
      assert.equal(await masterLocked(b), false);
      await assert.rejects(
        withMasterLock(a, () => assert.fail("second writer ran")),
        /Another connection/,
      );
      await withMasterLock(b, async () => assert.equal(await masterLocked(b), true));
      assert.equal(await masterLocked(a), true);
      return 76;
    });
    assert.equal(result, 76);
    assert.equal(await masterLocked(a), false);
    assert.deepEqual(await readdir(a), ["state.json"]);
    assert.equal(await readFile(join(a, "state.json"), "utf8"), "unchanged");
    assert.equal((await lstat(a)).mtimeMs, before.mtimeMs);
    await assert.rejects(
      withMasterLock(a, async () => {
        throw Error("operation failed");
      }),
      /operation failed/,
    );
    assert.equal(await masterLocked(a), false);
  },
);

test("workspace locks reject links, non-private directories and changed identities", mac, async (t) => {
  const a = await fixture(t);
  const next = join(dirname(a), "f".repeat(24));
  await symlink(a, next);
  await assert.rejects(masterLocked(next));
  await chmod(a, 0o755);
  await assert.rejects(
    withMasterLock(a, () => assert.fail("permissive directory accepted")),
    /Cannot verify/,
  );
  await chmod(a, 0o700);
  await chmod(dirname(a), 0o755);
  await assert.rejects(masterLocked(a), /Cannot verify/);
  await chmod(dirname(a), 0o700);
  await assert.rejects(
    withMasterLock(a, async () => {
      await rename(a, a + ".saved");
      await mkdir(a, { mode: 0o700 });
    }),
    /changed or disconnected/,
  );
  assert.equal(await masterLocked(a), false);
});

test("helper crash keeps the parent pin until the callback ends and invalidates success", mac, async (t) => {
  const a = await fixture(t);
  const spawn = childProcess.spawn;
  let worker;
  let pinChecked = false;
  t.mock.method(childProcess, "spawn", function (...args) {
    const p = spawn(...args);
    if (args[1]?.includes("--master-lock")) worker ??= p;
    return p;
  });
  await assert.rejects(
    withMasterLock(a, async () => {
      const closed = once(worker, "close");
      worker.kill("SIGKILL");
      await closed;
      assert.equal(await masterLocked(a), true);
      await assert.rejects(
        withMasterLock(a, () => assert.fail("pin released too early")),
        /Another connection/,
      );
      pinChecked = true;
    }),
    /lock disconnected/,
  );
  assert(pinChecked, "the holder must remain exclusive after helper exit");
  assert.equal(await masterLocked(a), false);
});

test("the OS releases the directory lock when a separate MCP owner dies", mac, async (t) => {
  const a = await fixture(t);
  const module = new URL("../src/master-lock.ts", import.meta.url).href;
  const worker = childProcess.spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `
   import {withMasterLock} from ${JSON.stringify(module)};
   await withMasterLock(process.argv[1],async()=>{
     process.stdout.write("held\\n");
     await new Promise(()=>{});
   });`,
      a,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const closed = once(worker, "close");
  t.after(() => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
  });
  const data = await Promise.race([once(worker.stdout, "data"), closed]);
  assert.equal(String(data[0]), "held\n");
  assert.equal(await masterLocked(a), true);
  await assert.rejects(
    withMasterLock(a, () => assert.fail("external owner bypassed")),
    /Another connection/,
  );
  worker.kill("SIGKILL");
  await closed;
  for (let n = 0; n < 20 && (await masterLocked(a)); n++) await delay(20);
  assert.equal(await masterLocked(a), false);
  assert.equal(await withMasterLock(a, async () => 42), 42);
  assert.deepEqual(await readdir(a), []);
});
