import { withMasterLock } from "./master-lock.ts";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, readdir, unlink, rm } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { rmdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { insist, readLocal, sha, stable } from "./local.ts";
import { native } from "./bridge.ts";

export type Entry = {
  id: string;
  digest: string;
  core: string;
  side: Record<string, string>;
  at: string;
  parent: string;
  reason: string;
  payload?: string;
  parentPayload?: string;
  sampleDigest?: string;
};
export type Book = {
  master: string;
  format: "logic-pilot-master/1";
  pending?: Entry;
  best?: Entry;
  attachment?: { pid: number; project: string; core: string };
  history: Entry[];
  retired: Entry[];
  applying?: {
    previous: string;
    previousCore: string;
    revision: string;
    pid?: number;
    project?: string;
    previousPayload?: string;
  };
};
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
export async function statIf(path: string) {
  try {
    return await lstat(path);
  } catch (e) {
    if (!missing(e)) throw e;
  }
}
export function spaceFor(master: string) {
  return join(dirname(master), ".logic-pilot", sha(master.normalize("NFC")).slice(0, 24));
}
export function slot(space: string, id: string) {
  insist(
    /^work-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id),
    "Invalid private slot.",
  );
  return join(space, id);
}
export function pathOf(book: Book, e: Entry) {
  return join(slot(spaceFor(book.master), e.id), basename(book.master));
}
async function privateDirectory(path: string, create: boolean) {
  if (create)
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  const st = await statIf(path);
  if (!st) return false;
  insist(
    st.isDirectory() &&
      st.uid === process.getuid?.() &&
      (st.mode & 0o777) === 0o700 &&
      (await realpath(path)).normalize("NFC") === path.normalize("NFC"),
    "Use private owned staging directories without links.",
  );
  return true;
}
export async function checkSpace(master: string, create = false) {
  const space = spaceFor(master);
  return (await privateDirectory(dirname(space), create)) && (await privateDirectory(space, create));
}
function privateFile(st: Awaited<ReturnType<typeof statIf>>) {
  insist(
    st?.isFile() && st.nlink === 1 && st.uid === process.getuid?.() && !(st.mode & 0o077),
    "Untrusted project journal.",
  );
}
const hash = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
export async function loadBook(master: string): Promise<Book> {
  const space = spaceFor(master),
    path = join(space, "state.json");
  const st = (await checkSpace(master)) ? await statIf(path) : undefined;
  if (!st) return { master, format: "logic-pilot-master/1", history: [], retired: [] };
  privateFile(st);
  const { data, checksum } = JSON.parse((await readLocal(path, [".json"], 4 * 1024 * 1024)).toString());
  const book: Book = data;
  insist(
    book.format === "logic-pilot-master/1" &&
      book.master === master &&
      checksum === sha(stable(book)) &&
      Array.isArray(book.history) &&
      Array.isArray(book.retired),
    "Invalid master journal. Preserve the workspace for inspection.",
  );
  if (book.best !== undefined)
    insist(
      book.best?.reason === "best" && hash(book.best.side?.["Version.json"]),
      "Invalid best recovery point.",
    );
  const ids = new Set();
  for (const e of [
    ...book.history,
    ...book.retired,
    ...(book.best ? [book.best] : []),
    ...(book.pending ? [book.pending] : []),
  ]) {
    slot(space, e.id);
    insist(
      !ids.has(e.id) &&
        hash(e.digest) &&
        hash(e.core) &&
        hash(e.parent) &&
        (e.sampleDigest === undefined || hash(e.sampleDigest)) &&
        (e.payload === undefined || hash(e.payload)) &&
        (e.parentPayload === undefined || hash(e.parentPayload)) &&
        e.side &&
        Object.entries(e.side).every(([f, h]) => ["Production.json", "Version.json"].includes(f) && hash(h)),
      "Invalid or duplicated project record.",
    );
    ids.add(e.id);
  }
  if (book.attachment)
    insist(
      Number.isSafeInteger(book.attachment.pid) &&
        book.attachment.pid > 0 &&
        typeof book.attachment.project === "string" &&
        hash(book.attachment.core),
      "Invalid reattachment receipt.",
    );
  if (book.applying)
    insist(
      book.pending &&
        book.pending.id === book.applying.revision &&
        book.applying.previous === book.pending.parent &&
        hash(book.applying.previousCore),
      "Invalid swap journal.",
    );
  return book;
}
export async function saveBook(book: Book) {
  const space = spaceFor(book.master);
  insist(await checkSpace(book.master), "Workspace missing.");
  const tmp = join(space, ".journal-" + randomUUID());
  const fd = await open(tmp, "wx", 0o600);
  try {
    await fd.writeFile(JSON.stringify({ data: book, checksum: sha(stable(book)) }) + "\n");
    await fd.sync();
  } finally {
    await fd.close();
  }
  await rename(tmp, join(space, "state.json"));
  const dir = await open(space, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

export async function locked<T>(master: string, fn: (book: Book) => Promise<T>) {
  insist(await checkSpace(master, true), "Private workspace unavailable.");
  return withMasterLock(spaceFor(master), async () => fn(await loadBook(master)));
}

// Only explicitly tracked work slots are eligible for cleanup. Never scan
// the user's song directory for names that look like earlier versions.
export async function sidecars(master: string, id: string) {
  return readSidecars(slot(spaceFor(master), id), basename(master));
}
async function readSidecars(folder: string, packageName: string) {
  insist(await privateDirectory(folder, false), "Staging folder missing.");
  const side: Record<string, string> = {};
  const files = await readdir(folder);
  insist(
    files.some((f) => f.normalize("NFC") === packageName.normalize("NFC")),
    "Staged package missing.",
  );
  for (const file of files) {
    if (file.normalize("NFC") === packageName.normalize("NFC")) continue;
    insist(
      file === "Version.json" || file === "Production.json",
      "Unexpected files in work slot. Preserve this slot.",
    );
    const path = join(folder, file);
    privateFile(await lstat(path));
    side[file] = sha(await readLocal(path, [".json"], 16 * 1024 * 1024));
  }
  return side;
}

export async function verifyEntry(book: Book, entry: Entry) {
  const path = pathOf(book, entry);
  insist(stable(entry.side) === stable(await sidecars(book.master, entry.id)), "A protected receipt changed.");
  await verifyPackage(path, entry);
  return path;
}
async function verifyPackage(path: string, entry: Entry) {
  const check = await native("template", {
    action: "inspect",
    source: path,
    ...((entry.reason === "pre-apply" || entry.reason === "best") && entry.payload
      ? { requireSaved: false }
      : { diskSnapshot: entry.digest }),
  });
  if (entry.payload)
    insist(
      check.payloadDigest === entry.payload &&
        ["none", "display", "journal"].includes(String(check.autosaveState)),
      "Recovery point contains unrecognized journal data.",
    );
  insist(
    check.status === "observed" && check.digest === entry.digest && check.projectDataSHA256 === entry.core,
    "The staged package or recovery point changed. Inspect its contents.",
  );
}

async function directoryID(path: string) {
  const st = await lstat(path, { bigint: true });
  insist(
    st.isDirectory() &&
      Number(st.uid) === process.getuid?.() &&
      (await realpath(path)).normalize("NFC") === path.normalize("NFC"),
    "Staging directory changed.",
  );
  return String(st.dev) + "/" + String(st.ino);
}

// Resolve every document, not just Tracks windows. Directory URLs can have a
// trailing slash or a different spelling (/var, case, Unicode, Finder aliases).
async function requireUnused(folder: string, packageID: string) {
  const state = await native("doctor", {});
  if (state.status === "observed" && state.instances === 0) return;
  insist(
    state.status === "observed" && state.instances === 1 && typeof state.pid === "number",
    "Cannot verify Logic instances.",
  );
  const current = await native("state", {});
  insist(
    current.status === "observed" &&
      current.pid === state.pid &&
      current.windowsAccessible === true &&
      !current.hidden &&
      !current.blockingWindow &&
      Array.isArray(current.windows),
    "Cannot verify open documents.",
  );
  for (const w of current.windows) {
    if (!w.document) {
      insist(!w.arrange && w.subrole !== "AXStandardWindow", "Unidentified Logic document.");
      continue;
    }
    const doc = await realpath(fileURLToPath(w.document));
    const st = await lstat(doc, { bigint: true });
    insist(
      String(st.dev) + "/" + String(st.ino) !== packageID &&
        !doc.normalize("NFC").startsWith(folder.normalize("NFC") + sep),
      "Work slot may be open in Logic.",
    );
  }
}

async function retireSlot(book: Book, entry: Entry, folder: string) {
  insist(
    !book.applying &&
      entry.id !== book.pending?.id &&
      entry.id !== book.best?.id &&
      !book.history.some((e) => e.id === entry.id) &&
      hash(entry.side["Version.json"]),
    "Not an inactive, journaled work slot.",
  );
  const path = pathOf(book, entry),
    parentID = await directoryID(folder),
    packageID = await directoryID(path);
  const unchanged = async (p: string) => {
    insist(
      (await directoryID(folder)) === parentID && (await directoryID(p)) === packageID,
      "Staging target changed.",
    );
    insist(
      stable(await readSidecars(folder, basename(p))) === stable(entry.side),
      "Work slot contents changed.",
    );
  };
  await verifyEntry(book, entry);
  await requireUnused(folder, packageID);
  await unchanged(path);
  // Isolate just the known package before the final hash. Never recursively
  // delete a work directory: unexpected siblings, even late arrivals, survive.
  const isolated = join(folder, ".retiring-" + randomUUID() + ".logicx");
  await rename(path, isolated);
  try {
    await verifyPackage(isolated, entry);
    await requireUnused(folder, packageID);
    await unchanged(isolated);
  } catch (e) {
    // Never overwrite a new entry. If restoration is unsafe leave both
    // visible to recovery in the same private slot, flagged cleanupPending.
    if (
      (await directoryID(folder)) === parentID &&
      (await directoryID(isolated)) === packageID &&
      !(await statIf(path))
    )
      await rename(isolated, path);
    throw e;
  }
  await rm(isolated, { recursive: true, force: false });
  for (const [name, digest] of Object.entries(entry.side)) {
    insist(name === "Version.json" || name === "Production.json", "Unknown receipt.");
    const file = join(folder, name);
    privateFile(await lstat(file));
    insist(
      sha(await readLocal(file, [".json"], 16 * 1024 * 1024)) === digest &&
        (await directoryID(folder)) === parentID,
      "Receipt changed during cleanup.",
    );
    await unlink(file);
  }
  if ((await directoryID(folder)) === parentID) await rmdir(folder);
}

export async function cleanup(book: Book) {
  if (!book.retired.length) return;
  const kept: Entry[] = [];
  for (const entry of book.retired) {
    const folder = slot(spaceFor(book.master), entry.id);
    try {
      if (!(await statIf(folder))) continue;
      await retireSlot(book, entry, folder);
    } catch {
      kept.push(entry);
    }
  }
  book.retired = kept;
  await saveBook(book);
}

export async function currentReceipt(source: string) {
  if (source.split(sep).includes(".logic-pilot")) return;
  const book = await loadBook(source);
  insist(!book.applying, "Recover the interrupted master update before verifying.");
  insist(!book.applying, "Inspect and recover the unfinished master update before verification.");
  const e = book.history[0];
  if (!e || !e.side["Version.json"]) return;
  const path = join(slot(spaceFor(source), e.id), "Version.json");
  insist(
    (await privateDirectory(dirname(path), false)) &&
      sha(await readLocal(path, [".json"], 16 * 1024 * 1024)) === e.side["Version.json"],
    "Master verification receipt changed.",
  );
  return path;
}
