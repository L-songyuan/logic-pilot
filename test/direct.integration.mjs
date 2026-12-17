// Optional disk-only migration test with an existing sealed, empty starter.
// Every write goes to a fresh temporary directory. No Logic project is opened.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";
import { connect } from "./client.mjs";
import { effectName, projectModel, presetBlock, pack } from "../src/score-format.ts";
import { storedProgram } from "../src/score-presets.ts";
import { directFolder, pilotUnits, prepareDirect, projectCore } from "../src/direct-template.ts";
import { sha } from "../src/local.ts";

const source = process.argv[2] || join(homedir(), "Music", "Logic Pilot", "Templates", "电子制作");
const tmp = mkdtempSync(join(tmpdir(), "Logic Pilot direct-"));
const directory = join(tmp, directFolder);
const c = await connect();
const run = async (action, args = {}) => {
  const out = await c.call("template", { action, ...args });
  assert(["verified", "observed"].includes(out.status), JSON.stringify(out).slice(0, 350));
  return out;
};
try {
  const base = await run("inspect", { source });
  const original = readFileSync(join(base.source, projectCore));
  const m = projectModel(Buffer.from(original));
  const owned = pilotUnits(m);
  const rack = owned.find((r) => effectName(r) === "Pilot Rack");
  const bridge = owned.find((r) => effectName(r) === "Pilot Bridge");
  assert(rack && bridge && owned.some((r) => effectName(r) === "Pilot MIDI"));
  const args = { source, directory, name: directFolder };
  const preview = await run("previewDirect", args);
  assert(!existsSync(directory));
  assert.equal(preview.vitalProgramSHA256.length, 1);
  for (const invalid of [{ confirm: false }, { name: "变动后的模板" }, { directory: join(tmp, "another") }]) {
    const reply = await c.call("template", {
      action: "createDirect",
      ...args,
      plan: preview.plan,
      confirm: true,
      ...invalid,
    });
    assert.equal(reply.status, "refused");
    assert(!existsSync(invalid.directory ?? directory));
  }
  const created = await run("createDirect", { ...args, plan: preview.plan, confirm: true });
  const check = await run("inspect", { source: directory });
  assert.equal(created.projectPath, check.source);
  assert.equal(created.opened, false);
  const fresh = projectModel(readFileSync(join(check.source, projectCore)));
  assert.equal(pilotUnits(fresh).length, 0);
  assert(!/Pilot (Rack|MIDI|Bridge)|bridgeID|rackID|midiID/.test(JSON.stringify(check.manifest.profile)));
  const row = m.tracks.findIndex((t) => t.plugins.includes(rack));
  const vital = fresh.tracks[row].plugins.find((r) => effectName(r) === "Vital");
  const state = storedProgram(rack);
  assert(state.length > 0);
  assert.deepEqual(storedProgram(vital), state);
  const audit = await c.call("score", { action: "inspect", source: check.source });
  assert.deepEqual(audit.stereoConflicts, []);
  assert.deepEqual(preview.stereoRepairs, created.stereoRepairs);
  for (const fix of created.stereoRepairs) {
    const row = [...audit.tracks, ...audit.returns, audit.output].find((t) => t.id === fix.track);
    const verb = row.plugins.find((p) => p.slot === fix.slot);
    assert.deepEqual([verb.name, verb.inputChannels, verb.outputChannels], ["ChromaVerb", 2, 2]);
  }
  await assert.rejects(
    prepareDirect(check.source, created.projectDataSHA256),
    /No legacy devices or stereo conflicts/,
  );
  assert.deepEqual(audit.metadata.AudioFiles, ["Audio Files/音频占位.wav"]);
  const changed = join(tmp, "invalid");
  const { data } = presetBlock(bridge);
  const blob = data.toString("utf8").match(/<key>data<\/key>\s*<data>([a-zA-Z0-9+/=\s]+)<\/data>/)[1];
  const raw = Buffer.from(blob, "base64");
  raw.writeFloatBE(-2, 16);
  const encoded = raw.toString("base64");
  let i = 0;
  const replaced = blob.replace(/\S/g, () => encoded[i++]);
  assert.equal(i, encoded.length);
  const offset = bridge.p.indexOf(Buffer.from(blob));
  assert(offset >= 0);
  Buffer.from(replaced).copy(bridge.p, offset);
  const bytes = pack(m.format);
  mkdirSync(dirname(join(changed, projectCore)), { recursive: true });
  writeFileSync(join(changed, projectCore), bytes);
  await assert.rejects(prepareDirect(changed, sha(bytes)), /non-neutral/);
  await assert.rejects(prepareDirect(changed, sha(original)), /contents changed/);
  assert.equal((await run("inspect", { source })).checksum, base.checksum);
  console.log(
    "Direct template preserved all " +
      state.length +
      " Vital fields and the sealed source. Non-neutral and stale copies refused.",
  );
} finally {
  await c.close();
  rmSync(tmp, { recursive: true, force: true });
}
