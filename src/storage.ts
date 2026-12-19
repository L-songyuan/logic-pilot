// Disk-only inventory and copy-only archives. Project references are data.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { lstat, realpath, readdir } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Args } from "./catalog.ts";
import { problem, type Outcome } from "./bridge.ts";
import {
  digestFile,
  folderPath,
  insist,
  makeDir,
  outsideBundles,
  readLocal,
  saveNew,
  sha,
  stable,
} from "./local.ts";
import { loadBook, pathOf, statIf } from "./master-state.ts";
import { packageInfo } from "./score.ts";
import { projectModel } from "./score-format.ts";
import { samplerDependencies } from "./score-bank.ts";

const exec = promisify(execFile);
const safe = (s: string) => !/[\\:\x00-\x1f]/.test(s) && s.split(sep).every((v) => v && !v.startsWith("."));
const externalAudio = [".wav", ".aif", ".aiff", ".caf", ".mp3", ".m4a", ".flac"];
const direct = async (p: string) =>
  insist((await realpath(p)).normalize("NFC") === p.normalize("NFC"), "Use a direct path without links.");
const sizeLimit = Number.MAX_SAFE_INTEGER;
type Item = { path: string; target: string; size: number; sha256: string; stamp: string };
async function stamp(path: string) {
  await direct(path);
  const s = await lstat(path, { bigint: true });
  insist(s.isFile() && s.nlink === 1n && s.size > 0n, "Use a nonempty regular file without aliases.");
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("-");
}

