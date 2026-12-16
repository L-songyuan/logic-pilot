import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compareProfile, profiles } from "../src/template.ts";
import { Engine, native } from "../src/engine.ts";
import { connect } from "./client.mjs";
const dir = mkdtempSync(join(tmpdir(), "Logic Pilot template "));
after(() => rmSync(dir, { recursive: true, force: true }));
const mac = { skip: process.platform !== "darwin" };
const project = (name) => {
  const root = join(dir, name + ".logicx");
  mkdirSync(join(root, "Alternatives", "000"), { recursive: true });
  writeFileSync(join(root, "Alternatives/000/ProjectData"), Buffer.from([0, 4, 6, 9, 15]));
  mkdirSync(join(root, "Media"));
  writeFileSync(join(root, "Media", "sample"), Buffer.from([24, 128, 21, 3]));
  return root;
};
const channels = [
  {
    id: "lead",
    name: "演奏",
    instrument: "vital",
    bridgeID: 3,
    pan: -8,
    volumeDb: -6,
    inserts: ["Channel EQ"],
  },
];
test("template metadata is declarative, and channel or tag collisions cannot imply a match", () => {
  assert.throws(() => profiles([...channels, { id: "second", name: "演奏" }]));
  assert.throws(() => profiles([...channels, { id: "bass", name: "Bass", bridgeID: 3 }]));
  assert.throws(() => profiles([{ ...channels[0], id: "../../plan" }]));
  const input = { status: "observed", tracks: [{ track: "a", name: "演奏" }] };
  const profile = profiles(channels);
  const guessed = compareProfile(profile, input, [{ parameters: { tag: 3 } }]);
  assert.equal(guessed.channels[0].state, "unconfirmed");
  assert.deepEqual(guessed.channels[0].unknown, ["Vital", "Channel EQ"]);
  assert.equal(guessed.channels[0].bridgeTagMatches, 1);
  const visible = compareProfile(profile, {
    ...input,
    mixer: [
      {
        name: "演奏",
        activeSlots: [
          { kind: "instrument", label: "Vital" },
          { kind: "insert", label: "Channel EQ" },
        ],
      },
    ],
  });
  assert.equal(visible.channels[0].state, "matched");
  assert.equal(
    compareProfile(profile, { ...input, tracks: [...input.tracks, ...input.tracks] }).channels[0].state,
    "ambiguous",
  );
});
test(
  "template capture and instantiate make independent byte-identical packages, without a DAW launch",
  mac,
  async () => {
    const c = await connect();
    try {
      const source = project("Closed");
      const call = (a) => c.call("template", a);
      const diskSnapshot = (await native("template", { action: "inspect", source })).digest;
      assert.match(diskSnapshot, /^[0-9a-f]{64}$/);
      const args = {
        diskSnapshot,
        name: "三轨起点",
        source,
        directory: join(dir, "Template A"),
        profile: channels,
      };
      const p = await call({ ...args, action: "preview" });
      assert.equal(p.status, "observed", p.message);
      assert.equal(p.package.files, 2);
      assert.ok(!existsSync(args.directory));
      const captured = await call({ ...args, action: "capture", plan: p.plan, confirm: true });
      assert.equal(captured.status, "verified", captured.message);
      assert.equal(captured.opened, false);
      const cfg = {
        diskSnapshot,
        source: captured.directory,
        directory: join(dir, "Instance B"),
        name: "测试工程",
      };
      const next = await call({ ...cfg, action: "previewInstance" });
      const made = await call({ ...cfg, action: "instantiate", plan: next.plan, confirm: true });
      assert.equal(made.status, "verified", made.message);
      assert.deepEqual(made.package, p.package);
      const stored = await call({ action: "inspect", source: cfg.directory });
      assert.equal(stored.manifest.parent, captured.checksum);
      assert.equal(stored.manifest.profile[0].instrument, "vital");
      writeFileSync(join(made.projectPath, "Media/sample"), Buffer.from([1, 2, 3, 4]));
      assert.equal((await call({ action: "inspect", source: cfg.directory })).status, "refused");
      assert.equal((await call({ action: "inspect", source: captured.directory })).status, "observed");
      assert.deepEqual(readFileSync(join(source, "Media/sample")), Buffer.from([24, 128, 21, 3]));
      assert.equal(
        (await call({ ...cfg, action: "instantiate", confirm: true, plan: next.plan })).status,
        "refused",
      );
    } finally {
      await c.close();
    }
  },
);
test("stale, linked, missing and protected template sources never create output", mac, async () => {
  const c = await connect();
  try {
    const source = project("Stale"),
      directory = join(dir, "Not created");
    const args = {
      source,
      directory,
      name: "Preview",
      diskSnapshot: (await native("template", { action: "inspect", source })).digest,
    };
    const p = await c.call("template", { action: "preview", ...args });
    assert.ok(p.plan);
    writeFileSync(join(source, "Media/sample"), Buffer.from([2, 8, 9, 3]));
    const changed = await c.call("template", { ...args, action: "capture", plan: p.plan, confirm: true });
    assert.equal(changed.status, "refused");
    assert.equal(existsSync(directory), false);
    symlinkSync(join(source, "Media/sample"), join(source, "linked"));
    assert.equal((await c.call("template", { ...args, action: "preview" })).status, "refused");
    const alias = join(dir, "Alias.logicx");
    symlinkSync(source, alias);
    assert.equal((await c.call("template", { ...args, action: "preview", source: alias })).status, "refused");
    const blank = join(dir, "Empty.logicx");
    mkdirSync(blank);
    assert.equal((await c.call("template", { ...args, action: "preview", source: blank })).status, "refused");
    assert.equal(
      (
        await new Engine(true).call("logic_template", {
          ...args,
          action: "capture",
          confirm: true,
          plan: "test",
        })
      ).code,
      "read_only",
    );
    assert.equal(existsSync(directory), false);
  } finally {
    await c.close();
  }
});

test(
  "Unpinned capture always checks live visibility. Disk snapshots reject pending autosaves",
  mac,
  async () => {
    const source = project("Pending");
    const preview = { source, directory: join(dir, "Pending result"), name: "Pending", action: "preview" };
    const c = await connect();
    try {
      const r = await c.call("template", preview);
      if (r.status === "refused") assert.match(r.message, /template_visibility|gui_unavailable/);
      else assert(r.status === "observed" && r.diskOnly === false);
      const pending = join(source, "Alternatives", "000", "Autosave");
      mkdirSync(pending);
      writeFileSync(join(pending, "pending.songData"), "not saved");
      const d = await native("template", { action: "inspect", source });
      const copy = await native("template", {
        action: "capture",
        source,
        diskSnapshot: d.digest,
        expectedDigest: d.digest,
        confirm: true,
        destination: join(dir, "bad.logicx"),
      });
      assert.equal(copy.code, "disk_autosave");
      assert.deepEqual(copy.dispatched, []);
    } finally {
      await c.close();
    }
  },
);
