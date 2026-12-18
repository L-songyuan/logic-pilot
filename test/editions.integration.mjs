// Explicit, disk-only exercise for the standard electronic production template.
// Never open the package, switch the DAW, play or operate a live track.
import { connect } from "./client.mjs";
import { wave, sine } from "./studio-fixtures.mjs";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

const root = mkdtempSync(join(tmpdir(), "Pilot 3.1 integration ")),
  c = await connect();
const run = async (tool, args) => {
  const r = await c.call(tool, args);
  assert(["observed", "verified"].includes(r.status), JSON.stringify(r).slice(0, 512));
  return r;
};
try {
  const template = await run("template", { action: "standard" });
  const s = await run("score", { action: "inspect", source: template.source });
  const devices = [...s.tracks, ...s.returns, s.output].flatMap((t) => t.plugins.map((p) => p.name));
  assert(!devices.some((name) => /^Pilot (Bridge|Rack|MIDI)$/.test(name)));
  assert(devices.includes("Retro Synth") && devices.includes("Vital"));
  const audio = s.tracks.find((t) => t.kind === "audio"),
    first = s.tracks.find((t) => t.plugins.some((p) => p.name === "Alchemy"));
  const r = s.regions.find((r) => r.kind === "audio"),
    m = s.regions.find((r) => r.track === first.id && r.kind === "midi");
  const edits = [
    { op: "cloneTrack", track: audio.id, name: "近场音频测试", blank: true, as: "$audio" },
    {
      op: "addAudio",
      region: r.id,
      track: "$audio",
      tick: 3840,
      name: "测试脉冲",
      as: "$placed",
      audioPath: wave(root, "tone", 1.25, sine(220, 0.03), { channels: 1, rate: s.metadata.SampleRate }),
    },
    { op: "mix", track: "$audio", pan: -7, volumeDb: -3 },
    { op: "cloneTrack", track: first.id, name: "和弦设置副本", copyRegions: true, as: "$instrument" },
    {
      op: "create",
      track: "$instrument",
      region: m.id,
      tick: m.length + 960,
      length: 1920,
      name: "短和弦",
      noteRows: [
        [0, 60, 480, 42],
        [0, 67, 480, 39, 2],
      ],
      as: "$midi",
    },
    { op: "append", region: "$midi", noteRows: [[960, 60, 120, 43]] },
    { op: "newReturn", track: s.returns[0].id, name: "第二返回", bus: 2, as: "$return" },
    { op: "send", track: "$audio", destination: "$return", send: 1, volumeDb: -9 },
    {
      op: "automation",
      track: "$instrument",
      parameter: "pan",
      points: [
        { tick: 0, value: 0 },
        { tick: 960, value: 22 },
      ],
    },
  ];
  for (const track of s.tracks) {
    const synth = track.plugins.find((p) => p.slot === 1 && ["Vital", "Retro Synth"].includes(p.name));
    if (!synth) continue;
    const retro = synth.name === "Retro Synth";
    const info = await run("score", {
      source: s.path,
      action: "parameters",
      track: track.id,
      slot: 1,
      query: retro ? "Cutoff" : "filter_1_cutoff",
    });
    const param = info.parameters.find((x) => (retro ? x.index === 403 : x.field === "filter_1_cutoff"));
    assert(param.writable);
    const move = retro
      ? { index: 403, expected: param.raw, value: 0.58 }
      : { field: param.field, expected: param.raw, value: 1200, unit: "Hz" };
    edits.push({
      op: "parameters",
      slot: 1,
      track: track.id,
      expectedPluginDigest: synth.digest,
      moves: [move],
    });
  }
  const probes = edits
    .filter((e) => e.op === "parameters")
    .map((e) => ({
      track: e.track,
      slot: e.slot,
      digest: e.expectedPluginDigest,
      field: e.moves[0].field,
      index: e.moves[0].index,
      expected: e.moves[0].expected,
    }));
  assert(probes.length >= 2);
  const checked = await run("score", {
    source: s.path,
    action: "readBatch",
    expectedDigest: s.digest,
    onlyDifferences: true,
    checks: [...probes, { region: m.id, eventCount: m.events }],
  });
  assert.equal(checked.mismatches, 0, JSON.stringify(checked.results));
  const prev = s.output.plugins.find((t) => t.name === "Limiter");
  assert(prev);
  edits.push(
    {
      op: "replacePlugin",
      track: s.output.id,
      slot: prev.slot,
      plugin: "Adaptive Limiter",
      expectedPluginDigest: prev.digest,
    },
    { op: "insert", track: s.output.id, slot: prev.slot, plugin: "Multipressor" },
  );
  const args = {
    action: "preview",
    source: s.path,
    expectedDigest: s.digest,
    directory: join(root, "mix"),
    diskOnly: true,
    name: "独立通道核查",
    reply: "brief",
    edits,
  };
  const p = await run("score", args);
  const w = await run("score", { action: "commit", plan: p.plan, confirm: true });
  assert.equal(p.candidateSHA256, w.candidateSHA256);
  const result = await run("score", { action: "inspect", source: w.output });
  const check = await run("score", { action: "verifyVersion", source: w.output });
  assert(
    check.matched && !check.inLogic && !check.audioVerified && check.changed === 0,
    JSON.stringify(check).slice(0, 520),
  );
  assert.equal(result.tracks.length, s.tracks.length + 2);
  assert.equal(result.returns.length, s.returns.length + 1);
  assert.equal(result.metadata.AudioFiles.length, s.metadata.AudioFiles.length + 1);
  assert.equal(result.metadata.NumberOfTracks, result.tracks.length);
  assert.equal(result.tracks.at(-2).sends[0].bus, 2);
  assert.equal(result.tracks.at(-2).pan, -7);
  assert.equal(result.tracks.at(-1).plugins[0].name, "Alchemy");
  assert.notEqual(result.tracks.at(-1).id, first.id);
  assert(
    result.output.plugins.some((x) => x.name === "Multipr") &&
      result.output.plugins.some((x) => x.name === "AdLimit"),
  );
  const region = result.regions.find((x) => x.name === "短和弦").id;
  const notes = await run("score", { action: "events", source: w.output, region, reply: "brief" });
  assert.deepEqual(notes.noteRows, [
    [0, 60, 480, 42, 1],
    [0, 67, 480, 39, 2],
    [960, 60, 120, 43, 1],
  ]);
  assert.equal((await run("score", { action: "inspect", source: s.path })).digest, s.digest);
  for (const key of s.metadata.AudioFiles) {
    const file = (path) => readFileSync(join(path, "Media", key));
    assert.deepEqual(file(s.path), file(w.output));
  }
  const commit = async (base, name, edits, from) => {
    const p = await run("score", {
      ...args,
      source: base.path,
      from,
      expectedDigest: base.digest,
      name,
      directory: join(root, name),
      edits,
    });
    const written = await run("score", { action: "commit", plan: p.plan, confirm: true });
    const v = await run("score", { action: "verifyVersion", source: written.output });
    assert(v.matched && !v.audioVerified, JSON.stringify(v).slice(0, 280));
    return await run("score", { action: "inspect", source: written.output });
  };
  const t = result.tracks.at(-1),
    sample = result.tracks.at(-2),
    original = result.regions.find((r) => r.track === sample.id);
  const archive = {
    name: t.name,
    track: t.id,
    expectedRegions: result.regions.filter((r) => r.track === t.id).length,
  };
  const reduced = await commit(result, "移除", [
    { op: "removeTrack", ...archive },
    { op: "delete", region: original.id },
  ]);
  const restored = await commit(
    reduced,
    "恢复",
    [
      { op: "restoreTrack", ...archive },
      { op: "recoverRegion", track: sample.id, region: original.id },
    ],
    result.path,
  );
  assert.deepEqual(
    restored.tracks.map((t) => t.id),
    result.tracks.map((t) => t.id),
  );
  const summary = (x) => x.regions.map((r) => [r.track, r.name, r.start, r.frames, r.notes]).sort();
  assert.deepEqual(summary(restored), summary(result));
  const members = [first.id, audio.id],
    name = "双通道求和";
  const stacked = await commit(s, "总和堆栈", [
    { op: "newReturn", name, track: s.returns[0].id, blank: true, bus: 2, as: "$sum" },
    { op: "summingStack", track: "$sum", name, members, as: "$parent" },
    { op: "mix", track: "$parent", volumeDb: -12 },
  ]);
  assert.equal(stacked.tracks[0].kind, "stack");
  const report = await run("production", { action: "audit", source: stacked.path, diskOnly: true });
  const routing = report.checks.find((c) => c.item === "routing");
  assert.equal(routing.state, "ok", JSON.stringify(routing));
  assert.equal(routing.details.verifiedStackChildren, 2);
  const independent = stacked.tracks.find((t) => !t.depth && t.kind === "instrument");
  assert(independent);
  const appended = await commit(stacked, "顶层追加", [
    { op: "cloneTrack", track: independent.id, name: "空白通道", blank: true },
  ]);
  assert.equal(appended.tracks.at(-1).depth ?? 0, 0);
  assert.deepEqual(
    appended.tracks.slice(0, -1).map((t) => [t.id, t.depth, t.output]),
    stacked.tracks.map((t) => [t.id, t.depth, t.output]),
  );
  const sum = stacked.returns.find((t) => t.name === name);
  const targets = [first.id, audio.id, stacked.tracks[0].id, stacked.output.id];
  const inserts = await commit(
    stacked,
    "立体声插入",
    targets.map((track) => ({ op: "insert", track, slot: 2, plugin: "ChromaVerb" })),
  );
  const inserted = [...inserts.tracks, ...inserts.returns, inserts.output].filter((t) =>
    targets.includes(t.id),
  );
  assert.equal(inserted.length, 4);
  for (const t of inserted) {
    const r = t.plugins.find((p) => p.slot === 2);
    assert.deepEqual([r.name, r.inputChannels, r.outputChannels], ["ChromaVerb", 2, 2]);
  }
  assert.deepEqual(inserts.tracks[0].plugins, inserts.returns.find((t) => t.id === sum.id).plugins);
  const swapped = await commit(stacked, "立体声替换", [
    { op: "insert", track: sum.id, slot: 2, plugin: "Channel EQ", as: "$eq" },
    { op: "replacePlugin", track: sum.id, slot: 2, plugin: "ChromaVerb", expectedPluginDigest: "$eq" },
  ]);
  assert.deepEqual(swapped.tracks[0].plugins, swapped.returns.find((t) => t.id === sum.id).plugins);
  assert.equal(swapped.tracks[0].plugins[0].inputChannels, 2);
  assert.deepEqual(
    stacked.tracks.slice(1, 3).map((t) => [t.depth, t.output]),
    [
      [1, 2],
      [1, 2],
    ],
  );
  const unstacked = await commit(stacked, "拆开", [
    { op: "unstack", name, track: stacked.tracks[0].id, members },
  ]);
  assert.deepEqual(
    unstacked.tracks.map((t) => [t.id, t.output]),
    s.tracks.map((t) => [t.id, t.output]),
  );
  const keyed = await commit(result, "侧链", [
    { op: "insert", track: first.id, slot: 2, plugin: "Compressor", as: "$unit" },
    {
      op: "sidechain",
      track: first.id,
      slot: 2,
      enabled: true,
      bus: 2,
      sourceTrack: sample.id,
      expectedPluginDigest: "$unit",
    },
  ]);
  const compressor = keyed.tracks.find((t) => t.id === first.id).plugins.find((p) => p.slot === 2);
  assert.deepEqual(compressor.sidechain, { kind: "bus", bus: 2 });
  const untap = {
    op: "removeSend",
    track: sample.id,
    destination: keyed.returns.find((t) => t.input === 2).id,
    send: 1,
  };
  const guard = await c.call("score", {
    ...args,
    source: keyed.path,
    expectedDigest: keyed.digest,
    directory: join(root, "guard"),
    edits: [untap],
  });
  assert.equal(guard.status, "refused");
  const released = await commit(keyed, "解除侧链", [
    { op: "sidechain", track: first.id, slot: 2, enabled: false, expectedPluginDigest: compressor.digest },
    untap,
  ]);
  assert.equal(released.tracks.at(-2).sends.length, 0);
  for (const invalid of [
    [{ op: "cloneTrack", track: audio.id, name: audio.name }],
    [{ op: "insert", track: audio.id, slot: 2, plugin: "Pilot Bridge", tag: 345 }],
    [{ op: "newReturn", track: s.returns[0].id, name: "已占用", bus: 1 }],
    [{ op: "mix", track: "$missing", pan: 8 }],
    [{ op: "cloneTrack", track: first.id, name: first.name }],
  ])
    assert.equal(
      (await c.call("score", { ...args, directory: join(root, "invalid"), edits: invalid })).status,
      "refused",
    );
  console.log(
    "Independent audio + synth channels, WAV media, return, send, automation, effects, compact events, direct Vital, Retro Synth and version guard passed.",
  );
} finally {
  await c.close();
  rmSync(root, { recursive: true, force: true });
}