async function inventory(a: Args, signal?: AbortSignal) {
  insist(typeof a.source === "string" && isAbsolute(a.source), "Use an absolute project path.");
  await direct(a.source);
  const { source, bytes, digest } = await packageInfo(a.source, false, signal);
  const m = projectModel(bytes),
    book = await loadBook(source),
    parent = dirname(source);
  const workDir = a.workDir === undefined ? undefined : await folderPath(a.workDir, true);
  if (workDir) {
    await direct(String(a.workDir));
    insist(
      !workDir.toLowerCase().split(sep).includes(".logic-pilot"),
      "Keep the private journal outside the work directory.",
    );
  }
  const totals: Record<string, { files: number; bytes: number }> = {};
  function add(kind: string, size: number) {
    const row = (totals[kind] ??= { files: 0, bytes: 0 });
    row.files++;
    row.bytes += size;
  }
  let visited = 0;
  async function scan(path: string, kind: string): Promise<number> {
    signal?.throwIfAborted();
    insist(++visited <= 250000, "Choose a smaller work directory.");
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      let sum = 0;
      for (const name of await readdir(path)) {
        const next = join(path, name);
        const group =
          kind === "work" && (!outsideBundles(next) || name === ".logic-pilot")
            ? "workPackages"
            : kind === "project" && name === "Media"
              ? "projectMedia"
              : kind;
        sum += await scan(next, group);
      }
      return sum;
    }
    if (!stat.isFile()) {
      add("skippedLinksOrSpecial", 0);
      return 0;
    }
    add(kind, stat.size);
    return stat.size;
  }
  const projectBytes = await scan(source, "project");
  if (workDir) await scan(workDir, "work");
  const recoveryPoints = [];
  for (const e of [
    ...book.history,
    ...book.retired,
    ...(book.best ? [book.best] : []),
    ...(book.pending ? [book.pending] : []),
  ]) {
    const path = pathOf(book, e),
      kind =
        e === book.best
          ? "best"
          : e === book.pending
            ? "draft"
            : book.history.includes(e)
              ? "recovery"
              : "retired";
    let size;
    if (await statIf(path)) {
      await direct(path);
      size = await scan(path, kind);
    }
    recoveryPoints.push({ id: e.id, digest: e.digest, kind, bytes: size, missing: size === undefined });
  }
  const items: Item[] = [],
    review: string[] = [];
  const seen = new Set<string>();
  async function include(path: string, target: string, hash?: string) {
    insist(!seen.has(target.normalize("NFC").toLowerCase()), "Duplicate archive destination.");
    seen.add(target.normalize("NFC").toLowerCase());
    const before = await stamp(path);
    const info = await digestFile(path, [extname(path).toLowerCase()], sizeLimit, signal);
    insist(before === (await stamp(path)) && (!hash || hash === info.sha256), "Refresh the changed source.");
    items.push({ path, target, ...info, stamp: before });
    add(target.startsWith("Work/") ? "selectedWork" : "external", info.size);
  }
  const external = new Map<string, string | undefined>();
  const meta = JSON.parse(
    (
      await exec(
        "/usr/bin/plutil",
        ["-convert", "json", "-o", "-", "--", join(source, "Alternatives/000/MetaData.plist")],
        { signal, maxBuffer: 4194304 },
      )
    ).stdout,
  );
  const keys = new Set(m.clips.flatMap((c) => (c.audio ? [c.audio.key] : [])));
  const refs = m.rs
    .filter((r) => r.tag === "lFuA")
    .map(({ key, p }) => ({
      key,
      placed: keys.has(key),
      name: p.length >= 10 ? p.toString("utf16le", 10, 10 + 2 * p.readUInt16LE(8)) : "",
    }));
  const active = new Set(refs.filter((r) => r.placed).map((r) => r.name.normalize("NFC")));
  const media = [];
  for (const field of ["AudioFiles", "UnusedAudioFiles"]) {
    const list: unknown = meta[field] ?? [];
    insist(Array.isArray(list) && list.length <= 20000, "Check the audio registry.");
    for (const name of list) {
      signal?.throwIfAborted();
      insist(typeof name === "string", "Check the audio registry.");
      const placed = field === "AudioFiles" && active.has(basename(name).normalize("NFC"));
      const local = !isAbsolute(name);
      const path = local ? join(source, "Media", name) : name;
      let size;
      if (!local) external.set(path, undefined);
      else if (safe(name)) {
        const file = await statIf(path);
        if (file?.isFile()) {
          await direct(path);
          size = file.size;
        }
      }
      if (local && !size) review.push(name);
      media.push({ field, name, placed, local, size });
    }
  }
  const sampler = await samplerDependencies(m, signal, (path, hash, size) => {
    external.set(path, hash);
    add("sampler", size);
  });
  review.push(...sampler.issues);
  for (const [path, hash] of external) {
    // Logic can persist a decomposed path while the selected directory is
    // composed. Confirm directory identity before treating the spellings as aliases.
    let base: string | undefined,
      subpath = "";
    for (const root of [parent, workDir]) {
      if (!root || root === "/" || !path.normalize("NFC").startsWith(root.normalize("NFC") + sep)) continue;
      const prefix = path.split(sep).slice(0, root.split(sep).length).join(sep);
      if (prefix !== root) {
        const a = await statIf(root),
          b = await statIf(prefix);
        if (!a || !b || a.dev !== b.dev || a.ino !== b.ino) continue;
      }
      base = root;
      subpath = relative(prefix, path);
      break;
    }
    if (
      !base ||
      !safe(subpath) ||
      !outsideBundles(path) ||
      resolve(path) !== path ||
      !externalAudio.includes(extname(path).toLowerCase()) ||
      !(await statIf(path))
    ) {
      review.push(path);
      continue;
    }
    await include(path, join("External", base === parent ? "Project" : "Work", subpath), hash);
  }
  const files = a.files ?? [];
  insist(Array.isArray(files), "List individual work files.");
  for (const file of files) {
    insist(
      workDir && typeof file === "string" && safe(file) && outsideBundles(file),
      "Use relative work files outside bundles.",
    );
    await include(join(workDir, file), join("Work", file));
  }
  return { source, digest, projectBytes, workDir, totals, recoveryPoints, refs, media, sampler, review, items };
}

