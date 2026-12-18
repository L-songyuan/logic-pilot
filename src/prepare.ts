import { realpath } from "node:fs/promises";
import { type Args } from "./catalog.ts";
import { type Outcome, problem } from "./bridge.ts";
import { type Details } from "./compact.ts";
import { insist } from "./local.ts";
import { Names, observe, assertAvailable, type Driver } from "./session-view.ts";
import { projectPlan, projectCommit } from "./session-project.ts";

// The live document owns all current edits, including edits made before
// attachment. Save through Logic first and only then take the new disk base.
export async function prepareCurrent(
  source: string,
  project: string,
  driver: Driver,
  details: Details,
  stopped: () => boolean,
  signal?: AbortSignal,
): Promise<Outcome> {
  const names = new Names(),
    target = { project };
  const read = async () => {
    const view = await observe(target, names, driver, signal);
    assertAvailable(view);
    insist((await realpath(view.identity)) === source, "Refresh the current document path.");
    return view;
  };
  const current = await read();
  const edited = current.data.edited;
  insist(typeof edited === "boolean", "Read the document's save indicator first.");
  if (!edited) return { status: "verified", inLogic: true, saveSent: false, alreadySaved: true, project };
  const invoke: Driver = async (op, args, s) => {
    if (op === "project" && stopped())
      return { ...problem("job_paused", "Save deferred while the task is paused."), saveSent: false };
    return driver(op, args, s);
  };
  let step;
  try {
    step = await projectPlan(
      { view: current, names, target },
      { tool: "project", args: { action: "save" } },
      invoke,
      details,
      signal,
      true,
    );
  } catch (e) {
    return {
      ...problem("prepare_save", String(e)),
      project,
      saveSent: false,
      inLogic: true,
      edited: true,
      next: "Continue live editing. Check logic_surface status and compare before saving.",
    };
  }
  return projectCommit(step, invoke, read, current, signal);
}

export function automaticReload(
  attached: string,
  scope: { kind: string; source: string; target: string; project: string } | undefined,
  decision: unknown,
  panelOnly: boolean,
) {
  return (
    !!scope &&
    !!attached &&
    scope.kind === "reload" &&
    scope.project === attached &&
    scope.source === scope.target &&
    !panelOnly &&
    decision !== "pending" &&
    decision !== "approved"
  );
}
