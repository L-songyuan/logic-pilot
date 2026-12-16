import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Args } from "./catalog.ts";

// This pipe is private to one MCP process. The view can submit a request for
// review, never a Logic command, file name, or a decision to resume writing.
export class TaskWindow {
  private child?: ChildProcessWithoutNullStreams;
  private request: (job: string, command: number, sequence: number) => void;
  private info?: Args;
  private auto = false;
  constructor(request: (job: string, command: number, sequence: number) => void) {
    this.request = request;
  }
  get active() {
    return !!this.child;
  }
  get status() {
    return this.info;
  }
  update(packet: Args) {
    if (this.child?.stdin.writable)
      this.child.stdin.write(JSON.stringify({ ...packet, automaticWindow: this.auto }) + "\n");
  }
  close() {
    const win = this.child;
    this.child = undefined;
    if (win?.stdin.writable) win.stdin.end();
    this.info = undefined;
  }
  async open(packet: Args, automatic: boolean) {
    if (this.child) {
      this.update(packet);
      return;
    }
    const cmd = fileURLToPath(new URL("../dist/logic-bridge", import.meta.url));
    const child = spawn(cmd, ["--progress-panel"], { stdio: "pipe" });
    this.child = child;
    this.auto = automatic;
    this.info = { visible: false, reason: "starting" };
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout });
    await new Promise<void>((resolve, reject) => {
      let ready = false,
        settled = false,
        seq = 0;
      const stop = (reason: string) => {
        clearTimeout(timer);
        if (this.child === child) {
          this.child = undefined;
          this.info = { visible: false, reason };
        }
        if (!settled) {
          settled = true;
          reject(Error("Collaboration display " + reason));
        }
      };
      const timer = setTimeout(() => {
        stop("timeout");
        child.kill();
      }, 5000);
      child.on("error", () => stop("unavailable"));
      child.stdin.on("error", () => stop("disconnected"));
      child.once("exit", () => stop("closed"));
      lines.on("line", (line) => {
        if (this.child !== child) return;
        if (!ready && line === "ready") {
          ready = true;
          this.update(packet);
          return;
        }
        if (!ready || line.length > 4096) return;
        let r: Args;
        try {
          r = JSON.parse(line);
        } catch {
          return;
        }
        if (!r || r.job !== packet.id) return;
        if (r.event === "window" && r.pid === child.pid) {
          this.info = {
            visible: r.visible === true,
            reason: r.reason,
            window: r.windowNumber,
            key: r.key === true,
            frontUnchanged: r.frontUnchanged === true,
          };
          if (!settled) {
            clearTimeout(timer);
            settled = true;
            resolve();
          }
        } else if (
          r.event === "request" &&
          Number.isSafeInteger(r.command) &&
          Number(r.command) >= 1 &&
          Number(r.command) <= 5 &&
          Number.isSafeInteger(r.sequence) &&
          Number(r.sequence) > seq
        ) {
          seq = Number(r.sequence);
          this.request(String(r.job), Number(r.command), seq);
        } else if (r.event === "dismissed") {
          child.stdin.end();
          stop("dismissed");
        }
      });
    });
  }
}