// Restrict moves to the disposable WAV copies generated by saveRoom. The
// reviewed audio must also exist byte-for-byte inside the offline player.
declare const __LISTENING_ROOM__: string;
async function roomCopy(path: string, signal?: AbortSignal) {
  const dir = dirname(path),
    name = basename(path),
    index = ["A.wav", "B.wav", "C.wav"].indexOf(name);
  insist(index >= 0, "Select a generated listening-room WAV.");
  const json = join(dir, "Comparison.json"),
    page = join(dir, "试听对比.html");
  const stamps = await Promise.all([json, page, path].map(stamp));
  const meta = JSON.parse((await readLocal(json, [".json"], 4 << 20, signal)).toString());
  const row = meta.clips?.[index];
  const html = await readLocal(page, [".html"], 96 << 20, signal);
  const wav = await readLocal(path, [".wav"], 24 << 20, signal);
  const hash = sha(wav);
  insist(
    row &&
      meta.audioCount === 0 &&
      row.sha256 === hash &&
      sha(html) === meta.htmlSHA256 &&
      wav.length === 44 + 4 * row.frames &&
      wav.toString("ascii", 0, 4) === "RIFF" &&
      wav.toString("ascii", 8, 16) === "WAVEfmt " &&
      wav.readUInt16LE(20) === 1 &&
      wav.readUInt16LE(22) === 2 &&
      wav.readUInt32LE(24) === row.sampleRate &&
      wav.readUInt16LE(34) === 16 &&
      wav.toString("ascii", 36, 40) === "data" &&
      wav.readUInt32LE(40) === 4 * row.frames,
    "Check the listening room manifest and original audio.",
  );
  const template =
    typeof __LISTENING_ROOM__ === "string"
      ? __LISTENING_ROOM__
      : readFileSync(new URL("../scripts/listening.html", import.meta.url), "utf8");
  const [prefix, suffix] = template.split("/*STUDIO_DATA*/ null"),
    text = html.toString();
  insist(
    text.startsWith(prefix) && text.endsWith(suffix),
    "Only the installed listening room format is supported.",
  );
  const data = JSON.parse(text.slice(prefix.length, -suffix.length));
  insist(
    data.title === meta.title && data.clips?.[index]?.audio === wav.toString("base64"),
    "Missing independent playback copy.",
  );
  return { hash, stamps };
}

