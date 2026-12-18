import { type Args } from "./catalog.ts";
import { type Outcome } from "./bridge.ts";
import { insist } from "./local.ts";
import { fields, type Details } from "./compact.ts";
import { type Driver, type View, assertAvailable } from "./session-view.ts";
import { type Prepared, type Context, type Step } from "./session-steps.ts";

function allow(a: Args, keys: string[]) {
  insist(
    Object.keys(a).every((k) => keys.includes(k)),
    "Unexpected document options.",
  );
}
async function installed(invoke: Driver, signal?: AbortSignal, canUseFocused = false) {
  const m = await invoke("surface", { action: "status" }, signal);
  if (canUseFocused && m.status === "observed" && (!m.active || !m.paired || !m.linkFresh)) return undefined;
  insist(
    m.status === "observed" && m.active && m.paired && m.linkFresh && typeof m.session === "string",
    "Refresh the existing MCU connection with logic_surface. No save was sent.",
  );
  return m.session;
}

export async function projectPlan(
  ctx: Context,
  step: Step,
  invoke: Driver,
  details: Details,
  signal?: AbortSignal,
  allowFocused = false,
): Promise<Prepared> {
  const { target, view } = ctx;
  const project = target.project,
    a = step.args;
  const action = String(a.action);
  insist(
    project && step.tool === "project" && ["save", "loadVersion"].includes(action),
    "Choose either a protected save or an authorized switch on the live document.",
  );
  const current = await invoke("score", { action: "inspect", source: view.identity }, signal);
  insist(current.status === "observed" && current.digest, "Check the current named document.");
  const preview: Outcome = {
    status: "observed",
    operation: action,
    before: view.identity,
    checkpointRequired: true,
  };
  if (action === "save") {
    allow(a, ["action"]);
    insist(view.data.edited === true, "No observed unsaved edits in this project.");
    const session = await installed(
      invoke,
      signal,
      allowFocused && view.data.active === true && Number.isInteger(view.data.pid),
    );
    return {
      tool: "project",
      action,
      preview: { ...preview, target: view.identity, sourceDigest: current.digest },
      args: {
        action,
        project,
        ...(session ? { session } : { _focusedSave: true, expectedPID: view.data.pid }),
      },
    };
  }
  allow(a, ["action", "allowSwitch", "path", "expectedDigest", "ref"]);
  insist(view.data.edited === false && a.allowSwitch === true, "Save explicitly before an authorized switch.");
  let { path, expectedDigest } = a;
  if (a.ref) {
    insist(!path && !expectedDigest, "Use the generated receipt alone to identify the version.");
    const record = details.read({ ref: a.ref });
    const data = record.data as Args;
    insist(
      record.status === "observed" && data?.status === "verified" && data.packageWritten === true,
      "Choose the reference of a verified package write.",
    );
    path = data.output;
    expectedDigest = data.outputDigest;
  }
  insist(
    typeof path === "string" && path !== view.identity && typeof expectedDigest === "string",
    "Specify the exact other package and digest.",
  );
  const other = await invoke("score", { action: "inspect", source: path }, signal);
  insist(other.status === "observed" && other.digest === expectedDigest, "Selected version changed.");
  return {
    tool: "project",
    action,
    preview: { ...preview, target: path, sourceDigest: current.digest, expectedDigest },
    args: { action, project, path, expectedDigest, allowSwitch: true },
  };
}
export async function projectCommit(
  step: Prepared,
  invoke: Driver,
  inspect: () => Promise<View>,
  old: View,
  signal?: AbortSignal,
): Promise<Outcome> {
  const { project } = step.args;
  const checkpoint = await invoke("project", { action: "checkpoint", project, confirm: true }, signal);
  if (checkpoint.status !== "verified" || !checkpoint.checkpoint)
    return {
      ...checkpoint,
      status: "uncertain",
      saveSent: false,
      switchSent: false,
      retryWithoutInspection: false,
    };
  const ticket = checkpoint.checkpoint;
  let sent = false;
  try {
    if (checkpoint.sha256 !== step.preview.sourceDigest)
      return {
        status: "partial",
        code: "document_check",
        checkpoint: ticket,
        reason: "package_digest_changed",
        saveSent: false,
        switchSent: false,
        expectedDigest: step.preview.sourceDigest,
        actualDigest: checkpoint.sha256,
        message:
          "Package changed since preview. Check autosave, media and project data before a fresh preview.",
        retryWithoutInspection: false,
      };
    const now = await inspect();
    assertAvailable(now);
    insist(now.revision === old.revision, "Live state changed since checkpoint.");
    if (step.args._focusedSave)
      insist(
        now.data.active === true && now.data.pid === step.args.expectedPID,
        "Keep the selected document in front for its direct save.",
      );
    else if (step.action === "save")
      insist((await installed(invoke, signal)) === step.args.session, "MCU session changed.");
    signal?.throwIfAborted();
    sent = true;
    const res = await invoke("project", { ...step.args, checkpoint: ticket, confirm: true }, signal);
    if (res.status !== "verified")
      return {
        ...res,
        checkpoint: ticket,
        saveSent:
          res.saveSent ??
          (step.action === "save" && !(Array.isArray(res.dispatched) && !res.dispatched.length)
            ? undefined
            : false),
        switchSent: res.switchSent ?? (step.action === "loadVersion" ? undefined : false),
      };
    if (step.action === "save") {
      const disk = await invoke("score", { action: "inspect", source: old.identity }, signal);
      const after = await inspect();
      const verified =
        after.data.edited === false &&
        typeof res.savedAfter === "string" &&
        disk.status === "observed" &&
        disk.projectDataSHA256 === res.savedAfter;
      return {
        status: verified ? "verified" : "uncertain",
        project,
        checkpoint: ticket,
        path: old.identity,
        saveSent: true,
        saveMethod: step.args._focusedSave ? "foreground_document" : "surface",
        savedByLogic: verified,
        digest: disk.digest,
        projectDataSHA256: disk.projectDataSHA256,
        interaction: res.interaction,
        inLogic: true,
        audioVerified: false,
        retryWithoutInspection: false,
      };
    }
    const check = await invoke(
      "score",
      { action: "verify", source: step.args.path, project: res.project },
      signal,
    );
    const matched =
      check.status === "verified" &&
      check.projectDataSHA256 === res.projectDataSHA256 &&
      check.arrangementMatched === true;
    return {
      status: matched ? "verified" : "uncertain",
      checkpoint: ticket,
      loaded: true,
      project: res.project,
      path: step.args.path,
      inLogic: true,
      audioVerified: false,
      savedByLogic: false,
      interaction: res.interaction,
      arrangementMatched: matched,
      ...fields(check, "edited projectDataSHA256 message"),
      retryWithoutInspection: false,
    };
  } catch (e) {
    return {
      status: sent ? "uncertain" : "partial",
      saveSent: sent && step.action === "save" ? undefined : false,
      switchSent: sent && step.action === "loadVersion" ? undefined : false,
      checkpoint: ticket,
      message: String(e),
      code: "document_check",
      retryWithoutInspection: false,
    };
  }
}
