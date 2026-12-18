import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeMidi } from "midi-file";
import { compose, parseStrict, summarize } from "../src/midi.ts";
import { correlate, sync } from "../src/sync.ts";
import { Progress, liveCommand } from "../src/progress.ts";
import { connect } from "./client.mjs";

const dir = mkdtempSync(join(tmpdir(), "Logic 输出-"));
after(() => rmSync(dir, { recursive: true, force: true }));
function wave(name, channels = 1, rate = 48000) {
  const samples = 4800 * channels,
    buf = Buffer.alloc(44 + samples * 2);
  buf.write("RIFF");
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2 * channels, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(Math.round(2050 * Math.sin(i * 0.13)), 44 + i * 2);
  const f = join(dir, name + ".wav");
  writeFileSync(f, buf);
  return f;
}
const pad = wave("Pad & Chords", 2),
  bass = wave("Bass"),
  midiPath = join(dir, "source.mid");
const song = compose({
  tracks: [
    { name: "Temp", notes: [{ pitch: 77, start: 0, duration: 1 }] },
    { name: "Second", notes: [{ pitch: 42, start: 0, duration: 1 }] },
  ],
});
writeFileSync(midiPath, Buffer.from(writeMidi(song)));
const tracks = [
  { path: pad, name: "空气 & 和声", role: "pad", gainDb: -2.5 },
  { path: bass, role: "bass" },
];
const entry = { name: "Test & Demo", tracks, directory: join(dir, "Session A"), midiPath };
test(
  "staging is reproducible, independent and distinct from import",
  { skip: process.platform !== "darwin" },
  async () => {
    const c = await connect({ env: { LOGIC_PILOT_INTERACTIVE: "0" } });
    try {
      const initial = await c.call("sync", { ...entry, action: "preview" });
      assert.equal(initial.status, "observed", JSON.stringify(initial));
      assert.ok(!existsSync(entry.directory));
      const commit = { ...entry, action: "stage", plan: initial.plan, confirm: true };
      const stale = await c.call("sync", { ...commit, name: "Changed" });
      assert.equal(stale.status, "refused");
      assert.ok(!existsSync(entry.directory));
      const s = await c.call("sync", commit);
      assert.equal(s.status, "verified", JSON.stringify(s));
      assert.equal(s.inLogic, false);
      const doc = readFileSync(s.timeline, "utf8");
      assert.match(doc, /空气 &amp; 和声/);
      assert.match(doc, /amount="-2.5dB"/);
      assert.equal((doc.match(/<asset-clip /g) || []).length, 2);
      assert.ok(doc.includes('lane="-2"') && doc.includes('offset="0s"'));
      const out = summarize(parseStrict(readFileSync(s.midi)));
      assert.equal(out.totalNotes, 2);
      assert.deepEqual(
        out.tracks.slice(1).map((t) => t.name),
        ["空气 & 和声", "合成贝斯"],
      );
      assert.deepEqual(readFileSync(join(s.audio, s.manifest.tracks[0].file)), readFileSync(pad));
      const inspected = await c.call("sync", { action: "inspect", directory: entry.directory });
      assert.equal(inspected.plan, initial.plan);
      assert.equal(inspected.logicChecked, false);
      const blocked = await c.call("sync", {
        action: "import",
        directory: s.directory,
        project: "p_invalid",
        plan: s.plan,
        checkpoint: "none",
        confirm: true,
      });
      assert.equal(blocked.code, "background_only");
      assert.deepEqual(blocked.dispatched, []);
      assert.equal((await c.call("sync", commit)).status, "refused");
      writeFileSync(s.timeline, "<tampered/>");
      assert.equal((await c.call("sync", { action: "inspect", directory: s.directory })).status, "refused");
    } finally {
      await c.close();
    }
  },
);
test(
  "reject implicit replacement, mixed sample rates, links, traversal and MIDI misalignment",
  { skip: process.platform !== "darwin" },
  async () => {
    const link = join(dir, "link.wav");
    symlinkSync(pad, link);
    for (const [i, input] of [
      { tracks: [{ path: link }] },
      { tracks: [{ path: bass, name: "../User" }] },
      { tracks: [{ path: bass }], midiPath },
      { tracks: [{ path: pad }, { path: wave("different", 1, 44100) }] },
      { tracks: [{ path: bass }], directory: join(dir, "unsafe.logicx") },
    ].entries()) {
      const x = await sync({ action: "preview", name: "demo", directory: join(dir, "bad" + i), ...input });
      assert.equal(x.status, "refused", JSON.stringify(x));
    }
    const names = await sync({
      action: "preview",
      name: "test",
      tracks: [
        { path: pad, role: "pad" },
        { path: bass, role: "pad" },
      ],
      directory: join(dir, "repeat"),
    });
    assert.deepEqual(
      names.manifest.tracks.map((t) => t.name),
      ["合成器铺底 1", "合成器铺底 2"],
    );
  },
);
test("visible track verification demands a unique matching clip, kind, identity and origin", () => {
  const t = [{ name: "琴", file: "01 琴.wav" }],
    s = {
      status: "observed",
      omittedTrackCount: 0,
      omittedRegionCount: 0,
      tracks: [{ track: "t", name: "琴" }],
      regions: [{ name: "01 琴", kind: "audio", track: "t", start: { bar: 1 }, region: "r" }],
    };
  assert.equal(correlate(t, s).matched, true);
  for (const diff of [
    { regions: [] },
    { omittedTrackCount: 3 },
    { regions: [{ ...s.regions[0], start: { bar: 2 } }] },
    { regions: [{ ...s.regions[0], kind: "midi" }] },
    { tracks: [...s.tracks, ...s.tracks] },
    { regions: [{ ...s.regions[0], track: "zzz" }] },
    { regions: [...s.regions, ...s.regions] },
  ])
    assert.equal(correlate(t, { ...s, ...diff }).matched, false);
});
test("foreground viewing permits writes; active input, incomplete lanes, actual edits and stale reviews block them", async () => {
  const s = {
    status: "observed",
    active: false,
    project: "p",
    tracks: [{ name: "Bass", pan: 0 }],
    regions: [],
    omittedTrackCount: 0,
    omittedRegionCount: 0,
    transport: { play: false, record: false },
  };
  const p = new Progress(async () => structuredClone(s));
  assert.equal(
    (await p.control({ action: "begin", project: "p", title: "Work", total: 5 })).status,
    "verified",
  );
  let writes = 0;
  const execute = async (g) => {
    assert.ok(g);
    writes++;
    s.tracks[0].pan = 5;
    return { status: "verified" };
  };
  const dispatch = () => p.around("tracks", { action: "pan", project: "p" }, execute);
  s.active = true;
  s.focus = { role: "AXLayoutArea" };
  s.inputBusy = "pointer_down";
  assert.equal((await dispatch()).code, "user_input");
  assert.equal(writes, 0);
  assert.equal((await p.control({ action: "status" })).paused, "");
  delete s.inputBusy;
  assert.equal((await dispatch()).status, "verified");
  s.tracks[0].pan = 3;
  assert.equal((await dispatch()).code, "job_paused");
  assert.equal(writes, 1);
  const stale = await p.control({ action: "check" });
  s.tracks[0].pan = 4;
  assert.equal((await p.control({ action: "resume", review: stale.review, confirm: true })).status, "refused");
  const check = await p.control({ action: "check" });
  assert.equal(check.changed, true);
  assert.equal((await p.control({ action: "resume", review: check.review, confirm: true })).status, "verified");
  assert.equal((await dispatch()).status, "verified");
  assert.equal(writes, 2);
  s.tracks[0].name = "New";
  assert.equal((await dispatch()).code, "job_paused");
  assert.equal(writes, 2);
  s.omittedRegionCount = 1;
  const incomplete = await p.control({ action: "check" });
  assert.equal(incomplete.current.ready, false);
  assert.equal(
    (await p.control({ action: "resume", review: incomplete.review, confirm: true })).status,
    "refused",
  );
  assert.ok(!liveCommand("transport", "stop") && !liveCommand("live_midi", "release"));
});
test("offline job records evidence without authorizing live edits", async () => {
  const p = new Progress();
  await p.control({ action: "begin", title: "离线", total: 2 });
  assert.equal((await p.around("transport", { action: "tempo" }, () => assert.fail())).code, "offline_job");
  await p.around("sync", { action: "stage" }, async () => ({ status: "verified" }));
  assert.equal((await p.control({ action: "status" })).evidence, "staged");
  assert.equal((await p.control({ action: "update", done: 3 })).code, "progress_range");
  const s = await p.control({ action: "finish" });
  assert.ok(!s.attached);
});
test(
  "panel worker cannot show for a nonexistent project and terminates at EOF",
  { skip: process.platform !== "darwin" },
  async () => {
    const { spawn } = await import("node:child_process");
    const { once } = await import("node:events");
    const p = spawn("dist/logic-bridge", ["--progress-panel"], { stdio: ["pipe", "pipe", "pipe"] });
    const end = once(p, "exit");
    const timer = setTimeout(() => p.kill(), 6000);
    try {
      const [ready] = await once(p.stdout, "data");
      assert.equal(ready.toString().trim(), "ready");
      p.stdin.end(
        JSON.stringify({ project: "never_a_real_project", title: "Test", total: 4, done: 1, finished: true }) +
          "\n",
      );
      const [code] = await end;
      assert.equal(code, 0);
    } finally {
      clearTimeout(timer);
      if (p.exitCode === null) p.kill();
    }
  },
);

test("a changed Bridge ID invalidates editor status even when the last revision still matches", async () => {
  const instance = "au-0123456789abcdef";
  let tag = 92;
  const job = new Progress(async (op) =>
    op === "progress"
      ? { status: "verified", revision: 12 }
      : {
          status: "observed",
          instance,
          parameters: { tag },
          progressUI: true,
          progressRevision: 12,
          editorReadRevision: 12,
        },
  );
  await job.control({ action: "begin", title: "QA", total: 2 });
  await job.control({ action: "bind", instance, expectedTag: 92, confirm: true });
  assert.equal((await job.control({ action: "status" })).editor.upToDate, true);
  tag = 93;
  const state = await job.control({ action: "status" });
  assert.equal(state.editor.sameTarget, false);
  assert.equal(state.editor.upToDate, false);
});
