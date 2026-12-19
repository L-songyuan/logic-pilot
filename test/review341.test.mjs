import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkAnchors } from "../src/reference-check.ts";
import { samePayload, windowStatus } from "../src/master.ts";
import { validate } from "../src/catalog.ts";

test("Recovery requires a quiet stable owner and treats unknown dirty as an edit", () => {
  const w = { window: "w", arrange: true, edited: false };
  const s = {
    pid: 25,
    project: "p",
    status: "observed",
    temporaryProject: false,
    windowsAccessible: true,
    arrangeWindow: "w",
    windows: [w],
    transport: { play: false, record: false },
  };
  assert.equal(windowStatus(s, 25), "reattached");
  for (const change of [
    { pid: 26 },
    { hidden: true },
    { inputBusy: true },
    { windows: [w, w] },
    { windows: [{ ...w, sheets: 1 }] },
    { transport: { play: false, record: true } },
    { transport: {} },
  ]) {
    assert.equal(windowStatus({ ...s, ...change }, 25), "await_window");
  }
  for (const edited of [undefined, true])
    assert.equal(windowStatus({ ...s, windows: [{ ...w, edited }] }, 25), "preserve_live_edits");
  for (const autosaveState of ["display", "journal", "none", "plugin", "unknown"]) {
    const file = { digest: "changed", payloadDigest: "stable", autosaveState };
    assert.equal(
      samePayload(file, "earlier", "stable"),
      ["display", "journal", "none"].includes(autosaveState),
    );
    assert.equal(samePayload(file, "earlier", "drift"), false);
    assert.equal(samePayload(file, "earlier"), false);
  }
});
test("Independent reference anchors use each onset once and flag ambiguous repeats", () => {
  const clip = {
    seq: {},
    track: { id: "lead" },
    start: 1920,
    placement: Buffer.alloc(32),
    words: [1, 2].map((channel) => ({ event: { type: "note", pitch: 61, tick: 3, channel } })),
  };
  const pin = { track: "lead", tick: 1920, pitch: 61, tolerance: 3 };
  const a = checkAnchors({ clips: [clip] }, [
    pin,
    { ...pin, channel: 1 },
    { ...pin, channel: 1 },
    { ...pin, pitch: 60 },
    { ...pin, tolerance: 2 },
  ]);
  assert.equal(a.matched, 2);
  assert.equal(a.unmatched, 3);
  assert.equal(checkAnchors({ clips: [{ ...clip, trim: 8 }] }, [pin]).differences[0].reason, "check_playback");
  assert(!validate("logic_production", { action: "audit", source: "/a.logicx", referenceNotes: [pin] }));
  assert(
    validate("logic_production", {
      action: "audit",
      source: "/a.logicx",
      referenceNotes: [{ ...pin, pitch: 130 }],
    }),
  );
});
test("Installed script protocol recovers from one bad line and retains a single anonymous diagnostic run", () => {
  const home = mkdtempSync(join(tmpdir(), "lp-script-"));
  try {
    const lines = [
      "{bad private script input}",
      JSON.stringify({ tool: "production", args: { action: "workflow" } }),
      JSON.stringify({ tool: "logic_diagnostics", args: { action: "events" } }),
    ];
    const [bad, flow, log] = execFileSync(process.execPath, ["dist/main.mjs", "script"], {
      input: lines.join("\n") + "\n",
      encoding: "utf8",
      env: { ...process.env, HOME: home, LOGIC_PILOT_DIAGNOSTICS: "1", LOGIC_PILOT_READ_ONLY: "0" },
    })
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    assert.equal(bad.code, "invalid_arguments");
    assert.equal(flow.stages.length, 12);
    assert.equal(log.events.length, 2);
    assert(log.events.every((e) => e.entry === "script"));
    assert(!JSON.stringify(log).includes("private script input"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
