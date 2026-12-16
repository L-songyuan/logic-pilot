import { validate, safe, type Args } from "./catalog.ts";
import { compactWrite, Details, fields, list, noteTable } from "./compact.ts";
import { problem, type Outcome } from "./bridge.ts";
import { insist, stable } from "./local.ts";
import { Names, type View, type Target, type Driver } from "./session-view.ts";

export type Step = { tool: string; args: Args };
export type Prepared = Step & { preview: Outcome; action: string };
export type Context = { target: Target; names: Names; view: View };

function checked(tool: string, a: Args) {
  const error = validate("logic_" + tool, a);
  insist(!error, tool + ": " + error);
}
const switches = ["protect", "power", "freeze", "arm", "monitor"];
const toolbar = ["metronome", "countIn", "cycle", "tempo"];
// These controls already have a guarded writer and readback in Swift.
// For a mixed batch use the bound complete snapshot as their preflight.
function scoped(ctx: Context, step: Step): Prepared | undefined {
  const { tool, args } = step,
    action = String(args.action);
  if (!ctx.target.project) return;
  let before: unknown,
    after: unknown,
    control: Args = {};
  if (tool === "tracks" && switches.includes(action)) {
    const t = ctx.view.rows[ctx.names.id("t", args.track)];
    insist(
      t && t.name === args.expectedName && typeof t[action] === "boolean" && args.expectedEnabled === t[action],
      "Show the switch on the exact track and supply its name and current expectedEnabled.",
    );
    before = t[action];
    after = args.enabled;
    control = fields(args, "track expectedName");
  } else if (tool === "transport" && toolbar.includes(action)) {
    before = (ctx.view.data.transport as Args)[action];
    after = action === "tempo" ? args.bpm : args.enabled;
    insist(typeof before === (action === "tempo" ? "number" : "boolean"), "Transport control not exposed.");
  } else if (tool === "mixer" && ["bypass", "level"].includes(action)) {
    const strip = ctx.view.rows[ctx.names.id("s", args.strip)];
    const slots = list(strip?.activeSlots).filter(
      (x) => x.slot === args.slot && x.occupied && !x.identityMissing,
    );
    insist(
      slots.length === 1 && strip.name && slots[0].label,
      "Open session with mixer=true and identify the visible occupied slot.",
    );
    const slot = slots[0];
    before = action === "bypass" ? slot.bypass : Number(slot.level);
    after = action === "bypass" ? args.enabled : args.value;
    insist(
      action === "bypass" ? typeof before === "boolean" : slot.kind === "send" && Number.isFinite(before),
      "Missing slot readback.",
    );
    control = { strip: strip.name, slot: args.slot, label: slot.label };
  } else return;
  insist(
    typeof after === typeof before && after !== before,
    "Specify a different target matching the current control.",
  );
  const write = { ...args, confirm: true };
  checked(tool, write);
  return {
    tool,
    args: write,
    action,
    preview: { status: "observed", operation: action, before, after, target: control },
  };
}
function bind(ctx: Context, { tool, args }: Step): Step {
  insist(
    !Object.hasOwn(args, "plan") && !Object.hasOwn(args, "confirm") && !Object.hasOwn(args, "reply"),
    "Nested steps cannot confirm, pass a plan, or change reply mode.",
  );
  const { target, names, view } = ctx;
  args = names.expand(args, view);
  if (target.source) {
    insist(["score", "production"].includes(tool), "Only score and production on a saved session.");
    insist(
      !("source" in args) && !("project" in args) && !("expectedDigest" in args),
      "Source and package digest are supplied by the session.",
    );
    return { tool, args: { ...args, source: target.source } };
  }
  insist(!("project" in args), "The session supplies the live project token.");
  return { tool, args: { ...args, project: target.project } };
}
export async function readSteps(
  ctx: Context,
  requests: Step[],
  invoke: Driver,
  details: Details,
  signal?: AbortSignal,
): Promise<Outcome> {
  const allowed = new Set([
    "score",
    "production",
    "snapshot",
    "tracks",
    "regions",
    "mixer",
    "plugins",
    "events",
    "transport",
    "notes",
    "edit",
    "synth",
  ]);
  const bound = requests.map((step) => {
    const { tool, args } = bind(ctx, step);
    insist(
      allowed.has(tool) &&
        safe("logic_" + tool, args) &&
        !args.includeAudio &&
        !["preview", "previewInsert", "previewDelete", "previewSync", "previewDelivery", "verify"].includes(
          String(args.action),
        ),
      "Only explicit read operations without media are supported.",
    );
    checked(tool, args);
    return { tool, args };
  });
  const results: Args[] = [];
  for (const { tool, args } of bound) {
    const r = await invoke(tool, args, signal);
    if (!["observed", "verified"].includes(r.status)) return { ...r, step: results.length + 1 };
    if (ctx.target.source && r.digest && r.digest !== ctx.view.data.digest)
      return problem("read_changed", "Source changed. Read the delta before continuing.");
    if (tool === "score" && args.action === "events") {
      const table = noteTable(r, details);
      if ("noteRows" in table) {
        results.push(table);
        continue;
      }
    }
    // The full result is accessible on demand, including fields not selected here.
    const ref = details.hold(r);
    const item: Args = {
      tool,
      ref,
      ...fields(
        r,
        "status digest project total totalNotes rowCount offset limit count matched unpaired region track pending readyForReview wholeMixVerified excerptVerified warnings",
      ),
    };
    if (!ref) item.detailUnavailable = true;
    for (const k of [
      "events",
      "notes",
      "parameters",
      "tracks",
      "regions",
      "strips",
      "lanes",
      "matches",
      "changes",
      "plugins",
      "channels",
    ]) {
      if (!Array.isArray(r[k])) continue;
      const rows = list(r[k]);
      item[k + "Count"] = rows.length;
      if (rows.length <= 8) item[k] = rows;
    }
    if (tool === "transport")
      Object.assign(item, fields(r, "transport clock position tempo meter cycle play record"));
    if (Buffer.byteLength(JSON.stringify(r)) < 1400) Object.assign(item, r);
    results.push(item);
  }
  return { status: "observed", results };
}

