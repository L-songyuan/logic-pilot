// Only our newly initialized test instrument receives commands. No speakers, Logic or system MIDI.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { connect } from "./client.mjs";

const c = await connect();
const remote = process.argv.includes("--oop");
const rack = (action, params = {}) => c.call("rack", { action, ...params });
const initial = await rack("list");
const known = new Set(initial.instances.map((x) => x.instance));
const h = spawn(".build/instruments/rack-host", [], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, LP_TEST_REMOTE: undefined, ...(remote ? { LP_TEST_REMOTE: "1" } : {}) },
});
const done = once(h, "exit");
const timer = setTimeout(() => h.kill(), 60000);
const lines = createInterface({ input: h.stdout })[Symbol.asyncIterator]();
async function host(q) {
  if (q) h.stdin.write(q);
  const r = await lines.next();
  assert.ok(!r.done, "Host closed");
  return r.value;
}
async function find() {
  let seen = [];
  for (let i = 0; i < 20 && !seen.length; i++) {
    seen = (await rack("list")).instances.filter((x) => !known.has(x.instance) && x.tag === 948);
    if (!seen.length) await new Promise((resolve) => setTimeout(resolve, 45));
  }
  assert.equal(seen.length, 1);
  const item = seen[0];
  assert.ok(remote ? item.pid !== h.pid : item.pid === h.pid);
  known.add(item.instance);
  return item;
}
function target(t) {
  return { instance: t.instance, expectedPID: t.pid, expectedTag: t.tag, revision: t.revision };
}
const design = {
  style: "pluck",
  name: "拨弦合成器",
  notes: [{ pitch: 60, startMs: 0, velocity: 76, durationMs: 600 }],
  tailMs: 400,
  matrix: {
    oscillators: [
      {
        index: 1,
        level: 0.6,
        frames: [
          { position: 0, harmonics: [1, 0, 0.3] },
          { position: 255, harmonics: [0.6, 0.4, 0.3, -0.2] },
        ],
      },
      { index: 2, cents: 5, voices: 2, spread: 0.55 },
      { index: 3, level: 0.12, semitones: -12, detunePct: 1 },
    ],
    lfos: [
      {
        index: 2,
        rateHz: 2,
        phase: 0.25,
        points: [
          { x: 0, value: 0 },
          { x: 0.3, value: 1, power: -1 },
          { x: 1, value: 0 },
        ],
      },
    ],
    envelopes: [{ index: 3, attackMs: 12, releaseMs: 310, sustain: 0.6 }],
    macros: [0.15, 0, 0.1, 0.2],
    routes: [
      { source: "lfo_2", destination: "osc_1_wave_frame", amount: 0.36, bipolar: true },
      { source: "env_3", destination: "osc_2_level", amount: 0.2, power: 1 },
    ],
    filterBlend: 0.22,
    driveDb: 3,
    polyphony: 6,
    glideMs: 12,
    legato: false,
  },
};
function ok(r, st = "verified") {
  assert.equal(r.status, st, JSON.stringify(r).slice(0, 1300));
}
try {
  assert.equal(await host(), "ready");
  const t = await find();
  const read = () => rack("read", { instance: t.instance, query: "osc 1 level" });
  ok(await read(), "observed");
  const p = await c.call("vital", { action: "render", ...design });
  ok(p);
  assert.deepEqual(p.recipe.matrix, design.matrix);
  const request = { ...target(t), snapshot: p.snapshot, recipe: p.recipe };
  const stage = await rack("preview", request);
  ok(stage, "observed");
  assert.equal((await rack("preview", { ...request, expectedTag: 947 })).code, "rack_changed");
  assert.equal((await rack("preview", { ...request, expectedPID: t.pid + 1 })).code, "rack_changed");
  assert.equal(
    (await rack("preview", { ...request, recipe: { ...p.recipe, name: "Other" } })).code,
    "rack_snapshot",
  );
  assert.equal((await rack("apply", { ...request, plan: "not-checked", confirm: true })).code, "rack_plan");
  await host("p");
  assert.equal((await rack("preview", request)).code, "rack_changed");
  await host("r");
  assert.equal((await rack("preview", request)).code, "rack_changed");
  await host("c");
  const a = await rack("apply", { ...request, plan: stage.plan, confirm: true });
  ok(a);
  assert.equal(a.after.name, design.name);
  const observed = await read();
  assert.equal(observed.digest, stage.targetDigest);
  assert.ok(observed.settings.some((x) => x.field === "osc_1_level" && Math.abs(x.raw - 0.6) < 1e-5));
  assert.equal((await rack("apply", { ...request, plan: stage.plan, confirm: true })).code, "rack_changed");
  assert.equal(await host("s"), "saved");
  const state = target(a.after);
  const back = await rack("previewRestore", state);
  ok(back, "observed");
  const restore = await rack("restore", { ...state, plan: back.plan, confirm: true });
  ok(restore);
  assert.equal(restore.after.digest, t.digest);
  await host("l");
  const active = await read();
  assert.equal(active.digest, a.after.digest);
  assert.notEqual(active.revision, a.after.revision);
  assert.equal(active.previous, "");
  const before = (await host("n")).split(" ").map(Number);
  assert.ok(before[1] > 0 && before[1] < 1);
  await host("z");
  const next = await find();
  assert.equal(next.digest, active.digest);
  assert.equal(next.name, design.name);
  assert.equal((await read()).code, "offline");
  const after = (await host("n")).split(" ").map(Number);
  assert.ok(after[1] > 0 && after[1] < 1 && Math.abs(after[2] / before[2] - 1) < 0.04);
  assert.equal(await host("m"), "macro");
  let macro;
  for (let i = 0; i < 15; i++) {
    macro = await rack("read", { instance: next.instance, limit: 1 });
    if (macro.macroOffsets[0] === 14) break;
    await new Promise((resolve) => setTimeout(resolve, 45));
  }
  assert.equal(macro.macroOffsets[0], 14);
  assert.notEqual(macro.revision, next.revision);
  assert.equal(macro.failures, 0);
  console.log(
    "Rack: render, target identity, transport guards, revision, rollback, host recall, macros and audio passed",
    remote ? "OOP" : "in-process",
    before.slice(1),
    after.slice(1),
  );
} finally {
  if (!h.killed && h.exitCode == null) h.stdin.end("q");
  const [code] = await done;
  clearTimeout(timer);
  await c.close();
  assert.equal(code, 0);
}
