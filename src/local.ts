import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, mkdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";

export type JSONMap = Record<string, unknown>;
export const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export function stable(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
export function insist(ok: unknown, why: string): asserts ok {
  if (!ok) throw Error(why);
}
export function nameOf(value: unknown, limit = 80) {
  insist(typeof value === "string", "A name is required.");
  const name = value.normalize("NFC").trim();
  insist(
    name.length > 0 &&
      Buffer.byteLength(name) <= limit &&
      !/^[.]/.test(name) &&
      !/[\/\\:\x00-\x1f\x7f]/.test(name),
    "Use a short, printable name without separators.",
  );
  return name;
}
export function outsideBundles(path: string) {
  return !path
    .split(sep)
    .some((part) =>
      /\.(logicx|logic|app|component|plugin|vst3?|bundle|band|patch|framework|photoslibrary)$/i.test(part),
    );
}
export async function folderPath(input: unknown, existing = false) {
  insist(
    typeof input === "string" && isAbsolute(input) && !input.match(/[\x00-\x1f]/),
    "Use an absolute local folder.",
  );
  const path = resolve(input),
    dir = await realpath(dirname(path)),
    last = nameOf(basename(path), 170);
  const out = join(dir, last);
  insist(
    last === basename(path).normalize("NFC") && outsideBundles(out) && (await stat(dir)).isDirectory(),
    "Choose a folder outside a project or app bundle.",
  );
  const file = await lstat(out).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return null;
  });
  if (existing) insist(file?.isDirectory() && !file.isSymbolicLink(), "No local folder at this path.");
  else insist(!file, "Output folder already exists. Choose an unused name.");
  return out;
}
export async function readLocal(path: string, extensions: string[], limit: number, signal?: AbortSignal) {
  const f = await mediaHandle(path, extensions, limit);
  try {
    const { size } = await f.stat();
    const bytes = Buffer.alloc(size);
    let at = 0;
    while (at < size) {
      signal?.throwIfAborted();
      const { bytesRead } = await f.read(bytes, at, Math.min(1024 * 1024, size - at), at);
      insist(bytesRead, "Unexpected end of file.");
      at += bytesRead;
    }
    insist((await f.stat()).size === size, "Input changed while reading.");
    return bytes;
  } finally {
    await f.close();
  }
}
export async function mediaHandle(path: string, extensions: string[], limit: number) {
  insist(
    isAbsolute(path) && !path.match(/[\x00-\x1f]/) && extensions.includes(extname(path).toLowerCase()),
    "Use an absolute local media file of a supported type.",
  );
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await f.stat();
    insist(info.isFile() && info.size > 0 && info.size <= limit, "Invalid file type or size.");
    return f;
  } catch (e) {
    await f.close();
    throw e;
  }
}
export async function digestFile(
  path: string,
  extensions: string[],
  limit: number,
  signal?: AbortSignal,
  destination?: string,
) {
  const input = await mediaHandle(path, extensions, limit);
  try {
    const info = await input.stat();
    const out = destination ? await open(destination, "wx", 0o600) : null;
    try {
      const h = createHash("sha256");
      let count = 0;
      for await (const chunk of input.createReadStream({
        autoClose: false,
        signal,
        highWaterMark: 1024 * 1024,
      })) {
        count += chunk.length;
        insist(count <= info.size, "Source grew during copy.");
        h.update(chunk);
        if (out) await out.writeFile(chunk);
      }
      const last = await input.stat();
      insist(
        count === info.size && last.size === count && last.mtimeMs === info.mtimeMs,
        "Source changed during copy.",
      );
      if (out) await out.sync();
      return { size: count, sha256: h.digest("hex") };
    } finally {
      await out?.close();
    }
  } finally {
    await input.close();
  }
}
export async function makeDir(path: string) {
  await mkdir(path, { mode: 0o700 });
}
export async function saveNew(path: string, bytes: string | Buffer) {
  await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
  const digest = await digestFile(path, [extname(path).toLowerCase()], Math.max(Buffer.byteLength(bytes), 1));
  insist(digest.sha256 === sha(bytes), "Output bytes changed during readback.");
  return digest.sha256;
}
