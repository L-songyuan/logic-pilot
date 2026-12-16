import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { native } from "../src/engine.ts";
import { connect } from "./client.mjs";

const tmp = await mkdtemp(join(tmpdir(), "logic-pilot-analysis-"));
after(() => rm(tmp, { recursive: true, force: true }));
const mac = { skip: process.platform !== "darwin" };
async function fixture(name, rate = 48000, seconds = 1, channels = 2, gain = 0.1, phase = 1) {
  const frames = Math.round(rate * seconds),
    n = frames * channels * 2;
  const data = Buffer.alloc(n + 44);
  data.write("RIFF");
  data.writeUInt32LE(n + 36, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(channels, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * channels * 2, 28);
  data.writeUInt16LE(channels * 2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(n, 40);
  for (let i = 0; i < frames; i++) {
    const x = Math.sin((2 * Math.PI * i * 997) / rate) * gain;
    for (let c = 0; c < channels; c++)
      data.writeInt16LE(
        Math.max(-32768, Math.min(32767, Math.round(32768 * x * (c === 1 ? phase : 1)))),
        44 + 2 * (i * channels + c),
      );
  }
  const path = join(tmp, name + ".wav");
  await writeFile(path, data);
  return path;
}
test("997 Hz stereo sine is approximately -20 LUFS across common sample rates", mac, async () => {
  for (const rate of [44100, 48000, 96000]) {
    const path = await fixture("tone" + rate, rate);
    const r = await native("audio", { action: "analyze", path, bins: 24 });
    assert.equal(r.status, "observed");
    assert.equal(r.sampleRate, rate);
    assert.equal(r.channels, 2);
    assert.equal(r.stereoCorrelation, 1);
    assert.equal(r.samplePeakDbFS, -20);
    assert.ok(Math.abs(r.integratedLUFS + 20) < 0.03);
    assert.ok(Math.abs(r.rmsDbFS + 23.01) < 0.02);
    assert.ok(r.estimatedTruePeakDbTP >= r.samplePeakDbFS);
    assert.equal(r.samplesAtOrAboveFullScale, 0);
    assert.equal(r.peakEnvelope.length, 24);
    assert.equal(r.completeWindow, true);
  }
});
test("silence and partial windows omit fabricated loudness", mac, async () => {
  const path = await fixture("silent", 48000, 1, 1, 0);
  let r = await native("audio", { path, action: "analyze" });
  assert.equal(r.silent, true);
  assert.equal(r.integratedLUFS, undefined);
  assert.equal(r.samplePeakDbFS, undefined);
  r = await native("audio", { action: "analyze", path: await fixture("short", 44100, 0.3), truePeak: false });
  assert.equal(r.integratedLUFS, undefined);
  assert.equal(r.estimatedTruePeakDbTP, undefined);
});
test("antiphase, clipping and mono power are distinguished", mac, async () => {
  const anti = await native("audio", { action: "analyze", path: await fixture("anti", 48000, 1, 2, 0.2, -1) });
  assert.ok(anti.stereoCorrelation < -0.99999);
  const clip = await native("audio", { action: "analyze", path: await fixture("clip", 48000, 0.7, 1, 1.5) });
  assert.ok(clip.samplesAtOrAboveFullScale > 0);
  const mono = await native("audio", { action: "analyze", path: await fixture("mono", 48000, 1, 1) });
  assert.ok(Math.abs(mono.integratedLUFS + 23.01) < 0.03);
  assert.equal(mono.stereoCorrelation, undefined);
});
test("bad paths, nonmedia and past-end starts fail cleanly", mac, async () => {
  const path = await fixture("seek");
  assert.equal((await native("audio", { action: "preview", start: 1, path })).code, "outside_file");
  assert.equal((await native("audio", { action: "info", path: "/etc/passwd" })).code, "invalid_file");
  assert.equal((await native("audio", { action: "analyze", path: "relative.wav" })).code, "invalid_path");
  const bad = join(tmp, "bad.wav");
  await writeFile(bad, "text");
  assert.equal((await native("audio", { action: "analyze", path: bad })).status, "refused");
});
test("MCP audio is valid interleaved WAV at the chosen time window", mac, async () => {
  const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1" } });
  try {
    const path = await fixture("中文 audio", 48000, 1.5);
    const result = await c.client.callTool({
      name: "logic_audio",
      arguments: { action: "preview", path, start: 0.25, seconds: 0.5 },
    });
    assert.equal(result.isError, false);
    assert.equal(result.content[1].type, "audio");
    assert.equal(result.content[1].mimeType, "audio/wav");
    assert.equal(result.structuredContent._audio, undefined);
    const b = Buffer.from(result.content[1].data, "base64");
    assert.equal(b.toString("ascii", 0, 4), "RIFF");
    assert.equal(b.toString("ascii", 8, 12), "WAVE");
    assert.equal(b.readUInt32LE(24), 48000);
    assert.equal(b.readUInt16LE(22), 2);
    assert.equal(b.readUInt16LE(34), 16);
    assert.equal(b.readUInt32LE(40), 96000);
    assert.equal(b.length, 96044);
    const again = join(tmp, "preview.wav");
    await writeFile(again, b);
    const x = await c.call("audio", { action: "analyze", path: again });
    assert.equal(x.duration, 0.5);
    assert.equal(x.samplePeakDbFS, -20);
  } finally {
    await c.close();
  }
});
test("Logic package inspection uses only saved metadata and embedded audio", mac, async () => {
  const p = join(tmp, "项目.logicx");
  await mkdir(join(p, "Alternatives/000"), { recursive: true });
  await mkdir(join(p, "Resources"));
  await mkdir(join(p, "Media"));
  const plist = (s) =>
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' + s + "</dict></plist>";
  await writeFile(
    join(p, "Resources/ProjectInformation.plist"),
    plist("<key>LastSavedFrom</key><string>Logic Test</string>"),
  );
  await writeFile(
    join(p, "Alternatives/000/MetaData.plist"),
    plist("<key>BeatsPerMinute</key><integer>99</integer><key>SampleRate</key><integer>48000</integer>"),
  );
  await writeFile(join(p, "Media", "take.wav"), "x");
  const r = await native("package", { path: p });
  assert.equal(r.status, "observed");
  assert.equal(r.mediaCount, 1);
  assert.equal(r.variants[0].BeatsPerMinute, 99);
  assert.equal(r.lastSavedFrom, "Logic Test");
});