type Move = { file: string; hash: string; identity: string; stamps: string[] };
const identity = (v: string) => v.split("-").slice(0, 4).join("-");
async function privateFolder(dir: string) {
  await direct(dir);
  const d = await lstat(dir);
  insist(
    d.isDirectory() && d.uid === process.getuid?.() && !(d.mode & 0o077),
    "Use the existing private quarantine.",
  );
}
async function organize(a: Args, signal?: AbortSignal): Promise<Outcome> {
  const restoring = a.action === "restore" || a.action === "previewRestore";
  const { workDir, source, digest, media, sampler, review, items, refs } = await inventory(
    { ...a, files: [] },
    signal,
  );
  insist(
    workDir &&
      digest === a.expectedDigest &&
      Array.isArray(a.files) &&
      a.files.length > 0 &&
      a.files.length <= 128,
    "Select a current project and a bounded work file list.",
  );
  insist(
    !workDir.toLowerCase().split(sep).includes(".logic-pilot-quarantine"),
    "Choose the original work root.",
  );
  const root = join(workDir, ".logic-pilot-quarantine");
  if (await statIf(root)) await privateFolder(root);
  const files = a.files
    .map((file) => {
      insist(
        typeof file === "string" && safe(file) && outsideBundles(file) && /^(?:.*\/)?[ABC]\.wav$/.test(file),
        "Only explicit listening room WAV paths qualify.",
      );
      return file;
    })
    .sort();
  insist(
    new Set(files.map((f) => f.normalize("NFC").toLowerCase())).size === files.length,
    "Duplicate work file.",
  );
  const moves: Move[] = [];
  let quarantine = String(a.quarantine ?? "");
  if (restoring) {
    insist(/^q_[0-9a-f]{64}$/.test(quarantine), "Use the quarantine ID returned by cleanup.");
    const dir = join(root, quarantine);
    await privateFolder(dir);
    const receipt = join(dir, "Moves.json");
    await stamp(receipt);
    const record = JSON.parse((await readLocal(receipt, [".json"], 4 << 20, signal)).toString());
    insist(
      "q_" + sha(stable(record)) === quarantine &&
        record.source === source &&
        record.workDir === workDir &&
        Array.isArray(record.moves),
      "Invalid quarantine record.",
    );
    for (const file of files) {
      const move = record.moves.find((v: Move) => v.file === file);
      insist(move, "File missing from quarantine record.");
      moves.push(move);
    }
  } else {
    insist(
      !sampler.invalid && !sampler.missing && !review.length,
      "Resolve uncertain project references first.",
    );
    const protectedPaths = new Set(
      [...items.map((i) => i.path), ...media.map((m) => m.name)].map((v) => v.normalize("NFC").toLowerCase()),
    );
    for (const file of files) {
      const path = join(workDir, file);
      insist(
        !protectedPaths.has(path.normalize("NFC").toLowerCase()) &&
          !refs.some((r) => r.name.toLowerCase() === basename(path).toLowerCase()),
        "Preserve referenced media.",
      );
      const { hash, stamps } = await roomCopy(path, signal);
      moves.push({ file, hash, stamps, identity: identity(stamps[2]) });
    }
    quarantine = "q_" + sha(stable({ source, workDir, digest, moves }));
  }
  const dir = join(root, quarantine);
  if (!restoring) insist(!(await statIf(dir)), "Quarantine already exists.");
  const dev = (await lstat(workDir)).dev;
  if (await statIf(root)) insist((await lstat(root)).dev === dev, "Use one volume.");
  const paths = [];
  for (const move of moves) {
    const original = join(workDir, move.file),
      held = join(dir, sha(move.file) + ".wav");
    const [from, to] = restoring ? [held, original] : [original, held];
    await direct(dirname(original));
    const before = await stamp(from);
    insist(
      (await lstat(from)).dev === dev &&
        (await lstat(dirname(original))).dev === dev &&
        !(await statIf(to)) &&
        identity(before) === move.identity &&
        (await digestFile(from, [".wav"], 24 << 20, signal)).sha256 === move.hash,
      "File changed, occupied or on another volume.",
    );
    paths.push({ from, to, before });
  }
  const plan = (restoring ? "restore_" : "cleanup_") + sha(stable([source, digest, quarantine, paths]));
  const summary = {
    source,
    digest,
    workDir,
    files,
    quarantine,
    plan,
    directory: dir,
    scope: "Reversible move only. No disk space is reclaimed.",
  };
  if (a.action === "previewCleanup" || a.action === "previewRestore") return { status: "observed", ...summary };
  insist(a.confirm === true && a.plan === plan, "Confirm the exact current file list and plan.");
  signal?.throwIfAborted();
  insist(
    (await packageInfo(source, false, signal)).digest === digest,
    "Refresh the changed project before moving files.",
  );
  if (!restoring) {
    await direct(workDir);
    if (!(await statIf(root))) await makeDir(root);
    await privateFolder(root);
    await makeDir(dir);
    await privateFolder(dir);
    await saveNew(join(dir, "Moves.json"), stable({ source, workDir, digest, moves }));
  }
  const completed: string[] = [];
  try {
    for (const [i, { from, to, before }] of paths.entries()) {
      signal?.throwIfAborted();
      const move = moves[i];
      await privateFolder(dir);
      await direct(dirname(to));
      if (!restoring) {
        const { hash, stamps } = await roomCopy(from, signal);
        insist(hash === move.hash && stable(stamps) === stable(move.stamps), "Listening room changed.");
      }
      insist(
        (await stamp(from)) === before && !(await statIf(to)) && (await lstat(dirname(to))).dev === dev,
        "Refresh the work file list.",
      );
      // macOS mv refuses replacement. The device checks rule out copy-and-remove.
      await exec("/bin/mv", ["-n", from, to]);
      insist(
        !(await statIf(from)) &&
          identity(await stamp(to)) === move.identity &&
          (await digestFile(to, [".wav"], 24 << 20)).sha256 === move.hash,
        "Recheck the quarantined file.",
      );
      completed.push(move.file);
    }
    return { status: "verified", ...summary, completed };
  } catch (error) {
    return {
      status: "partial",
      ...summary,
      completed,
      message: String(error).slice(0, 350),
      retryWithoutInspection: false,
    };
  }
}

