import { observeNative } from "./diagnostic-events.ts";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import type { Duplex } from "node:stream";
import type { Socket } from "node:net";
import { ReadPipe } from "./read-pipe.ts";
import { fileURLToPath } from "node:url";
import type { Args } from "./catalog.ts";
export type Outcome = { status: string; [k: string]: unknown };
export function problem(code: string, message: string, details: Args = {}): Outcome {
  return { status: "refused", code, message, details, dispatched: [] };
}
export function failed(out: Outcome) {
  return ["refused", "uncertain", "failed", "partial"].includes(out.status);
}
const bridge = fileURLToPath(new URL("../dist/logic-bridge", import.meta.url));
const LIMIT = 14 * 1024 * 1024;
let reads: ReadPipe | undefined;
export function useReadPipe(enabled: boolean) {
  reads?.stop();
  reads = enabled ? new ReadPipe() : undefined;
}
export function native(
  op: string,
  args: Args,
  signal?: AbortSignal,
  cooperate = false,
  authorize?: () => boolean,
): Promise<Outcome> {
  return observeNative(op, args, invoke(op, args, signal, cooperate, authorize));
}
function invoke(
  op: string,
  args: Args,
  signal?: AbortSignal,
  cooperate = false,
  authorize?: () => boolean,
): Promise<Outcome> {
  const read = cooperate ? undefined : reads?.read(bridge, op, args, signal);
  if (read) return read;
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(problem("cancelled", "Cancelled before dispatch."));
    // The bridge persists an audio receipt before asking for the final Save press.
    // After acknowledging this one-shot handoff we can stop waiting, but cannot
    // safely interrupt the child or infer that the operation needs repeating.
    const bounceId =
      (op === "bounce" && args.action === "render") || (op === "files" && args.action === "save")
        ? randomUUID()
        : undefined;
    let handedOff = false;
    let handoffTimeout: NodeJS.Timeout | undefined;
    const child = spawn(bridge, [], {
      stdio: ["pipe", "pipe", "pipe", authorize || bounceId ? "pipe" : "ignore"],
      env: { ...process.env, ...(cooperate ? { LOGIC_PILOT_COOPERATE: "1" } : {}) },
    });
    if (authorize || bounceId) {
      const pipe = child.stdio[3] as Duplex;
      pipe.on("error", () => {});
      pipe.once("data", (challenge: Buffer) => {
        let ok = false;
        try {
          if (challenge.length === 1 && !signal?.aborted && !reason) {
            if (bounceId && challenge[0] === 66) {
              ok = handedOff = true;
              handoffTimeout = setTimeout(() => kill("handoff"), 3500);
            } else if (challenge[0] === 63 && authorize) ok = authorize();
          }
        } catch {
          /* Reject unreadable or expired grants. */
        }
        pipe.end(ok ? "Y" : "N");
      });
    }
    let reason = "",
      done = false,
      bytes = 0,
      err = "";
    const chunks: Buffer[] = [];
    const pending = (): Outcome => ({
      status: "uncertain",
      code: "bounce_handoff",
      bounceId,
      retryWithoutInspection: false,
      message: "Save may have been submitted. Poll logic_bounce status with bounceId. Do not resubmit.",
    });
    const kill = (why: string) => {
      if (!done && !reason) {
        reason = why;
        if (handedOff) {
          child.unref();
          for (const io of child.stdio) (io as Socket | null)?.unref?.();
          return finish(pending());
        }
        if (op === "hear" || (op === "events" && args.action === "applySequence")) {
          // Allow the native transport cleanup to finish before the process exits.
          child.kill("SIGUSR1");
          if (!["audition", "applySequence"].includes(String(args.action)))
            setTimeout(() => {
              if (child.exitCode === null && !done) child.kill("SIGKILL");
            }, 3000).unref();
        } else child.kill("SIGKILL");
      }
    };
    // Never kill a process between closing, exchanging and reopening a
    // master. The grant callback checks cancellation before the first write.
    const abort = () => {
      if (op !== "masterReload") kill("cancelled");
    };
    const timeout = setTimeout(
      () => kill("timeout"),
      bounceId
        ? 90000
        : op === "masterReload" || op === "transcriptionAudio"
          ? 180000
          : op === "hear" || (op === "events" && args.action === "applySequence")
            ? 90000
            : op === "mix" || (op === "project" && args.action === "checkpoint")
              ? 55000
              : 40000,
    );
    signal?.addEventListener("abort", abort, { once: true });
    const finish = (out: Outcome) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      clearTimeout(handoffTimeout);
      signal?.removeEventListener("abort", abort);
      resolve(out);
    };
    child.stdout!.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > (op === "hear" && args.retain === true ? 34 * 1024 * 1024 : LIMIT)) kill("oversize");
      else chunks.push(chunk);
    });
    child.stderr!.on("data", (c: Buffer) => {
      if (err.length < 1600) err += c.toString("utf8").slice(0, 1600);
    });
    child.stdin!.on("error", () => {});
    child.on("error", (e) =>
      finish(
        handedOff
          ? pending()
          : problem("bridge_start", "Unable to start the signed Logic bridge. Run the installer.", {
              reason: e.message,
            }),
      ),
    );
    child.on("close", (code) => {
      if (reason && op === "hear" && args.action === "audition" && code === 0) {
        try {
          const out = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (out.details?.audioDiscarded === true && ["uncertain", "refused"].includes(out.status)) {
            return finish({
              status: "uncertain",
              code: reason,
              nativeCode: out.code,
              message: out.message,
              details: out.details,
              retryWithoutInspection: false,
            });
          }
        } catch {
          /* No verified readback. */
        }
      }
      if (!reason && code === 0) {
        try {
          const out = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (out && typeof out.status === "string") return finish(out);
        } catch {}
      }
      if (handedOff) return finish(pending());
      finish({
        status: "uncertain",
        code: reason || "bridge_exit",
        ...(op === "hear" && args.action === "audition"
          ? { stopConfirmed: false, playheadRestored: false, audioDiscarded: true }
          : {}),
        message: "Native call did not return a valid result. Check Logic before retrying.",
        exit: code,
        diagnostic: err.slice(0, 450),
        retryWithoutInspection: false,
      });
    });
    child.stdin!.end(
      JSON.stringify({
        op,
        args: bounceId ? { ...args, _bounceId: bounceId } : args,
        permissionPipe: !!authorize,
      }),
    );
  });
}
