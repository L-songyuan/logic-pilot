import { isAbsolute, normalize } from "node:path";
import { problem, type Outcome } from "./bridge.ts";

export type ConsentScope = {
  kind: "switch" | "reload";
  pid: number;
  project: string;
  source: string;
  target: string;
  digest: string;
};
type Grant = { scope: ConsentScope; job?: string; allowedPaths?: string[] };
type Decision = "none" | "approved" | "revoked" | "consumed";

function named(p: string) {
  return (
    typeof p === "string" &&
    isAbsolute(p) &&
    normalize(p) === p &&
    /\.logicx$/i.test(p) &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(p) &&
    Buffer.byteLength(p) < 4096
  );
}
export function validSwitch(s: ConsentScope) {
  return (
    s.kind === "switch" &&
    Number.isSafeInteger(s.pid) &&
    s.pid > 0 &&
    /^p_[a-f0-9]{20}$/.test(s.project) &&
    /^[a-f0-9]{64}$/.test(s.digest) &&
    named(s.source) &&
    named(s.target) &&
    s.source !== s.target
  );
}

// The client attests to an explicit instruction in the conversation. The
// service never reads chat text. Grants live only in the originating Engine.
export class SwitchConsent {
  private grant?: Grant;
  private decision: Decision = "none";
  private epoch = 0;
  get generation() {
    return this.epoch;
  }
  status(): Outcome {
    const r = this.grant;
    return {
      status: "observed",
      consent: this.decision,
      ...(r
        ? {
            scope: { ...r.scope },
            mode: r.allowedPaths ? "task" : "once",
            allowedPaths: r.allowedPaths?.slice(),
            authority: "client_declaration",
          }
        : {}),
    };
  }
  request(scope: ConsentScope, userAuthorized: unknown, job?: string, allowedPaths?: string[]): Outcome {
    if (userAuthorized !== true || !validSwitch(scope))
      return problem(
        "switch_consent",
        "Use an explicit user instruction in chat and identify the exact destination.",
      );
    if (
      allowedPaths !== undefined &&
      (!job ||
        !Array.isArray(allowedPaths) ||
        !allowedPaths.every(named) ||
        new Set(allowedPaths).size !== allowedPaths.length ||
        !allowedPaths.includes(scope.source) ||
        !allowedPaths.includes(scope.target))
    )
      return problem(
        "consent_scope",
        "Attach progress and include the current and target packages in the exact approved project list.",
      );
    this.grant = { scope: { ...scope }, job, allowedPaths: allowedPaths?.slice() };
    this.decision = "approved";
    return { ...this.status(), status: "verified" };
  }
  matches(s: ConsentScope, job?: string) {
    const r = this.grant;
    if (!r || !validSwitch(s) || r.scope.pid !== s.pid || r.job !== job) return false;
    if (r.allowedPaths) return r.allowedPaths.includes(s.source) && r.allowedPaths.includes(s.target);
    const old = r.scope;
    return (
      old.project === s.project && old.source === s.source && old.target === s.target && old.digest === s.digest
    );
  }
  // Called on the native dispatch challenge, after rechecking the checkpoint.
  consume(s: ConsentScope, job?: string) {
    if (!this.matches(s, job)) return false;
    if (!this.grant?.allowedPaths) {
      this.grant = undefined;
      this.decision = "consumed";
    }
    return true;
  }
  revoke(): Outcome {
    this.epoch++;
    this.grant = undefined;
    this.decision = "revoked";
    return { ...this.status(), status: "verified" };
  }
  shutdown() {
    this.revoke();
  }
}
