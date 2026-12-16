import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Args } from "./catalog.ts";
import type { Outcome } from "./bridge.ts";

const views = new Set(["state", "snapshot", "doctor", "mode"]);
const queries = new Map(
  Object.entries({
    tracks: "list",
    regions: "list",
    events: "list",
    mixer: "list",
    plugins: "windows",
    template: "inspect",
    transport: "get",
  }),
);
const invalid = (code: string): Outcome => ({
  status: "refused",
  code,
  message: "Read pipe stopped. Reinspect the target.",
  dispatched: [],
});

// Serialized on the MCP connection. A busy reader, a guarded probe or a
// different bridge version falls back to an ordinary isolated invocation.
// No retries, state sharing with writes or cross-client listeners.
export class ReadPipe {
  private child?: ChildProcessWithoutNullStreams;
  private pending?: { resolve: (o: Outcome) => void; input: string };
  private ready = false;
  private disabled = false;
  private buffered = "";
  private idle?: NodeJS.Timeout;
  stop(code = "read_closed") {
    clearTimeout(this.idle);
    const c = this.child;
    this.child = undefined;
    this.ready = false;
    this.buffered = "";
    this.pending?.resolve(invalid(code));
    if (c) {
      c.stdin.end();
      c.kill("SIGKILL");
    }
  }
  private create(binary: string) {
    const child = spawn(binary, ["--serve-reads"], { stdio: "pipe" });
    this.child = child;
    child.stderr.resume();
    child.stdin.on("error", () => {
      if (this.child === child) this.stop("read_io");
    });
    child.on("error", () => {
      if (this.child === child) this.stop("read_start");
    });
    child.on("close", () => {
      if (this.child === child) this.stop("read_exit");
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (bytes: string) => {
      if (child !== this.child) return;
      this.buffered += bytes;
      if (this.buffered.length > 14 * 1024 * 1024) return this.stop("oversize");
      const nl = this.buffered.indexOf("\n");
      if (nl < 0) return;
      const frame = this.buffered.slice(0, nl);
      this.buffered = this.buffered.slice(nl + 1);
      if (!this.pending || this.buffered.length) return this.stop("read_frame");
      if (!this.ready) {
        if (frame !== "LP-READ-1") {
          this.disabled = true;
          return this.stop("read_version");
        }
        this.ready = true;
        child.stdin.write(this.pending.input);
        return;
      }
      try {
        const out = JSON.parse(frame);
        if (typeof out?.status !== "string") throw Error();
        this.pending.resolve(out);
      } catch {
        this.stop("read_frame");
      }
    });
  }
  read(binary: string, op: string, args: Args, signal?: AbortSignal) {
    if (this.disabled || this.pending || (!views.has(op) && queries.get(op) !== String(args.action))) return;
    const input = JSON.stringify({ op, args }) + "\n";
    if (Buffer.byteLength(input) > 65536) return;
    if (signal?.aborted) return Promise.resolve(invalid("cancelled"));
    clearTimeout(this.idle);
    return new Promise<Outcome>((resolve) => {
      const cancel = () => this.stop("cancelled");
      const timeout = setTimeout(() => this.stop("timeout"), 40000);
      const welcome = setTimeout(() => {
        if (!this.ready) {
          this.disabled = true;
          this.stop("read_version");
        }
      }, 4000);
      this.pending = {
        input,
        resolve: (out) => {
          this.pending = undefined;
          clearTimeout(timeout);
          clearTimeout(welcome);
          signal?.removeEventListener("abort", cancel);
          this.idle = setTimeout(() => this.stop(), 30000);
          this.idle.unref();
          resolve(out);
        },
      };
      signal?.addEventListener("abort", cancel, { once: true });
      if (!this.child) this.create(binary);
      else if (this.ready) this.child.stdin.write(input);
    });
  }
}
