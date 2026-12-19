// Synthetic records only. No Logic session, native bridge or real sound bank.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha, stable } from "../src/local.ts";
import { describeTrack, pack, presetBlock, projectModel } from "../src/score-format.ts";
import { pluginEdit, pluginFields, returns } from "../src/score-plugins.ts";
import { cloneChannel } from "../src/score-channels.ts";
import { samplerDependencies, four } from "../src/score-bank.ts";
import { stereoFolder, projectCore } from "../src/direct-template.ts";
import { profiles } from "../src/template.ts";
import { fixture, track } from "./score-fixtures.mjs";

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), "bank341-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function home(t) {
  const original = process.env.HOME;
  const root = directory(t);
  process.env.HOME = root;
  t.after(() => {
    process.env.HOME = original;
  });
  return root;
}
function record(tag, length, serial = 0, index = 0, key = 36, role = 14) {
  const header = Buffer.alloc(36),
    p = Buffer.alloc(length);
  header.write(tag);
  header.writeUInt16LE(tag === "UCuA" ? 5 : 7, 4);
  header.writeUInt16LE(role, 6);
  header.writeUInt16LE(key, 10);
  header.writeUInt16LE(serial, 14);
  header.writeUInt16LE(index, 18);
  header.writeUInt32LE(length, 28);
  return { header, tag, p, key, role };
}
function model() {
  const m = projectModel(fixture()),
    { strip } = m.tracks[0];
  strip.p = Buffer.concat([strip.p.subarray(0, 132), strip.p.subarray(148)]);
  strip.header.writeUInt16LE(7, 4);
  strip.header.writeUInt16LE(0, 14);
  strip.p[26] = 12;
  strip.p[60] = 32;
  strip.p.write("Inst 1", 61);
  strip.p[140] = 1;
  const r = record("UCuA", 224, 0, 2);
  r.p[4] = 1;
  r.p[119] = 2;
  r.p.write("Old", 120);
  r.p.fill(4, 204);
  m.rs.splice(m.rs.indexOf(strip) + 1, 0, r);
  return projectModel(pack(m.format));
}
function index(root, plugin, data, properties = {}) {
  const file = plugin === "AUSampler" ? "unit.aupreset" : plugin === "Vital" ? "unit.vital" : "fx.pst";
  const bankPath = join(root, "index.json");
  const row = { name: plugin, file, sha: sha(data), peak: 0.2, readback: true, zones: 1, ...properties };
  const raw = JSON.stringify({ program: row });
  writeFileSync(join(root, file), data);
  writeFileSync(bankPath, raw);
  return {
    op: "replacePlugin",
    track,
    slot: 1,
    expectedPluginDigest: sha(model().tracks[0].plugins[0].p),
    plugin,
    bankPath,
    bankDigest: sha(raw),
    preset: "program",
    presetDigest: sha(data),
  };
}
const noStock = async () => assert.fail("Unexpected factory request");
const registry = async (tool, args) => {
  assert.equal(tool, "dictionary");
  assert.equal(args.action, "units");
  return {
    status: "observed",
    units: [
      { name: "Apple: AUSampler", id: ["aumu", "samp", "appl"] },
      { name: "Vital", id: ["aumu", "Vita", "Tyte"] },
    ],
  };
};
const apply = (m, op, load = noStock, run = registry) => pluginEdit(m, op, undefined, load, run);
const roundtrip = (m) => projectModel(pack(m.format));
function wave(value = 1) {
  const b = Buffer.alloc(46);
  b.write("RIFF");
  b.writeUInt32LE(38, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b[20] = 1;
  b[22] = 1;
  b.writeUInt32LE(44100, 24);
  b.writeUInt32LE(88200, 28);
  b[32] = 2;
  b[34] = 16;
  b.write("data", 36);
  b.writeUInt32LE(2, 40);
  b.writeInt16LE(value, 44);
  return b;
}
function sampler(path) {
  return `<plist version="1.0"><dict>
  <key>version</key><integer>0</integer>
  <key>type</key><integer>${four("aumu")}</integer>
  <key>manufacturer</key><integer>${four("appl")}</integer>
  <key>subtype</key><integer>${four("samp")}</integer>
  <key>data</key><data>AA==</data>
  <key>file-references</key><dict><key>Sample:42</key><string>${path}</string></dict>
  <key>Instrument</key><dict><key>Layers</key><array><dict><key>Zones</key><array><dict>
    <key>enabled</key><true/><key>waveform</key><integer>42</integer>
    <key>min key</key><integer>50</integer><key>max key</key><integer>70</integer>
    <key>root key</key><integer>60</integer>
  </dict></array></dict></array></dict>
  </dict></plist>`;
}

test("Apple AU zones survive packing; fingerprint follows sample content and flags missing media", async (t) => {
  const root = directory(t),
    path = join(root, "tone.wav"),
    m = model();
  writeFileSync(path, wave());
  const op = index(root, "AUSampler", sampler(path));
  await apply(m, op);
  const after = roundtrip(m);
  const state = await pluginFields(after, { track, slot: 1 });
  assert.equal(state.total, 1);
  assert.deepEqual(state.parameters[0], {
    layer: 0,
    waveform: 42,
    root: 60,
    minKey: 50,
    maxKey: 70,
    minVelocity: 0,
    maxVelocity: 127,
    writable: false,
  });
  assert.equal(presetBlock(after.tracks[0].plugins[0]).data.toString().replace(/\0+$/, ""), sampler(path));
  const seen = [];
  const check = await samplerDependencies(after, undefined, (...info) => seen.push(info));
  assert.deepEqual(seen, [[path, sha(wave()), wave().length]]);
  assert.deepEqual(
    [check.instruments, check.zones, check.files, check.invalid, check.missing],
    [1, 1, 1, 0, 0],
  );
  assert.equal(check.checkedNotes, 1);
  assert.equal(check.uncoveredNotes, 0);
  const note = after.clips[0].words[0].event;
  note.pitch = 71;
  assert.equal((await samplerDependencies(after)).uncoveredNotes, 1);
  note.pitch = 60;
  writeFileSync(path, wave(2));
  assert.notEqual((await samplerDependencies(after)).digest, check.digest);
  writeFileSync(path, "bad wave");
  assert.equal((await samplerDependencies(after)).invalid, 1);
  rmSync(path);
  const missing = await samplerDependencies(after);
  assert.equal(missing.missing, 1);
  assert(!JSON.stringify(missing).includes(path));
  await assert.rejects(apply(model(), op), /Missing or invalid sampler/);
  after.tracks[0].plugins[0].p[140] ^= 1;
  assert.equal((await samplerDependencies(after)).invalid, 1);
});

test("overlapping layers share one file and velocity gaps are counted once", async (t) => {
  const root = directory(t),
    path = join(root, "shared.wav"),
    m = model();
  writeFileSync(path, wave());
  const data = sampler(path).replace(
    "<key>enabled</key>",
    "<key>min vel</key><integer>64</integer><key>enabled</key>",
  );
  const xml = data.replace(
    /(<key>Layers<\/key><array>)(.*?)(<\/array><\/dict>\s*<\/dict><\/plist>)/s,
    "$1$2$2$3",
  );
  await apply(m, index(root, "AUSampler", xml, { zones: 2 }));
  const sc = await samplerDependencies(m);
  assert.deepEqual([sc.zones, sc.files, sc.checkedNotes, sc.uncoveredNotes], [2, 1, 1, 1]);
  m.clips[0].words[0].event.velocity = 64;
  assert.equal((await samplerDependencies(m)).uncoveredNotes, 0);
  await assert.rejects(samplerDependencies(m, AbortSignal.abort()), { name: "AbortError" });
});

test("malformed or unresolved sampler zones never get installed", async (t) => {
  const root = directory(t),
    path = join(root, "tone.wav");
  writeFileSync(path, wave());
  const raw = sampler(path);
  for (const data of [
    raw.replace("Sample:42", "Sample:43"),
    raw.replace("<true/>", "<false/>"),
    raw.replace(">50<", ">72<"),
    raw.replace(String(four("appl")), "1"),
    raw.replace(path, "relative.wav"),
  ]) {
    const m = model(),
      before = pack(m.format);
    await assert.rejects(apply(m, index(root, "AUSampler", data)));
    assert.deepEqual(pack(m.format), before);
  }
  await assert.rejects(apply(model(), index(root, "AUSampler", raw, { zones: 2 })), /zone count/);
  await assert.rejects(apply(model(), index(root, "AUSampler", raw, { readback: false })), /readback/);
});

test("Vital custom preset retains original JSON bytes, fields and instrument identity; restore uses previous bytes", async (t) => {
  const root = directory(t),
    m = model(),
    before = pack(m.format);
  const v = JSON.stringify({
    synth_version: "1.6.4",
    settings: { volume: 0.3, wavetables: Array(3).fill({ groups: [{}] }) },
  });
  const op = index(root, "Vital", v);
  await apply(m, op);
  const read = roundtrip(m),
    state = await pluginFields(read, { track, slot: 1 });
  assert.equal(state.parameters[0].raw, 0.3);
  const xml = presetBlock(read.tracks[0].plugins[0]).data.toString();
  assert.equal(Buffer.from(xml.match(/<data>([^<]+)<\/data>/)[1], "base64").toString(), v + "\0");
  await pluginEdit(
    read,
    { op: "restorePlugin", track, slot: 1, expectedPluginDigest: state.expectedPluginDigest },
    before,
  );
  assert.deepEqual(pack(read.format), before);
  await assert.rejects(
    apply(model(), op, noStock, async () => ({ status: "observed", units: [] })),
    /not registered/,
  );
  await assert.rejects(apply(model(), { ...op, bankDigest: "stale" }), /Bank digest/);
  await assert.rejects(apply(model(), { ...op, presetDigest: "stale" }), /digest/);
  await assert.rejects(apply(model(), { ...op, bankPath: undefined, bankDigest: undefined }), /bankPath/);
  writeFileSync(join(root, "unit.vital"), v + " ");
  await assert.rejects(apply(model(), op), /Preset digest/);
  await assert.rejects(apply(model(), index(root, "Vital", v.replace("1.6.4", "2.0.0"))), /Vital 1.6.4/);
  await assert.rejects(apply(model(), index(root, "Vital", v, { file: "../unit.vital" })), /file type/);
});

function pst(component = 236, n = 40) {
  const b = Buffer.alloc(n);
  b.writeUInt32LE(n);
  b.writeUInt32LE(3, 8);
  b.write("GAMETSPP", 12);
  b.writeUInt32LE(component, 20);
  return b;
}
function effect() {
  const p = Buffer.alloc(172 + 12 + 40 + 20);
  p[4] = 1;
  p[118] = 2;
  p[119] = 2;
  p[114] = 1;
  p[112] = 1;
  p.write("Channel EQ", 120);
  p.write("GAME", 132);
  p.writeUInt32LE(236, 140);
  p.writeUInt32LE(40, 152);
  p.fill(5, 172, 184);
  pst().copy(p, 184);
  return p;
}

test("stereo Logic presets preserve the mapping prefix, require matching component and reject mono carriers", async (t) => {
  const root = directory(t),
    m = model();
  const op = { ...index(root, "Channel EQ", pst(236, 48)), op: "insert", slot: 2 };
  await apply(m, op, async () => effect());
  const read = roundtrip(m),
    fx = read.tracks[0].plugins.find((r) => r.p[6] === 1);
  assert.deepEqual(presetBlock(fx).data, pst(236, 48));
  assert.deepEqual(fx.p.subarray(172, 184), Buffer.alloc(12, 5));
  assert.equal(fx.p[112], 0);
  assert.equal(describeTrack(read.tracks[0]).plugins[1].inputChannels, 2);
  for (const at of [118, 119, 140, 144, 114, 132]) {
    const bad = effect();
    bad[at] ^= 1;
    await assert.rejects(
      apply(model(), op, async () => bad),
      /stereo Logic/,
    );
  }
  const mono = model();
  mono.tracks[0].plugins[0].p[119] = 1;
  await assert.rejects(apply(mono, op), /stereo input/);
});

test("channel-strip donor requires installed path, matching file digest, exact offset and a stereo v4 unit", async (t) => {
  const root = home(t),
    folder = join(root, "Music/Logic Pro Library.bundle/Patches");
  mkdirSync(folder, { recursive: true });
  const p = effect().subarray(0, -4),
    r = record("UCuA", p.length);
  r.header.writeUInt16LE(4, 4);
  const data = Buffer.concat([Buffer.alloc(12), r.header, p]);
  const path = join(folder, "stock.cst");
  writeFileSync(path, data);
  const donor = { path, offset: 12, sha: sha(data) };
  const op = (d) => ({ ...index(root, "Channel EQ", pst(), { donor: d }), op: "insert", slot: 2 });
  await apply(model(), op(donor));
  await assert.rejects(apply(model(), op({ ...donor, offset: 11 })), /incompatible/);
  await assert.rejects(apply(model(), op({ ...donor, sha: "stale" })), /incompatible/);
  const other = join(root, "other.cst"),
    alias = join(folder, "other.cst");
  writeFileSync(other, data);
  symlinkSync(other, alias);
  await assert.rejects(apply(model(), op({ ...donor, path: alias })), /installed Logic patch/);
});

test("12-slot clones preserve instrument state and reject slot-table discrepancies", () => {
  const m = model(),
    t = m.tracks[0],
    op = { op: "cloneTrack", name: "Clone" };
  t.strip.p[140] = 0;
  assert.throws(() => cloneChannel(m, t, op), /Inconsistent 12-slot/);
  t.strip.p[140] = 1;
  const engine = record("nCuA", 136),
    unused = record("OCuA", 201, 1);
  engine.p[26] = 1;
  engine.p[34] = 2;
  unused.p[4] = 67;
  unused.p[6] = 1;
  unused.p.writeInt16LE(-1, 94);
  const seq = record("qeSM", 297, 0, 0, 8, 23),
    row = record("karT", 58, 0, 0, 8, 23);
  seq.p[28] = 60;
  row.p[8] = t.slot;
  m.rs.push(engine, unused, seq, row);
  const added = cloneChannel(m, t, op);
  const read = roundtrip(m),
    clone = read.tracks[1];
  assert.equal(clone.id, added.id);
  assert.equal(clone.strip.p[26], 12);
  assert.equal(clone.plugins.length, 1);
  assert.notDeepEqual(clone.plugins[0].p.subarray(-20), t.plugins[0].p.subarray(-20));
  assert.equal(read.automation(clone).p.length, 16);
});

function withBus(number, uid) {
  const m = model(),
    aux = record("OCuA", 201, 1),
    feed = record("OCuA", 201, 2),
    env = record("ivnE", 463, 0, 0, 92, 20);
  aux.p[4] = 66;
  aux.p[94] = number;
  aux.p.subarray(-48, -32).fill(37);
  aux.p.subarray(-16).fill(uid);
  feed.p[4] = 69;
  feed.p[6] = number - 1;
  feed.p[78] = 4;
  feed.p[123] = 2;
  feed.p.subarray(-48, -32).fill(uid);
  env.p.subarray(-16).fill(37);
  m.rs.push(aux, feed, env);
  return m;
}
test("first send uses a sealed template and writes the local bus, level and identity only", async (t) => {
  const root = home(t),
    folder = join(root, "Music/Logic Pilot/Templates", stereoFolder);
  const base = join(folder, "Base.logicx");
  mkdirSync(join(base, "Alternatives/000"), { recursive: true });
  const template = withBus(1, 32),
    donor = record("UCuA", 76);
  donor.p[16] = 1;
  donor.p[20] = 2;
  donor.p.subarray(60).fill(32);
  template.tracks[0].strip.p[132] = 1;
  template.rs.push(donor);
  const bytes = pack(template.format);
  writeFileSync(join(base, projectCore), bytes);
  const proof = { digest: sha("proof"), projectDataSHA256: sha(bytes), files: 1, bytes: bytes.length };
  const manifest = {
    format: "logic-pilot-template/1",
    kind: "template",
    name: stereoFolder,
    file: "Base.logicx",
    profile: profiles([]),
    package: proof,
  };
  writeFileSync(join(folder, "Template.json"), JSON.stringify({ manifest, checksum: sha(stable(manifest)) }));
  const run = async (name, args) => {
    assert.equal(name, "template");
    assert.equal(args.action, "inspect");
    assert.equal(args.requireSaved, true);
    return { status: "observed", ...proof };
  };
  const m = withBus(3, 72),
    op = { op: "send", track, destination: returns(m)[0].id, send: 2, volumeDb: -12, preFader: true };
  const mono = withBus(3, 72);
  mono.rs.find((r) => r.tag === "OCuA" && r.p[4] === 69).p[123] = 1;
  await assert.rejects(apply(mono, op, noStock, run), /verified stereo return/);
  await apply(m, op, noStock, run);
  const t2 = roundtrip(m).tracks[0];
  assert.deepEqual(describeTrack(t2).sends, [{ send: 2, bus: 3, volumeDb: -12, preFader: true }]);
  const r = t2.plugins.find((x) => x.p[4] === 0);
  assert.deepEqual(r.p.subarray(60), Buffer.alloc(16, 72));
  assert.notDeepEqual(r.p.subarray(44, 60), donor.p.subarray(44, 60));
  writeFileSync(join(base, projectCore), Buffer.from("changed"));
  await assert.rejects(apply(withBus(3, 72), op, noStock, run), /stereo template/);
  await apply(m, { ...op, volumeDb: -10 });
  await apply(m, { ...op, op: "removeSend" });
  assert.equal(describeTrack(roundtrip(m).tracks[0]).sends.length, 0);
});
