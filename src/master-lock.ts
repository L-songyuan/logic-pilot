import childProcess from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const bridge = fileURLToPath(new URL("../dist/logic-bridge", import.meta.url));
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

async function onDirectory<T>(space: string, operation: (fd: number) => Promise<T>) {
  const handle = await open(space, flags);
  try {
    return await operation(handle.fd);
  } finally {
    // Last reference to the shared flock, even if the helper died early.
    await handle.close();
  }
}

function request(space: string, fd: number): Promise<boolean>;
function request<T>(space: string, fd: number, fn: () => Promise<T>): Promise<T>;
async function request<T>(space: string, fd: number, fn?: () => Promise<T>): Promise<T | boolean> {
  const child = childProcess.spawn(bridge, ["--master-lock"], { stdio: ["pipe", "pipe", "ignore", fd] });
  const input = child.stdin!,
    output = child.stdout!;
  const reader = createInterface({ input: output });
  const lines = reader[Symbol.asyncIterator]();
  let failed = false;
  const broken = () => {
    failed = true;
  };
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  child.on("error", broken);
  reader.on("error", broken);
  input.on("error", broken);
  const healthy = () =>
    !failed && input.writable && !child.killed && child.exitCode === null && child.signalCode === null;
  const watch = () => setTimeout(() => child.kill("SIGKILL"), 8000);
  let timer = watch();
  try {
    input.write(JSON.stringify({ path: space, mode: fn ? "hold" : "query" }) + "\n");
    const start = (await lines.next()).value;
    if (!fn || start !== "held") {
      input.end();
      if ((await closed) !== 0 || failed || (start !== "busy" && (fn || start !== "free")))
        throw Error("Cannot verify the private master workspace lock.");
      if (!fn) return start === "busy";
      throw Error("Another connection holds this master. Refresh its status before retrying.");
    }
    if (!healthy()) throw Error("The master lock was interrupted before the operation.");
    clearTimeout(timer);
    try {
      return await fn();
    } finally {
      // Do not return success if the authenticated directory changed or the
      // lock holder disconnected. Never replay a possibly completed change.
      timer = watch();
      if (!healthy()) throw Error("Master lock disconnected. Check project state before continuing.");
      input.end("release\n");
      const ack = (await lines.next()).value;
      if (ack !== "released" || (await closed) !== 0 || failed)
        throw Error("Master workspace changed or disconnected. Check project state before continuing.");
    }
  } finally {
    clearTimeout(timer);
    reader.close();
    if (input.writable) input.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

export function withMasterLock<T>(space: string, fn: () => Promise<T>): Promise<T> {
  return onDirectory(space, (fd) => request(space, fd, fn));
}

export async function masterLocked(space: string): Promise<boolean> {
  try {
    return await onDirectory(space, (fd) => request(space, fd));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
