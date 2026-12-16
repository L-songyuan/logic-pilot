import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { connect } from "./client.mjs";
import { wave } from "./studio-fixtures.mjs";
const root = mkdtempSync(join(tmpdir(), "lp-pitch-")),
  client = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1" } });
try {
  const sin = (x) => Math.sin(2 * Math.PI * x);
  for (const [f, rate, style] of [
    [110, 44100, "bass"],
    [440, 48000, "keys"],
  ]) {
    const path = wave(
      root,
      String(f),
      1.4,
      (t, ch) =>
        0.16 *
        (sin(f * t) + 0.36 * sin(f * t * 3) + 0.14 * sin(f * t * 4)) *
        Math.min(1, t / 0.025) *
        Math.exp(-Math.max(0, t - 0.48) / 0.18) *
        (ch ? -1 : 1),
      { rate },
    );
    const wanted = { path, style, isolatedNote: true };
    const fit = await client.call("match", { action: "fit", ...wanted });
    assert.equal(fit.status, "verified", JSON.stringify(fit).slice(0, 340));
    assert.ok(Math.abs(fit.profile.pitchHz - f) < 1 && fit.profile.stablePitch);
    assert.ok(fit.bestDistance <= fit.baselineDistance && fit.render.fullScaleFrames === 0);
    assert.ok(fit.attempts.length >= 4 && fit.inLogic === false);
    assert.equal(fit.inputSource, "audio_file");
    const reloaded = await client.call("vital", { action: "render", ...fit.recipe });
    assert.equal(reloaded.status, "verified", JSON.stringify(reloaded).slice(0, 120));
    assert.equal(reloaded.snapshot, fit.snapshot);
    console.log(
      "Isolated note",
      f,
      "Hz",
      rate,
      "samples/s",
      fit.profile.pitchHz,
      "Hz,",
      fit.attempts.length,
      "renders,",
      fit.baselineDistance,
      "->",
      fit.bestDistance,
      "reloaded",
    );
  }
  assert.equal(readdirSync(root).length, 2);
} finally {
  await client.close();
  rmSync(root, { recursive: true, force: true });
}