const live: Record<string, Record<string, string>> = {
  batch: { preview: "apply" },
  plugins: { preview: "apply" },
  synth: { preview: "apply" },
  notes: { previewSync: "applySync", previewPatch: "applyPatch" },
  events: { previewInsert: "insert", previewDelete: "delete", previewSequence: "applySequence" },
  edit: { preview: "apply" },
};
function request(ctx: Context, steps: Step[]) {
  const prepared: Step[] = [];
  const mix: Args[] = [],
    controls = new Set<string>();
  const flush = () => {
    if (mix.length)
      prepared.push({
        tool: "batch",
        args: { action: "preview", project: ctx.target.project, changes: mix.splice(0) },
      });
  };
  const push = (row: Args) => {
    if (row.field === "mute")
      insist(
        !ctx.view.rows[ctx.names.id("t", row.track)]?.muteMasked,
        "Solo is masking this mute indicator. Review it after solo is cleared.",
      );
    const key = stable([row.track, row.field]);
    insist(!controls.has(key), "Repeated control in one live plan.");
    controls.add(key);
    mix.push(row);
    if (mix.length === 32) flush();
  };
  for (const step of steps) {
    const { tool, args } = bind(ctx, step);
    if (ctx.target.source) {
      insist(
        steps.length === 1 && (!args.action || args.action === "preview"),
        "Use one score or production step with multiple edits in a single new version.",
      );
      prepared.push({ tool, args: { ...args, action: "preview", expectedDigest: ctx.view.data.digest } });
      continue;
    }
    if (tool === "tracks") {
      if (switches.includes(String(args.action))) {
        flush();
        prepared.push({ tool, args });
        continue;
      }
      checked(tool, args);
      const toggle = ["solo", "mute"].includes(String(args.action));
      insist(toggle || ["pan", "volume"].includes(String(args.action)), "Use batchable track controls only.");
      push({
        track: args.track,
        field: args.action,
        target: toggle ? args.enabled : args.value,
        ...fields(args, "expectedName"),
      });
    } else if (tool === "batch") {
      insist(!args.action || args.action === "preview", "Use preview, never apply, inside a plan.");
      checked("batch", { ...args, action: "preview" });
      for (const c of list(args.changes)) push(c);
    } else if (tool === "mixer" || tool === "transport") {
      flush();
      prepared.push({ tool, args });
    } else {
      flush();
      const action = String(args.action ?? "preview");
      insist(
        Object.hasOwn(live, tool) && Object.hasOwn(live[tool], action),
        "Unsupported batch action. Supply a supported preview.",
      );
      prepared.push({ tool, args: { ...args, action } });
    }
  }
  flush();
  insist(prepared.length > 0 && prepared.length <= 32, "Use 1–32 operations.");
  for (const [i, { tool, args }] of prepared.entries()) {
    if (scoped(ctx, { tool, args })) {
      const ref = stable([tool, args.action, args.track, args.strip, args.slot]);
      insist(!controls.has(ref), "Control occurs twice in one plan.");
      controls.add(ref);
      continue;
    }
    checked(tool, args);
    insist(safe("logic_" + tool, args), "Only a read-only preflight may prepare an operation.");
    if (["edit", "events", "notes"].includes(tool))
      insist(
        i === prepared.length - 1,
        "A layout or MIDI change invalidates live row references. Put it last.",
      );
  }
  return prepared;
}
export async function preflight(ctx: Context, steps: Step[], invoke: Driver, signal?: AbortSignal) {
  const pending: Prepared[] = [];
  for (const { tool, args } of request(ctx, steps)) {
    const direct = scoped(ctx, { tool, args });
    if (direct) {
      pending.push(direct);
      continue;
    }
    const out = await invoke(tool, args, signal);
    if (!["observed", "preview"].includes(out.status) || typeof out.plan !== "string")
      return {
        issue: {
          ...out,
          status: "refused",
          atStep: pending.length + 1,
          code: out.code ?? "no_plan",
          dispatched: [],
        } as Outcome,
      };
    const action =
      tool === "score" ? "commit" : tool === "production" ? "build" : live[tool][String(args.action)];
    const write = { ...args, action, plan: out.plan, confirm: true };
    checked(tool, write);
    pending.push({ tool, args: write, preview: out, action });
  }
  return { pending };
}
export function summary(step: Step, out: Outcome, details: Details): Args {
  const item: Args = { tool: step.tool, ...compactWrite(out, details) };
  if (step.tool !== "score" && step.tool !== "production") {
    Object.assign(
      item,
      fields(
        out,
        "receipt receiptExpiresSeconds operation track name region before after target matched scope warnings",
      ),
    );
    if (step.tool === "project")
      Object.assign(
        item,
        fields(
          out,
          "project path digest checkpoint sourceDigest expectedDigest checkpointRequired loaded edited arrangementMatched projectDataSHA256",
        ),
      );
    if (out.restoreChanges) item.restoreChanges = out.restoreChanges;
    if (out.restorePatches) item.restorePatches = out.restorePatches;
    if (out.restoreSequence) item.restoreSequence = out.restoreSequence;
    if (step.tool === "events")
      Object.assign(
        item,
        fields(
          out,
          "originalTick playheadRestored inserts deletes before after afterCount requiresPreviousVersionToClear",
        ),
      );
    if (out.moves) item.moves = out.moves;
    if (out.completed !== undefined) item.completed = out.completed;
    if (out.status === "observed" && !item.changes)
      item.intent = fields(step.args, "action operation region track regionName expectedName note changes");
    if (out.interaction) item.interaction = fields(out.interaction as Args, "activations unhiddenEvents mode");
  }
  return item;
}
export function rollbackMix(steps: Prepared[], completed: number): Step[] {
  return steps
    .slice(0, completed)
    .reverse()
    .flatMap(({ tool, preview, args, action }): Step[] => {
      if (tool === "tracks" && switches.includes(action)) {
        if (["arm", "monitor"].includes(action) && preview.before) return [];
        return [
          {
            tool,
            args: {
              action,
              ...fields(args, "track expectedName"),
              enabled: preview.before,
              expectedEnabled: preview.after,
            },
          },
        ];
      }
      if (tool === "transport" && toolbar.includes(action))
        return [{ tool, args: { action, [action === "tempo" ? "bpm" : "enabled"]: preview.before } }];
      if (tool === "mixer" && ["bypass", "level"].includes(action))
        return [
          {
            tool,
            args: {
              action,
              ...fields(args, "strip slot"),
              [action === "bypass" ? "enabled" : "value"]: preview.before,
            },
          },
        ];
      if (tool !== "batch") return [];
      const changes = list(preview.changes).map((c) => ({
        track: c.track,
        expectedName: c.name,
        field: c.field,
        expected: c.target,
        target: c.before,
      }));
      return [{ tool: "batch", args: { changes } }];
    });
}
