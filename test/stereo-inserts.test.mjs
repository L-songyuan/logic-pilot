// Fabricated UCuA records for isolated parser tests only. No Apple presets or projects.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fixture } from "./score-fixtures.mjs";
import { audioChannels, projectModel, describeTrack } from "../src/score-format.ts";
import { pluginEdit, stereoConflicts, stockLoader } from "../src/score-plugins.ts";
import { compatibleStock, insertInput, repairChromaVerb } from "../src/score-io.ts";
import { expectation, compareSaved } from "../src/score-check.ts";
import { sha, stable } from "../src/local.ts";

function unit(input, version = 4, slot = 1, name = "ChromaVerb") {
  const header = Buffer.alloc(36),
    p = Buffer.alloc(version === 4 ? 536 : 540);
  header.writeUInt16LE(version, 4);
  header.writeUInt16LE(slot + 2, 18);
  p[4] = 1;
  p[6] = slot;
  p[81] = 1 + input;
  p.writeUInt16LE(0x08e8 + input, 116);
  p[118] = input;
  p[119] = 2;
  p[156] = input;
  p.write(name, 120);
  p.write("GAME", 132);
  p.writeUInt32LE(287, 140);
  p.writeUInt32LE(348, 152);
  p.writeUInt32LE(348, 172);
  p.write("GAMETSPP", 184);
  p.writeUInt32LE(287, 192);
  p.writeFloatLE(15, 204);
  p.fill(12, p.length - 16);
  return { tag: "UCuA", p, header, key: 36, role: 14 };
}
test("stereo factory search skips an earlier mono-to-stereo ChromaVerb and refuses malformed variants", () => {
  const mono = unit(1),
    stereo = unit(2);
  const matches = (n) => [mono, stereo].filter((r) => compatibleStock(r, "ChromaVerb", n));
  assert.deepEqual(matches(1), [mono]);
  assert.deepEqual(matches(2), [stereo]);
  assert.deepEqual(matches(undefined), []);
  assert.deepEqual(matches(6), []);
  for (const at of [81, 116, 117, 118, 119, 140, 156]) {
    const bad = unit(2);
    bad.p[at] ^= 1;
    assert(!compatibleStock(bad, "ChromaVerb", 2));
  }
  assert(!compatibleStock(unit(2, 5), "ChromaVerb", 2));
  for (const name of ["Channel EQ", "Compressor"]) {
    assert(compatibleStock(unit(2, 4, 0, name), name, 2));
    assert(!compatibleStock(unit(1, 4, 0, name), name, 2));
  }
});
test("the signal entering the slot takes precedence over the old effect or its output", () => {
  const m = projectModel(fixture()),
    t = m.tracks[0],
    mono = unit(1, 5),
    instrument = unit(0, 5, 0, "Vital");
  const chain = [instrument, mono];
  t.plugins = chain;
  assert.equal(insertInput(m, t, chain, 0), 0);
  assert.equal(insertInput(m, t, chain, 1), 2);
  assert.equal(insertInput(m, t, chain, 2), 2);
  assert.equal(insertInput(m, { ...t, kind: "output" }, [], 0), 2);
  const audio = { ...t, kind: "audio" };
  assert.equal(insertInput(m, audio, [mono], 0), 1);
  assert.equal(insertInput(m, audio, [unit(2, 5)], 0), 2);
  assert.equal(insertInput(m, audio, [], 0), undefined);
  t.strip.header.writeUInt16LE(7, 4);
  t.strip.p[4] = 64;
  t.strip.p[123] = 2;
  assert.equal(insertInput(m, audio, [], 0), undefined);
  t.strip.p[78] |= 4;
  assert.equal(insertInput(m, audio, [], 0), 2);
  t.strip.p[78] &= ~4;
  t.strip.p[123] = 1;
  assert.equal(insertInput(m, audio, [], 0), 1);
});
test("an auxiliary source requires the exact bus identity, never a matching number alone", () => {
  const m = projectModel(fixture()),
    t = { ...m.tracks[0], kind: "aux" };
  t.strip.p.writeUInt16LE(3, 94);
  t.strip.p.subarray(-16).fill(43);
  const feed = { ...t.strip, p: Buffer.from(t.strip.p), header: Buffer.from(t.strip.header) };
  feed.header.writeUInt16LE(7, 4);
  feed.p[4] = 69;
  feed.p.writeUInt16LE(2, 6);
  feed.p[78] = 215;
  feed.p[123] = 2;
  m.rs.push(feed);
  assert.equal(insertInput(m, t, [], 0), undefined);
  feed.p.subarray(-48, -32).fill(43);
  assert.equal(insertInput(m, t, [unit(1, 5)], 0), 2);
  m.rs.push(feed);
  assert.equal(insertInput(m, t, [], 0), undefined);
});
test("targeted repair changes just four format bytes, preserving bypass, preset and persistent identity", () => {
  const old = unit(1, 5),
    donor = unit(2, 5);
  old.p[112] = 1;
  donor.p.writeFloatLE(70, 204);
  const before = Buffer.from(old.p);
  repairChromaVerb(old, donor.p);
  assert.deepEqual(
    [...before.keys()].filter((i) => before[i] !== old.p[i]),
    [81, 116, 118, 156],
  );
  assert.deepEqual(audioChannels(old), { inputChannels: 2, outputChannels: 2 });
  assert.throws(() => repairChromaVerb(old, donor.p));
  const bad = unit(1, 5);
  bad.p[184] ^= 1;
  const raw = Buffer.from(bad.p);
  assert.throws(() => repairChromaVerb(bad, donor.p));
  assert.deepEqual(bad.p, raw);
});
test("inspect flags a stereo fold once, leaving mono tracks, stale requests and unrelated slots untouched", async () => {
  const m = projectModel(fixture()),
    t = m.tracks[0],
    mono = unit(1, 5),
    instrument = unit(0, 5, 0, "Vital");
  t.plugins = [instrument, mono];
  const [hit] = stereoConflicts(m);
  assert.equal(hit.track, t.id);
  assert.equal(hit.slot, 2);
  const spec = { op: "repairStereo", track: t.id, slot: 2, expectedPluginDigest: sha(mono.p) };
  const original = Buffer.from(mono.p);
  await assert.rejects(pluginEdit(m, { ...spec, expectedPluginDigest: "stale" }), /digest/);
  await assert.rejects(pluginEdit(m, { ...spec, plugin: "Compressor" }), /confirmed stereo/);
  instrument.p[119] = 1;
  assert.equal(stereoConflicts(m).length, 0);
  await assert.rejects(pluginEdit(m, spec), /confirmed stereo/);
  assert.deepEqual(mono.p, original);
});
test("verifyVersion catches a layout-only change, and still understands pre-3.1.2 receipts", async () => {
  const d = mkdtempSync(join(tmpdir(), "stereo-receipt-"));
  try {
    const m = projectModel(fixture()),
      t = m.tracks[0],
      fx = unit(2, 5);
    t.plugins = [unit(0, 5, 0, "Vital"), fx];
    const receipt = expectation(m, []);
    const write = () =>
      writeFileSync(
        join(d, "Version.json"),
        JSON.stringify({ format: "logic-pilot-score/1", name: "mix", digest: "abc", verification: receipt }),
      );
    const read = () => compareSaved(join(d, "mix.logicx"), "abc", m);
    write();
    assert((await read()).matched);
    t.plugins[1] = unit(1, 5);
    assert.equal(describeTrack(t).plugins[1].inputChannels, 1);
    assert.equal((await read()).matched, false);
    const key = "chain/" + t.id;
    receipt.points[key] = receipt.points[key].map(({ inputChannels, outputChannels, ...x }) => x);
    const { controls, points, automated } = receipt;
    receipt.checksum = sha(stable({ controls, points, automated }));
    write();
    assert.equal((await read()).matched, true);
    t.plugins[1].p[112] = 1;
    assert.equal((await read()).matched, false);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
test("a mixed-width batch reuses only pristine factory bytes, keyed by input layout", async () => {
  const calls = [];
  const fetch = async (name, n) => {
    calls.push([name, n]);
    return unit(n, 5).p;
  };
  const load = stockLoader(fetch);
  const first = await load("ChromaVerb", 1);
  first[118] = 7;
  first[209] = 90;
  const stereo = await load("ChromaVerb", 2);
  assert.equal(stereo[118], 2);
  const again = await load("ChromaVerb", 1);
  assert.equal(again[118], 1);
  assert.equal(again[209], 0);
  assert.deepEqual(calls, [
    ["ChromaVerb", 1],
    ["ChromaVerb", 2],
  ]);
  await stockLoader(fetch)("ChromaVerb", 1);
  assert.equal(calls.length, 3);
});
