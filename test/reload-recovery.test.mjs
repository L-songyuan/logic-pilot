import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { mayReclaim, reclaim } from "../src/master.ts";

// Feed only synthetic observations. Neither the native state reader nor the
// Logic bridge runs in this suite.
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "reload-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const master = join(root, "Master.logicx"),
    other = join(root, "Other.logicx");
  mkdirSync(master);
  mkdirSync(other);
  const w = {
    window: "w",
    arrange: true,
    document: pathToFileURL(master).href,
    edited: false,
    sheets: 0,
    minimized: false,
  };
  const state = {
    status: "observed",
    pid: 42,
    windowsAccessible: true,
    hidden: false,
    temporaryProject: false,
    arrangeWindow: "w",
    project: "token",
    windows: [w],
    transport: { play: false, record: false },
  };
  const run = async (queue, hash = "core", signal) => {
    const calls = [];
    const result = await reclaim(master, "core", 42, signal, {
      state: async () => {
        calls.push("state");
        return queue.shift() ?? { status: "refused", code: "end" };
      },
      core: async () => {
        calls.push("core");
        return hash;
      },
    });
    return { result, calls };
  };
  return { state, w, run, other };
}

test("only an uncertain, dispatched same-score reopen permits automatic observation", () => {
  const r = {
    status: "uncertain",
    code: "gui_unavailable",
    swapped: true,
    openSent: true,
    projectDataSHA256: "core",
  };
  for (const code of ["gui_unavailable", "windows_inaccessible", "master_windows", "master_reopen"])
    assert(mayReclaim({ ...r, code }, "core"));
  for (const change of [
    { swapped: false },
    { openSent: false },
    { status: "refused" },
    { projectDataSHA256: "changed" },
    ...[
      "master_document",
      "instance_changed",
      "master_prompt",
      "user_input",
      "master_busy",
      "master_changed",
    ].map((code) => ({ code })),
  ])
    assert(!mayReclaim({ ...r, ...change }, "core"));
});

test("recovery waits through transient AX failures and rechecks the owner after hashing", async (t) => {
  const { state, run } = fixture(t);
  const { result, calls } = await run([
    state,
    { status: "refused", code: "gui_unavailable" },
    { status: "refused", code: "windows_inaccessible" },
    { ...state, windows: [], windowsAccessible: false },
    state,
    state,
    state,
  ]);
  assert.deepEqual(result, { project: "token", edited: false, inLogic: true, recoveryPhase: "reattached" });
  assert.deepEqual(calls, ["state", "state", "state", "state", "state", "state", "core", "state"]);
});

test("PID changes, other documents, active gestures and recording stop the recovery attempt", async (t) => {
  const { state, w, run, other } = fixture(t);
  for (const change of [
    { pid: 18 },
    { windows: [{ ...w, document: pathToFileURL(other).href }] },
    { windows: [w, w] },
    { inputBusy: "pointer_down" },
    { blockingWindow: "sheet" },
    { transport: { play: false, record: true } },
    { status: "refused", code: "instance_changed" },
  ]) {
    const { result, calls } = await run([{ ...state, ...change }, state, state, state]);
    assert.equal(result.recoveryPhase, "await_window");
    assert.deepEqual(calls, ["state"]);
  }
  const aborted = await run([state], "core", AbortSignal.abort());
  assert.deepEqual(aborted.calls, []);
  const changed = await run([state, state, state], "different");
  assert.equal(changed.result.recoveryPhase, "await_window");
  const switched = await run([state, state, { ...state, pid: 43 }]);
  assert.equal(switched.result.recoveryPhase, "await_window");
});

test("edits or an unknown save indicator are preserved even after a clean initial pair", async (t) => {
  const { state, w, run } = fixture(t);
  for (const edited of [true, undefined]) {
    const dirty = { ...state, windows: [{ ...w, edited }] };
    const { result } = await run([state, state, dirty, dirty, dirty]);
    assert.equal(result.recoveryPhase, "preserve_live_edits");
    assert.equal(result.edited, true);
  }
});
