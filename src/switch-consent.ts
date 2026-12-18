import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { isAbsolute, normalize } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { problem, type Outcome } from "./bridge.ts";

export type ConsentScope = {
  kind: "switch" | "reload";
  pid: number;
  project: string;
  source: string;
  target: string;
  digest: string;
};

type Decision =
  | "none"
  | "pending"
  | "approved"
  | "denied"
  | "dismissed"
  | "expired"
  | "revoked"
  | "consumed"
  | "unavailable";
type Request = {
  id: string;
  scope: ConsentScope;
  child: ChildProcessWithoutNullStreams;
  expires: number;
  mode?: "once" | "task";
  timer?: NodeJS.Timeout;
  window: { visible: boolean; key: boolean; reason: string };
};

const bridge = fileURLToPath(new URL("../dist/logic-bridge", import.meta.url));
const openPanel = () => spawn(bridge, ["--switch-consent"], { stdio: "pipe" });
const minute = 60000;

function valid(s: ConsentScope) {
  return (
    (s.kind === "reload" || s.kind === "switch") &&
    Number.isSafeInteger(s.pid) &&
    s.pid > 0 &&
    /^p_[a-f0-9]{20}$/.test(s.project) &&
    /^[a-f0-9]{64}$/.test(s.digest) &&
    [s.source, s.target].every(
      (p) =>
        typeof p === "string" &&
        isAbsolute(p) &&
        normalize(p) === p &&
        /\.logicx$/i.test(p) &&
        !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(p) &&
        Buffer.byteLength(p) < 4096,
    ) &&
    (s.kind === "reload") === (s.source === s.target)
  );
}

function matches(r: Request, s: ConsentScope) {
  const old = r.scope;
  return (
    valid(s) &&
    old.kind === s.kind &&
    old.pid === s.pid &&
    old.source === s.source &&
    old.target === s.target &&
    ((s.kind === "reload" && r.mode === "task") || (old.project === s.project && old.digest === s.digest))
  );
}

// One private approval panel per MCP connection. No tool accepts a decision
// or request nonce. The process must still be alive when its grant is used.
export class SwitchConsent {
  private current?: Request;
  private decision: Decision = "none";
  private readonly launch: typeof openPanel;

  constructor(launch = openPanel) {
    this.launch = launch;
  }

  private finish(what: Decision) {
    const r = this.current;
    this.current = undefined;
    this.decision = what;
    clearTimeout(r?.timer);
    if (r?.child.stdin.writable) r.child.stdin.end();
  }

  private deadline(r: Request, duration: number) {
    clearTimeout(r.timer);
    r.expires = Date.now() + duration;
    r.timer = setTimeout(() => {
      if (this.current === r) this.finish("expired");
    }, duration);
    r.timer.unref();
  }

  private live() {
    const r = this.current;
    if (!r) return;
    if (Date.now() >= r.expires) this.finish("expired");
    else if (
      !r.child.stdin.writable ||
      r.child.killed ||
      r.child.exitCode !== null ||
      r.child.signalCode !== null
    )
      this.finish("dismissed");
    else return r;
  }

  status(): Outcome {
    const r = this.live();
    return {
      status: "observed",
      consent: this.decision,
      ...(r
        ? {
            scope: { ...r.scope },
            mode: r.mode,
            expiresInSeconds: Math.ceil((r.expires - Date.now()) / 1000),
            window: { ...r.window },
          }
        : {}),
    };
  }

  async request(scope: ConsentScope): Promise<Outcome> {
    if (!valid(scope))
      return problem("consent_scope", "Check the current Logic project and the exact package path and digest.");
    const existing = this.live();
    if (existing) {
      if (matches(existing, scope)) return this.status();
      return problem("consent_busy", "Revoke the existing permission request before changing targets.");
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.launch();
    } catch {
      this.finish("unavailable");
      return problem("consent_panel", "The consent window could not start.");
    }
    const r: Request = {
      id: randomUUID(),
      scope: { ...scope },
      child,
      expires: 0,
      window: { visible: false, key: false, reason: "starting" },
    };
    this.current = r;
    this.decision = "pending";
    this.deadline(r, 2 * minute);
    child.stderr.resume();
    const failed = () => {
      if (this.current === r) this.finish("unavailable");
    };
    child.once("error", failed);
    child.stdin.on("error", failed);
    child.once("close", () => {
      if (this.current === r) this.finish("dismissed");
    });
    const reader = createInterface({ input: child.stdout });
    reader.on("error", failed);
    reader.once("close", () => {
      if (this.current === r) this.finish("dismissed");
    });
    reader.on("line", (line) => {
      if (this.live() !== r || line.length > 2048) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || msg.id !== r.id || msg.pid !== child.pid) return;
      switch (msg.event) {
        case "window":
          r.window = {
            visible: msg.visible === true,
            key: msg.key !== false,
            reason: String(msg.reason || ""),
          };
          break;
        case "approved":
          if (
            this.decision !== "pending" ||
            !r.window.visible ||
            r.window.key ||
            (msg.mode !== "once" && !(msg.mode === "task" && r.scope.kind === "reload"))
          )
            return;
          r.mode = msg.mode;
          this.decision = "approved";
          this.deadline(r, msg.mode === "task" ? 720 * minute : 2 * minute);
          break;
        case "denied":
        case "expired":
        case "revoked":
        case "dismissed":
        case "unavailable":
          this.finish(msg.event);
          break;
      }
    });
    child.stdin.write(JSON.stringify({ ...r.scope, id: r.id }) + "\n");
    return this.status();
  }

  consume(scope: ConsentScope): boolean {
    const r = this.live();
    if (!r || this.decision !== "approved") return false;
    if (!matches(r, scope)) {
      this.finish("revoked");
      return false;
    }
    if (r.mode !== "task") this.finish("consumed");
    return true;
  }

  revoke(): Outcome {
    this.finish("revoked");
    return { ...this.status(), status: "verified" };
  }

  shutdown() {
    this.finish("revoked");
  }
}
