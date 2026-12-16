import { test, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wave, sine, stage } from "./studio-fixtures.mjs";
import { connect } from "./client.mjs";
import { Engine } from "../src/engine.ts";
const root = mkdtempSync(join(tmpdir(), "Logic Pilot Mix "));
after(() => rmSync(root, { force: true, recursive: true }));
const mac = { skip: process.platform !== "darwin" };
const sample = (b, i, c = 0) => b.readIntLE(44 + i * 6 + c * 3, 3) / 8388608;
function near(x, y, tol = 0.01) {
  assert.ok(Math.abs(x - y) < tol, x + " vs " + y);
}
async function print(c, settings, folder) {
  const p = await c.call("mix", { ...settings, action: "preview" });
  assert.equal(p.status, "observed", JSON.stringify(p).slice(0, 200));
  const r = await c.call("mix", {
    ...p.recipe,
    action: "render",
    plan: p.plan,
    directory: join(root, folder),
    confirm: true,
  });
  assert.equal(r.status, "verified", JSON.stringify(r).slice(0, 300));
  assert.equal(r.inLogic, false);
  assert.deepEqual(r.output, p.output);
  assert.ok(r.audition.page && existsSync(r.audition.page) && existsSync(r.mixFile));
  assert.equal(r.readback.frames, p.frames);
  assert.equal(r.readback.samplesAtOrAboveFullScale, 0);
  return r;
}
test(
  "no-effect mix is transparent at 44.1/48/96 kHz and printed files cannot be overwritten",
  mac,
  async () => {
    const c = await connect();
    try {
      for (const rate of [44100, 48000, 96000]) {
        const path = wave(root, "clean" + rate, 1, sine(997, 0.17), { rate });
        const source = await stage(c, root, [{ path, name: "电钢琴" }], "stage " + rate);
        const clean = await print(c, { source, master: { dither: false }, includeStems: true }, "mix " + rate);
        assert.deepEqual(clean.original, clean.output);
        const input = readFileSync(path),
          out = readFileSync(clean.path);
        assert.equal(out.readInt16LE(34), 24);
        assert.equal(out.readInt32LE(24), rate);
        assert.equal(out.length, 44 + rate * 6);
        for (let j = 0; j < rate; j += 7)
          for (let ch = 0; ch <= 1; ch++)
            assert.equal(sample(out, j, ch), input.readInt16LE(44 + j * 4 + ch * 2) / 32768);
        const refused = await c.call("mix", {
          ...clean.recipe,
          action: "render",
          directory: clean.directory,
          confirm: true,
          plan: clean.plan,
        });
        assert.equal(refused.status, "refused");
        assert.deepEqual(readFileSync(clean.path), out);
        const stems = await c.call("sync", { action: "inspect", directory: clean.stems.directory });
        assert.equal(stems.plan, clean.stems.plan);
        assert.equal(stems.manifest.tracks[0].name, "电钢琴");
      }
    } finally {
      await c.close();
    }
  },
);
test("bell gain, shelf, mono fold, linked compression and rise limit are measurable", mac, async () => {
  const c = await connect();
  try {
    const path = wave(root, "tone", 2, sine(1000, 0.2));
    const source = await stage(c, root, [{ path, role: "lead" }], "eq");
    const assess = async (settings) => {
      const r = await c.call("mix", { action: "preview", source, tracks: [{ track: 1, ...settings }] });
      assert.equal(r.status, "observed", JSON.stringify(r).slice(0, 200));
      return r;
    };
    for (const db of [-6, 6]) {
      const eq = await assess({ eq: [{ hz: 1000, q: 1, gainDb: db }] });
      near(eq.difference.loudnessLU, db, 0.04);
    }
    for (const [kind, hz] of [
      ["highShelf", 90],
      ["lowShelf", 12000],
    ]) {
      const eq = await assess({ eq: [{ hz, kind, gainDb: 3 }] });
      near(eq.difference.loudnessLU, 3, 0.05);
    }
    const highpass = await assess({ highPassHz: 2000 });
    assert.ok(highpass.difference.loudnessLU < -11);
    const comp = await assess({ compressor: { thresholdDb: -25, ratio: 4, attackMs: 5, releaseMs: 80 } });
    assert.ok(comp.tracks[0].compressor.maxReductionDb > 7 && comp.difference.loudnessLU < -7);
    const opp = wave(root, "opposite", 2, (t, ch) => 0.1 * Math.sin(2 * Math.PI * 120 * t) * (ch ? -1 : 1));
    const mono = await c.call("mix", {
      action: "preview",
      source: await stage(c, root, [{ path: opp }], "mono"),
      tracks: [{ track: 1, widthPct: 0 }],
    });
    assert.ok(mono.output.silent);
    assert.ok(!mono.audition.matched);
    const transients = wave(root, "transients", 2, (t, c, i) =>
      i % 30000 === 0 ? 0.96 : Math.sin(2 * Math.PI * 732 * t) * 0.034,
    );
    const limited = await print(
      c,
      {
        source: await stage(c, root, [{ path: transients }], "transients"),
        master: { targetLUFS: -9, ceilingDbTP: -2, maxBoostDb: 14, maxReductionDb: 3 },
      },
      "limited",
    );
    assert.equal(limited.master.withinHalfLU, false);
    assert.ok(limited.checks.includes("loudness_target_not_reached"));
    assert.ok(limited.master.limiterReductionDb > 1 && limited.master.limiterReductionDb <= 3.001);
    assert.ok(limited.readback.estimatedTruePeakDbTP <= -2);
  } finally {
    await c.close();
  }
});
test("shared wet effects preserve beat timing, tail and reconstructible pre-master prints", mac, async () => {
  const c = await connect();
  try {
    const path = wave(root, "impulse", 1, (_t, _c, i) => (i === 4800 ? 0.35 : 0));
    const source = await stage(c, root, [{ path, name: "拍点" }], "room");
    const result = await print(
      c,
      {
        source,
        includeStems: true,
        bpm: 120,
        tracks: [{ track: 1, reverbSendDb: -6, delaySendDb: -6 }],
        space: { preDelayMs: 10, delayBeats: 0.5, feedback: 0.38, decaySeconds: 1.4 },
        tailSeconds: 1,
        master: { dither: false },
      },
      "echo",
    );
    assert.equal(result.frames, 96000);
    assert.equal(result.stems.tracks, 3);
    assert.equal(result.returns[1].settings.delayMs, 250);
    const [dry, reverb, echo] = result.prints.map((f) => readFileSync(f.path));
    const master = readFileSync(result.path);
    assert.equal(sample(echo, 16799), 0);
    assert.ok(sample(echo, 16800) > 0.06);
    assert.equal(sample(reverb, 4800), 0);
    let tail = 0;
    for (let i = 0; i < 96000; i++) {
      near(sample(dry, i) + sample(reverb, i) + sample(echo, i), sample(master, i), 0.0000004);
      if (i >= 48000) tail += Math.abs(sample(reverb, i));
    }
    assert.ok(tail > 0.01);
    const fresh = await c.call("mix", { action: "preview", source: result.stems.directory });
    near(fresh.output.integratedLUFS, result.readback.integratedLUFS, 0.02);
  } finally {
    await c.close();
  }
});
test(
  "same-source cuts are continuous, automation follows the timeline and matched intervals identify overlaps",
  mac,
  async () => {
    const c = await connect();
    try {
      const path = wave(root, "motif", 2, sine(230, 0.16));
      const source = await stage(
        c,
        root,
        [
          { path, name: "琴" },
          { path, name: "弦" },
        ],
        "parts",
      );
      const edit = {
        source,
        directory: join(root, "arranged"),
        edits: [
          { op: "split", clip: "c1", newId: "coda", atBeat: 2 },
          { op: "move", clip: "c2", atBeat: 2 },
        ],
        curves: [
          {
            track: 1,
            parameter: "volume",
            points: [
              { beat: 0, value: -12 },
              { beat: 4, value: 0 },
            ],
          },
          {
            track: 1,
            parameter: "pan",
            points: [
              { beat: 0, value: -1 },
              { beat: 4, value: 1 },
            ],
          },
        ],
      };
      const p = await c.call("arrange", { action: "preview", ...edit });
      const r = await c.call("arrange", { ...edit, action: "commit", confirm: true, plan: p.plan });
      assert.equal(r.status, "verified", r.message);
      const mix = await print(c, { source: r.directory, includeStems: true }, "arranged mix");
      const a = readFileSync(mix.prints[0].path);
      for (const frame of [51, 47982, 48018, 95949]) {
        const u = frame / 96000,
          level = 10 ** ((-12 + 12 * u) / 20);
        const original = readFileSync(path).readInt16LE(44 + frame * 4) / 32768;
        near(sample(a, frame), original * level * Math.min(1, 2 - 2 * u), 0.000001);
        near(sample(a, frame, 1), original * level * Math.min(1, 2 * u), 0.000001);
      }
      assert.ok(mix.overlaps.some((o) => o.band === "lowMid" && o.at >= 1 && o.at < 2));
      for (const o of mix.overlaps) assert.ok(o.at >= 1 && o.at < 2);
      const call = await c.client.callTool({
        name: "logic_mix",
        arguments: {
          action: "preview",
          source: r.directory,
          tracks: [{ track: 2, mute: true }],
          listenAt: 0.5,
          listenSeconds: 1,
          includeAudio: true,
        },
      });
      assert.equal(call.content.length, 3);
      assert.equal(call.structuredContent._clips, undefined);
      assert.equal(call.structuredContent.audition.clips[0].start, 0.5);
      assert.deepEqual(call.structuredContent.overlaps, []);
    } finally {
      await c.close();
    }
  },
);
test(
  "wrong plans, invalid routing, source drift and protected outputs never replace an existing file",
  mac,
  async () => {
    const c = await connect();
    try {
      const path = wave(root, "anchor", 1, sine(300, 0.08));
      const source = await stage(c, root, [{ path, name: "干声" }], "protected");
      const directory = join(root, "new print");
      const p = await c.call("mix", { action: "preview", source });
      assert.ok(p.plan);
      const base = { source, action: "render", directory, confirm: true, plan: p.plan };
      assert.equal((await new Engine(true).call("logic_mix", base)).code, "read_only");
      for (const edit of [
        { master: { targetLUFS: -16 } },
        { directory: join(source, "output") },
        { plan: "old" },
        { directory: join(root, "demo.logicx") },
      ])
        assert.equal((await c.call("mix", { ...base, ...edit })).status, "refused");
      for (const settings of [
        { tracks: [{ track: 1 }, { track: 1 }] },
        { tracks: [{ track: 1, mute: true }] },
        { tracks: [{ track: 2 }] },
        { space: { damping: 0.3 } },
        { tracks: [{ track: 1, delaySendDb: -6 }], space: { delayBeats: 1 } },
        { tracks: [{ track: 1, eq: [{ kind: "bell", hz: 890 }] }] },
        { start: 3 },
      ]) {
        assert.equal((await c.call("mix", { action: "preview", source, ...settings })).status, "refused");
      }
      const input = join(source, "Audio", "01 干声.wav");
      writeFileSync(input, Buffer.alloc(100));
      assert.equal((await c.call("mix", base)).status, "refused");
      assert.equal(existsSync(directory), false);
    } finally {
      await c.close();
    }
  },
);
