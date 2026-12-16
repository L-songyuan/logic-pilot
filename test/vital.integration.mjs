// Requires a separately licensed local Vital AU. All renders run in isolated
// instances. This test never touches a DAW document or a hardware output.
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { connect } from "./client.mjs";
const dir = mkdtempSync(join(tmpdir(), "Pilot Vital test-"));
const c = await connect();
const vital = (a) => c.call("vital", a);
const sha = (data) => createHash("sha256").update(data).digest("hex");
try {
  const report = await c.call("synth", { action: "list" });
  const v = report.instruments.find((t) => t.instrument === "vital");
  assert.ok(v?.detected, "Install the separate Vital Audio AU before running this test.");
  const index = await c.call("synth", {
    action: "parameters",
    instrument: "vital",
    query: "Envelope 1 Attack",
  });
  assert.ok(index.parameters.some((p) => p.name === "Envelope 1 Attack" && p.writable && p.readable));
  const slots = await c.call("synth", { action: "bindings", instrument: "vital" });
  assert.equal(slots.slots.length, 8);
  assert.ok(slots.slots.every((s) => s.uniqueCatalogMatch));
  const names = new Set();
  for (const style of ["pad", "bass", "pluck", "keys", "lead"]) {
    const r = await vital({
      action: "refine",
      style,
      targetPeakDbFS: -9,
      ...(style === "pad" ? { targetCentroidHz: 420 } : {}),
    });
    assert.equal(r.status, "verified", JSON.stringify(r));
    assert.ok(r.attempts.length > 0 && r.attempts.length <= 7);
    const targets = r.attempts.filter((t) => t.cutoffHz === r.recipe.controls.cutoffHz);
    assert.ok(targets.length);
    assert.ok(Math.abs(r.render.peakDbFS + 9) <= Math.abs(targets[0].peakDbFS + 9) + 0.1);
    if (style === "pad") {
      const first = r.attempts[0].powerCentroidHz;
      assert.ok(Math.abs(r.render.powerCentroidHz - 420) < Math.abs(first - 420) + 2);
    }
    const directory = join(dir, style);
    const save = { action: "export", ...r.recipe, snapshot: r.snapshot, confirm: true, directory };
    const saved = await vital(save);
    assert.equal(saved.status, "verified", JSON.stringify(saved));
    assert.equal(saved.snapshot, r.snapshot);
    assert.equal(saved.render.fullScaleFrames, 0);
    assert.equal(saved.render.frames, saved.reloadedRender.frames);
    assert.ok(Math.abs(saved.render.peakDbFS - saved.reloadedRender.peakDbFS) < 1);
    for (const key of ["preview", "preset", "snapshot", "midi"]) {
      const f = saved.files[key];
      assert.equal(dirname(f), directory);
      assert.equal(sha(readFileSync(f)), saved.files[key + "SHA256"]);
    }
    const s = JSON.parse(readFileSync(saved.files.preset, "utf8"));
    const snapshot = JSON.parse(readFileSync(saved.files.snapshot, "utf8"));
    assert.equal(s.synth_version, r.version);
    assert.equal(s.preset_name, r.recipe.name);
    assert.equal(snapshot.presetSHA256, saved.files.presetSHA256);
    assert.equal(snapshot.snapshot, r.snapshot);
    assert.deepEqual(snapshot.recipe, r.recipe);
    assert.equal(s.settings.wavetables.length, 3);
    assert.equal(s.settings.modulations[0].destination, "filter_1_cutoff");
    assert.equal(s.settings.modulations[2].source, "macro_control_1");
    names.add(saved.files.presetSHA256);
    const wav = readFileSync(saved.files.preview);
    assert.equal(wav.subarray(0, 4).toString(), "RIFF");
    assert.equal(wav.length, saved.render.frames * 4 + 44);
    const score = await c.call("midi", { action: "read", path: saved.files.midi, limit: 200 });
    assert.equal(score.ppq, 500);
    assert.equal(score.totalNotes, r.recipe.notes.length);
    assert.equal(score.tracks[0].unpaired, 0);
    assert.deepEqual(
      score.notes.map((n) => [n.startTick, n.pitch, n.durationTicks, n.velocity]),
      r.recipe.notes
        .map((n) => [n.startMs, n.pitch, n.durationMs, n.velocity])
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]),
    );
    const audio = await c.call("audio", { action: "info", path: saved.files.preview });
    assert.equal(audio.channels, 2);
    assert.equal(audio.frames, saved.render.frames);
    assert.equal(audio.sampleRate, 48000);
    if (style === "bass") {
      const fromMidi = await vital({
        action: "render",
        style,
        midiPath: saved.files.midi,
        trackIndex: 1,
        tailMs: saved.recipe.tailMs,
        controls: saved.recipe.controls,
      });
      assert.equal(fromMidi.status, "verified");
      assert.equal(fromMidi.snapshot, saved.snapshot);
      assert.equal(fromMidi.sourceMidi.notes, saved.recipe.notes.length);
      const repeated = await vital(save);
      assert.equal(repeated.code, "exists");
      assert.equal(sha(readFileSync(saved.files.preset)), saved.files.presetSHA256);
      const other = join(dir, "stale");
      const stale = await vital({ ...save, wave: "glass", directory: other });
      assert.equal(stale.code, "vital_stale");
      assert.equal(existsSync(other), false);
    }
    console.log(
      style,
      r.render.peakDbFS,
      r.render.powerCentroidHz,
      r.peakTarget.withinTolerance,
      saved.samePreviewPCM,
    );
  }
  assert.equal(names.size, 5);
  const probe = {
    style: "lead",
    action: "render",
    notes: [{ pitch: 65, velocity: 80, startMs: 0, durationMs: 500 }],
    tailMs: 250,
  };
  for (const [changes, code] of [
    [[{ name: "bad", raw: 0 }], "vital_parameter"],
    [[{ name: "Filter 1 Cutoff", raw: 2 }], "vital_parameter"],
    [[{ name: "Filter 1 Resonance", raw: 0.3, expected: 0.91 }], "vital_changed"],
    [
      [
        { name: "Volume", raw: 0.4 },
        { name: "Volume", raw: 0.5 },
      ],
      "vital_parameter",
    ],
  ])
    assert.equal((await vital({ ...probe, changes })).code, code);
  const result = await c.client.callTool({
    name: "logic_vital",
    arguments: { ...probe, includeAudio: true, changes: [{ name: "Filter 1 Resonance", raw: 0.4 }] },
  });
  assert.equal(result.structuredContent.status, "verified");
  assert.ok(Math.abs(result.structuredContent.moves[0].raw - 0.4) < 1e-6);
  assert.equal(result.content[1].type, "audio");
  assert.equal(result.content[1].mimeType, "audio/wav");
  assert.equal(result.structuredContent._audio, undefined);
  const full = await vital({ ...probe, controls: { cutoffHz: 3500 } });
  const low = await vital({ ...probe, controls: { cutoffHz: 280 } });
  assert.ok(low.render.powerCentroidHz < full.render.powerCentroidHz);
  console.log(
    "Vital",
    v.registrations[0].version,
    "verified. Five different presets, reloads, measured filter response, WAV, bounded tuning and non-overwrite guards passed.",
  );
} finally {
  await c.close();
  rmSync(dir, { recursive: true, force: true });
}