export async function storage(a: Args, signal?: AbortSignal): Promise<Outcome> {
  let created: string | undefined;
  try {
    if (["previewCleanup", "cleanup", "previewRestore", "restore"].includes(String(a.action)))
      return await organize(a, signal);
    insist(["storage", "previewArchive", "archive"].includes(String(a.action)), "Choose a storage action.");
    const data = await inventory(a, signal);
    const { items, refs, media, review, ...summary } = data;
    const report = {
      ...summary,
      references: refs.length,
      placed: refs.filter((r) => r.placed).length,
      inactive: refs.filter((r) => !r.placed).length,
      mediaCount: media.length,
      media: media.slice(0, 24),
      reviewCount: review.length,
      review: review.slice(0, 24),
      copies: items.length,
      examples: items.slice(0, 12),
      scope:
        "Logical bytes by location. Work and selected files can overlap. Copies only. Relink external samples manually. Other plug-in libraries are unverified.",
    };
    if (a.action === "storage") return { status: "observed", ...report };
    insist(a.expectedDigest === data.digest, "Refresh the source digest.");
    const directory = await folderPath(a.directory);
    await direct(dirname(String(a.directory)));
    insist(
      directory.normalize("NFC") === String(a.directory).normalize("NFC"),
      "Use an exact destination path.",
    );
    insist(
      !directory.toLowerCase().split(sep).includes(".logic-pilot"),
      "Archive outside private recovery slots.",
    );
    const plan = "archive_" + sha(stable([directory, data]));
    if (a.action === "previewArchive") return { status: "observed", ...report, directory, plan };
    insist(a.plan === plan && a.confirm === true, "Confirm the unchanged archive preview.");
    signal?.throwIfAborted();
    await direct(dirname(directory));
    await makeDir(directory);
    created = directory;
    const made = new Set([directory]);
    for (const item of items) {
      signal?.throwIfAborted();
      let base = directory;
      for (const name of dirname(item.target).split(sep)) {
        await direct(base);
        base = join(base, name);
        if (!made.has(base)) {
          await makeDir(base);
          made.add(base);
        }
      }
      await direct(base);
      const to = join(directory, item.target),
        ext = [extname(to).toLowerCase()];
      insist((await stamp(item.path)) === item.stamp, "Archive source changed.");
      const copy = await digestFile(item.path, ext, sizeLimit, signal, to);
      await direct(to);
      insist(
        copy.sha256 === item.sha256 && (await digestFile(to, ext, sizeLimit, signal)).sha256 === item.sha256,
        "Archive readback changed.",
      );
    }
    insist(
      (await packageInfo(data.source, false, signal)).digest === data.digest,
      "Project changed during archive.",
    );
    for (const item of items) {
      signal?.throwIfAborted();
      insist((await stamp(item.path)) === item.stamp, "Archive source changed.");
    }
    await direct(directory);
    signal?.throwIfAborted();
    const manifest = join(directory, "Archive.json");
    const manifestSHA256 = await saveNew(
      manifest,
      JSON.stringify({ format: "logic-pilot-archive/1", plan, ...data }, null, 2),
    );
    return { status: "verified", ...report, directory, manifest, manifestSHA256, plan };
  } catch (error) {
    const message = String(error).slice(0, 350);
    return created
      ? { status: "partial", directory: created, message, originalsPreserved: true }
      : problem("storage", message);
  }
}
