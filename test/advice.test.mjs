import { test, after } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { wave, stage } from "./studio-fixtures.mjs";
import { connect } from "./client.mjs";
import { projectLevels, proposeStrips } from "../src/mix-suggestions.ts";
const root = mkdtempSync(join(tmpdir(), "lp-suggest-"));
after(() => rmSync(root, { recursive: true, force: true }));
const tone = (f, t) => Math.sin(2 * Math.PI * f * t);
test("Reference letter groups return A/B/A on repeated spectrum; silence and noise never become an instrument claim", async () => {
  const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1" } });
  try {
    const path = wave(root, "form", 12, (t) => 0.1 * tone(t < 4 || t >= 8 ? 110 : 1760, t), { rate: 32000 });
    const r = await c.call("reference", { action: "inspect", path, chordSeconds: 0.5 });
    assert.ok(r.analysis.form.available);
    const parts = r.analysis.form.parts;
    assert.deepEqual(
      parts.map((p) => p.label),
      ["A", "B", "A"],
      JSON.stringify(parts),
    );
    assert.equal(parts[2].similarTo, 1);
    const quiet = wave(root, "quiet", 1, () => 0);
    assert.equal(
      (await c.call("match", { action: "fit", path: quiet, isolatedNote: true })).code,
      "match_silent",
    );
    let seed = 78;
    const noise = wave(root, "noise", 1, () => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return (seed / 2 ** 32 - 0.5) * 0.18;
    });
    const u = await c.call("match", { action: "recommend", path: noise });
    assert.equal(u.profile.stablePitch, false);
    assert.equal(u.style, undefined);
    assert.equal(
      (await c.call("match", { action: "fit", path: noise, isolatedNote: true })).code,
      "match_note",
    );
    const b = await c.call("match", { action: "recommend", query: "低音贝斯" });
    assert.equal(b.style, "bass");
    assert.equal(b.instruments[0].instrument, "retro");
  } finally {
    await c.close();
  }
});
test("Suggested changes use real renders and yield two reproducible previews without creating another file", async () => {
  const c = await connect();
  try {
    const tracks = [
      { path: wave(root, "low", 2, (t) => 0.32 * tone(90, t)), role: "bass" },
      { path: wave(root, "front", 2, (t) => 0.065 * tone(310, t)), role: "lead" },
      { path: wave(root, "back", 2, (t) => 0.07 * tone(320, t)), role: "pad" },
    ];
    const source = await stage(c, root, tracks, "Timeline");
    const files = readdirSync(root);
    for (const style of ["balanced", "warm", "open"]) {
      const p = await c.call("mix", {
        action: "suggest",
        source,
        style,
        focusTrack: 2,
        master: { targetLUFS: -16 },
      });
      assert.equal(p.status, "observed", p.message);
      assert.equal(p.inLogic, false);
      assert.equal(p.applied, false);
      assert.equal(p.decisions.length, 3);
      assert.ok(p.decisions[0].settings.gainDb < 0 && p.decisions[1].settings.gainDb > 0);
      assert.ok(p.decisions[2].settings.eq.some((t) => t.kind === "bell"));
      assert.ok(p.candidate.output.estimatedTruePeakDbTP <= -1.2);
      if (style === "open") assert.ok(p.decisions[2].settings.reverbSendDb);
      for (const v of [p.baseline, p.candidate]) {
        const r = await c.call("mix", { action: "preview", ...v.recipe });
        assert.equal(r.plan, v.plan);
        assert.deepEqual(r.output, v.output);
      }
    }
    assert.deepEqual(readdirSync(root), files);
    assert.equal((await c.call("mix", { action: "suggest", source, includeAudio: true })).status, "refused");
    assert.equal((await c.call("mix", { action: "suggest", source, focusTrack: 8 })).status, "refused");
  } finally {
    await c.close();
  }
});
test("Projection from suggestions to a linked session is relative, preview-only and blocks stale or mispaired lanes", async () => {
  const source = "/session",
    plan = "sealed",
    stems = [{ name: "低音贝斯", role: "bass" }],
    strips = [{ track: 1, gainDb: -1.25, widthPct: 80, panOffset: 0.2 }],
    clips = [{ id: "c1", track: 1 }];
  const state = {
    status: "observed",
    head: "a",
    activeProject: "p",
    newSession: false,
    needsReview: false,
    manualChanges: [],
    blocked: [],
    source: { path: source, plan },
    links: [{ id: "low", name: "低音贝斯", sourceClip: "c1" }],
    current: [{ id: "low", volumeDb: -7 }],
  };
  const run = async (q) => {
    if (q.action === "check") return state;
    assert.equal(q.action, "preview");
    assert.deepEqual(q.changes, [{ id: "low", field: "volumeDb", value: -8.25 }]);
    return { status: "observed", head: "a", allowed: true, plan: "preview" };
  };
  const project = () => projectLevels(run, "/workspace", "p", source, plan, stems, strips, clips);
  assert.equal((await project()).applied, false);
  clips[0].track = 2;
  await assert.rejects(project);
  clips[0].track = 1;
  state.manualChanges.push("edit");
  await assert.rejects(project);
  assert.throws(() => proposeStrips([], [], "open", [], 0.5));
});
