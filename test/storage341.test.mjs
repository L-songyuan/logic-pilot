import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
  symlinkSync,
  linkSync,
} from "node:fs";
import { storage } from "../src/storage.ts";
import { saveFixture } from "./score-fixtures.mjs";
import { sha } from "../src/local.ts";

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lp-storage-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = saveFixture(root),
    directory = join(root, "Copy"),
    workDir = join(root, "Temp");
  mkdirSync(join(workDir, "sub"), { recursive: true });
  writeFileSync(join(workDir, "sub", "mix.txt"), "mix");
  return { source, directory, workDir, files: ["sub/mix.txt"] };
}
const mac = { skip: process.platform !== "darwin" };
test(
  "storage keeps unused media and archives only selected work and external audio with readback",
  mac,
  async (t) => {
    const a = setup(t),
      meta = join(a.source, "Alternatives/000/MetaData.plist"),
      external = join(a.workDir, "take.wav");
    writeFileSync(external, "recording");
    mkdirSync(join(a.source, "Media"));
    writeFileSync(join(a.source, "Media", "old.wav"), "old");
    writeFileSync(
      meta,
      readFileSync(meta, "utf8").replace(
        "<array/>",
        `<array><string>${external}</string></array><key>UnusedAudioFiles</key><array><string>old.wav</string></array>`,
      ),
    );
    const status = await storage({ ...a, action: "storage" });
    assert.equal(status.status, "observed", JSON.stringify(status));
    assert.equal(status.mediaCount, 2);
    assert.equal(status.totals.projectMedia.bytes, 3);
    assert.equal(status.media[1].placed, false);
    const request = { ...a, expectedDigest: status.digest, action: "previewArchive" };
    const preview = await storage(request);
    assert.equal(preview.status, "observed", JSON.stringify(preview));
    assert.equal(existsSync(a.directory), false);
    const go = { ...request, action: "archive", plan: preview.plan, confirm: true };
    const result = await storage(go);
    assert.equal(result.status, "verified", JSON.stringify(result));
    const manifest = readFileSync(result.manifest);
    assert.equal(sha(manifest), result.manifestSHA256);
    const items = JSON.parse(manifest).items;
    assert.deepEqual(
      items.map((i) => i.target),
      ["External/Project/Temp/take.wav", "Work/sub/mix.txt"],
    );
    for (const item of items) {
      assert.equal(sha(readFileSync(item.path)), item.sha256);
      assert.equal(sha(readFileSync(join(a.directory, item.target))), item.sha256);
    }
    assert.equal((await storage(go)).status, "refused");
    assert.equal((await storage({ action: "storage", source: a.source })).digest, status.digest);
  },
);
test("stale, unconfirmed or redirected copies never create a destination", mac, async (t) => {
  const a = setup(t);
  const { digest } = await storage({ ...a, action: "storage" });
  const request = { ...a, action: "previewArchive", expectedDigest: digest };
  const { plan } = await storage(request);
  assert.ok(plan);
  const go = { ...request, plan, action: "archive" };
  assert.equal((await storage(go)).status, "refused");
  const file = join(a.workDir, a.files[0]);
  writeFileSync(file, "new");
  assert.equal((await storage({ ...go, confirm: true })).status, "refused");
  symlinkSync("sub", join(a.workDir, "alias"));
  symlinkSync("sub/mix.txt", join(a.workDir, "linked"));
  for (const name of [
    "../file",
    "/outside",
    ".logic-pilot/state.json",
    "alias/mix.txt",
    "linked",
    "sub/../sub/mix.txt",
  ]) {
    assert.equal((await storage({ ...request, files: [name] })).status, "refused", name);
  }
  linkSync(file, join(a.workDir, "hard"));
  assert.equal((await storage(request)).status, "refused");
  assert.equal(existsSync(a.directory), false);
  assert.equal(readFileSync(file, "utf8"), "new");
});

test("recovery inventory is read-only and output paths cannot enter a project or link", mac, async (t) => {
  const a = setup(t);
  const { checkSpace, loadBook, pathOf, saveBook } = await import("../src/master-state.ts");
  await checkSpace(a.source, true);
  const book = await loadBook(a.source);
  const entry = {
    id: "work-00000000-0000-4000-8000-000000000001",
    digest: sha("digest"),
    core: sha("core"),
    parent: sha("parent"),
    side: {},
    at: new Date().toISOString(),
    reason: "test",
  };
  book.history.push(entry);
  const path = pathOf(book, entry);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "test"), "protected");
  await saveBook(book);
  const report = await storage({ ...a, action: "storage" });
  assert.equal(report.recoveryPoints[0].bytes, 9);
  assert.equal(report.totals.recovery.bytes, 9);
  symlinkSync(a.workDir, a.directory);
  for (const directory of [join(a.source, "Copy"), join(a.directory, "Copy"), join(path, "Copy")]) {
    const preview = await storage({ ...a, action: "previewArchive", expectedDigest: report.digest, directory });
    assert.equal(preview.status, "refused");
    assert.equal(existsSync(directory), false);
  }
  assert.equal(readFileSync(join(path, "test"), "utf8"), "protected");
});

