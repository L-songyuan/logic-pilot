import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeMidi } from "midi-file";
import { compose } from "../src/midi.ts";
import { connect } from "./client.mjs";

test("MCP requires a fresh quota choice, separates task scopes and returns musical evidence for a full offline loop", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lp-protocol-"));
  const c = await connect({ env: { HOME: dir, LOGIC_PILOT_DIAGNOSTICS: "1", LOGIC_PILOT_READ_ONLY: "0" } });
  t.after(async () => {
    await c.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const api = (action, params = {}) => c.call("transcription", { action, ...params });
  const events = Array.from({ length: 16 }, (_, i) => ({
    track: "Independent",
    tick: i * 480,
    duration: 240,
    pitch: 56 + i,
    velocity: 90,
  }));
  const begin = { action: "begin", goal: "transcription", title: "Private title", display: "manual", total: 3 };
  const ask = await c.call("progress", begin);
  assert.equal(ask.code, "iteration_choice_required");
  assert(ask.question.includes("额度") && ask.choiceId && !ask.started);
  assert.equal((await c.call("progress", { action: "status" })).attached, false);
  for (const [change, tier] of [
    ["note", "phrase"],
    ["tone", "tone"],
    ["layer", "section"],
    ["master", "mix"],
    ["delivery", "delivery"],
  ]) {
    const r = await api("route", { change });
    assert.equal(r.tier, tier);
    assert.equal(r.automaticPlayback, false);
  }
  const flow = await c.call("production", { action: "workflow", scope: "remake" });
  assert.equal(flow.beforeStart, "logic_transcription offer");
  assert.equal(
    (await c.call("progress", { ...begin, iterationMode: "iterative", choiceId: ask.choiceId })).status,
    "verified",
  );
  const plan = await api("plan", {
    sections: [{ id: "Private verse", fromTick: 0, toTick: 7680 }],
    anchors: events,
    completeReference: true,
  });
  assert.equal(plan.status, "verified", JSON.stringify(plan));
  const path = join(dir, "private-phrase.mid");
  for (const round of [1, 2]) {
    const notes = events.map(({ track, tick, ...v }, i) => ({
      ...v,
      start: tick / 960,
      duration: v.duration / 960,
      pitch: v.pitch + (i === 2 && round === 1 ? 1 : 0),
    }));
    writeFileSync(path, Buffer.from(writeMidi(compose({ tracks: [{ name: "Independent", notes }] }))));
    const measured = await api("measure", { round, midiPath: path });
    assert.equal(measured.status, "verified", JSON.stringify(measured));
    assert.equal(measured.section.notes.summary.missing, round === 1 ? 1 : 0);
    const graded = await api("decide", { round, confirm: true });
    assert.equal(graded.status, "verified", JSON.stringify(graded));
    assert.equal(graded.report.metTarget, round === 2);
    assert.equal(graded.progressUpdated, true);
    assert.equal(graded.stop, round === 2);
    if (round === 1) assert(graded.report.priorities.length);
  }
  assert.equal((await api("detail", { round: 2, section: "Private verse" })).section.notes.summary.matched, 16);
  const report = await api("export", { directory: join(dir, "report"), confirm: true });
  assert.equal(report.status, "verified");
  assert.deepEqual(readFileSync(report.midi), readFileSync(path));
  const end = await c.call("progress", { action: "finish" });
  assert.equal(end.completion, "verified_transcription");
  assert.equal(end.productionAccepted, false);
  assert.equal(end.fidelity.targetMet, true);
  const log = await c.call("diagnostics", { action: "events", tool: "logic_transcription", limit: 30 });
  assert(log.events.some((row) => row.details?.iterationChoice === "keep" && row.details.fidelityMet === true));
  for (const term of ["Independent", "private-phrase.mid", "Private verse", "Private title", dir])
    assert(!JSON.stringify(log).includes(term));
});
