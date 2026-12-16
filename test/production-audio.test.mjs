import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine.ts";
import { wave, sine, stage } from "./studio-fixtures.mjs";
import { connect } from "./client.mjs";
const mac = { skip: process.platform !== "darwin" };
const root = mkdtempSync(join(tmpdir(), "Logic Pilot Reference "));
after(() => rmSync(root, { recursive: true, force: true }));
test(
  "Polyphonic sketch retains simultaneous chord tones, suppresses harmonic doubles, reports silence and rejects white noise",
  mac,
  async () => {
    const e = new Engine(true);
    let seed = 3;
    const make = async (name, gen) => {
      const path = wave(root, name, 1.5, gen);
      const r = await e.call("logic_reference", { action: "inspect", path, seconds: 1.5 });
      assert.equal(r.status, "observed", r.message);
      assert.equal(r.inputSource, "audio_file");
      return r.analysis.pitchSketch;
    };
    const chord = await make("three", (t) =>
      [261.63, 329.63, 392].reduce((y, f) => y + 0.1 * Math.sin(2 * Math.PI * t * f), 0),
    );
    assert.deepEqual(chord.notes.map((x) => x.pitch).sort(), [60, 64, 67]);
    assert(chord.overlapFraction > 0.9);
    const harmonic = await make(
      "partials",
      (t) =>
        0.2 * Math.sin(t * 440 * Math.PI) +
        0.1 * Math.sin(t * 880 * Math.PI) +
        0.05 * Math.sin(t * 1320 * Math.PI),
    );
    assert.deepEqual(
      harmonic.notes.map((x) => x.pitch),
      [57],
    );
    assert.equal((await make("silence", () => 0)).notes.length, 0);
    const noise = await make("noise", () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed / 4294967296 - 0.5) * 0.3;
    });
    assert.equal(noise.notes.length, 0);
  },
);
test(
  "External detector dips the destination even when the key is muted, original A is unchanged, saturation is deterministic",
  mac,
  async () => {
    const c = await connect();
    try {
      const key = wave(root, "trigger", 2, (t) => (t > 0.36 && t < 1.4 ? sine(80, 0.75)(t) : 0));
      const sustain = wave(root, "sustain", 2, sine(440, 0.08));
      const source = await stage(
        c,
        root,
        [
          { path: key, name: "脉冲" },
          { path: sustain, name: "持续音" },
        ],
        "aligned",
      );
      const dry = await c.call("mix", { action: "preview", source, tracks: [{ track: 1, mute: true }] });
      const request = {
        action: "preview",
        source,
        tracks: [
          { track: 1, mute: true },
          {
            track: 2,
            sidechainTrack: 1,
            compressor: { thresholdDb: -15, ratio: 6, attackMs: 1, releaseMs: 80 },
          },
        ],
      };
      const dipped = await c.call("mix", request);
      assert.equal(dipped.status, "observed", JSON.stringify(dipped).slice(0, 500));
      assert.deepEqual(dipped.original, dry.original);
      assert(dipped.output.rmsDbFS < dry.output.rmsDbFS - 1.5);
      const unkeyed = structuredClone(request);
      delete unkeyed.tracks[1].sidechainTrack;
      assert.deepEqual((await c.call("mix", unkeyed)).output, dry.output);
      const bad = structuredClone(request);
      bad.tracks[1].sidechainTrack = 2;
      assert.equal((await c.call("mix", bad)).status, "refused");
      const color = { action: "preview", source, tracks: [{ track: 2, saturation: 0.9, driveDb: 21 }] };
      const a = await c.call("mix", color),
        b = await c.call("mix", color);
      assert.equal(a.status, "observed");
      assert.deepEqual(a.output, b.output);
      assert.equal(a.plan, b.plan);
      assert.notDeepEqual(a.output, a.original);
    } finally {
      await c.close();
    }
  },
);