async function listening(t) {
  const { saveRoom } = await import("../src/listening.ts");
  const { source, workDir } = setup(t);
  const wav = Buffer.alloc(44 + 4000);
  wav.write("RIFF");
  wav.write("WAVEfmt ", 8);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(4000, 40);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(48000, 24);
  const clip = { frames: 1000, sampleRate: 48000, sha256: sha(wav), preview: {} };
  const room = join(workDir, "sub");
  await saveRoom(
    room,
    { status: "verified", clips: [clip, clip], _clips: [wav.toString("base64"), wav.toString("base64")] },
    "test",
  );
  const { digest } = await storage({ source, action: "storage" });
  return { source, workDir, files: ["sub/A.wav", "sub/B.wav"], expectedDigest: digest };
}
test(
  "generated listening duplicates move on confirmation and recover without replacing anything",
  mac,
  async (t) => {
    const a = await listening(t);
    const paths = a.files.map((file) => join(a.workDir, file));
    const originals = paths.map((file) => readFileSync(file));
    const preview = await storage({ ...a, action: "previewCleanup" });
    assert.equal(preview.status, "observed", JSON.stringify(preview));
    const go = { ...a, action: "cleanup", plan: preview.plan };
    assert.equal((await storage(go)).status, "refused");
    assert.ok(paths.every(existsSync));
    const result = await storage({ ...go, confirm: true });
    assert.equal(result.status, "verified", JSON.stringify(result));
    assert.ok(paths.every((file) => !existsSync(file)));
    assert.ok(existsSync(join(a.workDir, "sub", "试听对比.html")));
    assert.equal((await storage({ ...go, confirm: true })).status, "refused");
    const request = { ...a, quarantine: result.quarantine, action: "previewRestore" };
    const restore = await storage(request);
    assert.equal(restore.status, "observed", JSON.stringify(restore));
    const write = { ...request, action: "restore", plan: restore.plan, confirm: true };
    assert.equal((await storage(write)).status, "verified");
    assert.equal((await storage(write)).status, "refused");
    paths.forEach((file, i) => assert.deepEqual(readFileSync(file), originals[i]));
  },
);
test("cleanup excludes changed copies, original files and media references", mac, async (t) => {
  const a = await listening(t);
  const query = { ...a, action: "previewCleanup" };
  const { plan } = await storage(query);
  assert.ok(plan);
  for (const file of ["sub/mix.txt", "../A.wav", "sub/Comparison.json", "Test.logicx/A.wav"]) {
    assert.equal((await storage({ ...query, files: [file] })).status, "refused");
  }
  const path = join(a.workDir, "sub", "A.wav");
  writeFileSync(path, readFileSync(path));
  assert.equal((await storage({ ...a, action: "cleanup", confirm: true, plan })).status, "refused");
  const meta = join(a.source, "Alternatives/000/MetaData.plist");
  writeFileSync(
    meta,
    readFileSync(meta, "utf8").replace("<array/>", `<array><string>${path}</string></array>`),
  );
  const { digest } = await storage({ ...a, action: "storage" });
  assert.equal((await storage({ ...query, expectedDigest: digest })).status, "refused");
  assert.ok(existsSync(path));
});
test("restore rejects occupied destinations", mac, async (t) => {
  const a = await listening(t);
  const { plan } = await storage({ ...a, action: "previewCleanup" });
  const { quarantine } = await storage({ ...a, action: "cleanup", plan, confirm: true });
  const path = join(a.workDir, a.files[0]);
  writeFileSync(path, "user");
  assert.equal((await storage({ ...a, action: "previewRestore", quarantine })).status, "refused");
  assert.equal(readFileSync(path, "utf8"), "user");
  const part = await storage({ ...a, action: "previewRestore", quarantine, files: [a.files[1]] });
  assert.equal(part.status, "observed");
});
test("decomposed sampler roots resolve only to the selected physical folder", mac, async (t) => {
  const a = setup(t),
    root = realpathSync(mkdtempSync(join(tmpdir(), "lp-music-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workDir = join(root, "Música", "Takes");
  mkdirSync(workDir, { recursive: true });
  const external = join(workDir.normalize("NFD"), "part.wav");
  if (!existsSync(workDir.normalize("NFD"))) mkdirSync(workDir.normalize("NFD"), { recursive: true });
  writeFileSync(external, "test");
  const meta = join(a.source, "Alternatives/000/MetaData.plist");
  writeFileSync(
    meta,
    readFileSync(meta, "utf8").replace("<array/>", `<array><string>${external}</string></array>`),
  );
  const out = await storage({ action: "storage", source: a.source, workDir });
  assert.equal(out.status, "observed");
  assert.equal(out.copies, existsSync(join(workDir, "part.wav")) ? 1 : 0);
});
