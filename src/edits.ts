import { randomUUID } from "node:crypto";
import type { Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";

type Undo = { stamp: number; proof: Args };
export class EditReceipts {
  private steps = new Map<string, Undo>();
  readonly invoke: typeof native;
  constructor(invoke: typeof native = native) {
    this.invoke = invoke;
  }
  async run(a: Args, signal?: AbortSignal, guard = false): Promise<Outcome> {
    const now = Date.now();
    for (const [id, v] of this.steps) if (v.stamp + 1800000 <= now) this.steps.delete(id);
    if (a.action === "restore") {
      const id = String(a.receipt),
        evidence = this.steps.get(id);
      if (!evidence || !a.confirm || evidence.proof.project !== a.project)
        return problem("restore_receipt", "Use the same project and a valid receipt on this connection.");
      this.steps.delete(id);
      const result = await this.invoke(
        "edit",
        { ...evidence.proof, action: "restore", confirm: true },
        signal,
        guard,
      );
      if (result.status === "refused" && Array.isArray(result.dispatched) && result.dispatched.length === 0)
        this.steps.set(id, evidence);
      return result;
    }
    const { _restore, ...result } = await this.invoke("edit", a, signal, guard);
    if (result.status === "verified" && _restore && typeof _restore === "object" && a.action === "apply") {
      const id = "restore_" + randomUUID();
      if (this.steps.size >= 64) this.steps.delete(this.steps.keys().next().value!);
      this.steps.set(id, { stamp: now, proof: _restore as Args });
      return { ...result, receipt: id, receiptExpiresSeconds: 1800 };
    }
    return result;
  }
}
