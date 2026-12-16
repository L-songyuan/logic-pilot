import { test } from "node:test";
import assert from "node:assert/strict";
import { Progress } from "../src/progress.ts";
import { startsProduction, logicDisplay } from "../src/task-routing.ts";
import { Engine } from "../src/engine.ts";
import { directProfile } from "../src/direct-template.ts";
import { template } from "../src/template.ts";
const project = "p_0123456789abcdef0123";
const unit = {
  instance: "au-123456789abcdef0",
  pid: 322,
  logicHostPID: 12,
  progressUI: true,
  requestsUI: true,
  parameters: { tag: 0, trim: -2 },
};
function host(units = [], count = 3) {
  const ui = {
    active: false,
    opens: 0,
    frames: [],
    open(packet, mode) {
      this.active = true;
      this.opens++;
      this.status = { visible: true, key: false };
      this.update(packet);
      this.automatic = mode;
    },
    update(packet) {
      if (this.active) this.frames.push(structuredClone(packet));
    },
    close() {
      this.active = false;
      this.status = undefined;
    },
  };
  const world = {
    status: "observed",
    pid: 12,
    project,
    active: false,
    temporaryProject: false,
    arrangeWindow: "w",
    windows: [{ window: "w", arrange: true, document: "file:///Logic/Demo.logicx", edited: false }],
    transport: { play: false, record: false, position: "bar 1" },
    omittedTrackCount: 0,
    omittedRegionCount: 0,
    tracks: Array.from({ length: count }, (_, i) => ({
      track: "t" + i,
      index: i + 1,
      name: i === 0 ? "电钢琴" : "合成器",
      pan: 0,
    })),
    regions: [],
  };
  const sent = [];
  const p = new Progress(
    async (op, a) => {
      if (op === "snapshot") return structuredClone(world);
      if (op === "au" && a.action === "list") return { status: "observed", instances: structuredClone(units) };
      if (op === "au" && a.action === "read")
        return {
          status: "observed",
          ...unit,
          requestJob: sent.at(-1)?.display.id,
          progressRevision: sent.length,
        };
      if (op === "progress") {
        assert.equal(a.action, "update");
        assert.equal(a.project, world.project);
        assert.equal(a.expectedPID, unit.pid);
        assert.equal(Buffer.byteLength(JSON.stringify(a.display)) < 6140, true);
        sent.push(structuredClone(a));
        return { status: "verified", requestsUI: true, revision: sent.length };
      }
      throw Error("unexpected command " + op);
    },
    (cb) => {
      ui.request = cb;
      return ui;
    },
  );
  const begin = (opts = {}) => p.control({ action: "begin", project, title: "编排", total: 3, ...opts });
  return { p, world, ui, sent, begin };
}
test("named production opens once and tracks changes without any Pilot audio insert", async () => {
  const { p, world, ui, sent, begin } = host();
  const b = await begin();
  assert.equal(b.autoBinding, "window_only");
  assert.equal(ui.opens, 1);
  assert(ui.automatic && b.window.visible && !b.window.key);
  assert.equal(b.trackStatus.length, 3);
  assert.notEqual(b.trackStatus[1].name, b.trackStatus[2].name);
  await p.around(
    "batch",
    { project, action: "apply", changes: [{ track: "t0" }, { track: "t2" }] },
    async () => {
      const during = ui.frames.at(-1);
      assert(during.running.includes("批量混音"));
      assert.equal(during.trackStatus.filter((r) => r.note.includes("处理中")).length, 2);
      world.tracks[0].pan = 8;
      return { status: "verified" };
    },
  );
  const status = await p.control({ action: "update", done: 1, note: "完成两轨" });
  assert.equal(ui.opens, 1);
  assert.equal(status.done, 1);
  assert.equal(status.trackStatus.filter((r) => r.note.includes("已核对")).length, 2);
  assert(status.recent.some((x) => x.action.includes("2 轨")));
  assert.equal(sent.length, 0);
  await p.control({ action: "finish" });
  assert(!ui.active);
});
test("only the one Bridge owned by Logic is mirrored; no guessed default ID, audio write or other-host delivery", async () => {
  const other = { ...unit, instance: "au-abc147bb01234567", logicHostPID: 386 };
  const f = host([other, unit], 54);
  for (const t of f.world.tracks) t.name = "有意使用很长的合成器分轨名称来验证消息长度限制" + t.index;
  assert.equal(logicDisplay(f.world, { status: "observed", instances: [other] }, project), undefined);
  assert.equal(logicDisplay(f.world, { status: "observed", instances: [unit, unit] }, project), undefined);
  const b = await f.begin();
  assert.equal(b.bridge.instance, unit.instance);
  assert.equal(b.bridge.expectedTag, 0);
  assert.equal(f.sent[0].display.trackStatus.length < 54, true);
  assert.equal(f.sent[0].display.moreTracks, 54 - f.sent[0].display.trackStatus.length);
  assert.equal(f.ui.frames.at(-1).trackStatus.length, 54);
  const denied = await f.p.around("rack", { action: "apply" }, () => assert.fail());
  assert.equal(denied.code, "display_only");
  await f.p.control({ action: "finish" });
  assert(f.sent.at(-1).display.finished);
  const g = host([unit, { ...other, logicHostPID: 12 }]);
  await g.begin();
  assert(g.ui.active && !g.sent.length);
});
test("first actual write starts the task, dry reads/manual mode and another project don't open it", async () => {
  const f = host();
  for (const [op, action] of [
    ["tracks", "list"],
    ["score", "inspect"],
    ["batch", "preview"],
    ["events", "list"],
    ["transport", "stop"],
  ]) {
    assert(!startsProduction(op, { action, project }));
    await f.p.around(op, { project, action }, async () => ({ status: "observed" }));
  }
  assert.equal(f.ui.opens, 0);
  for (let i = 0; i < 2; i++)
    await f.p.around("tracks", { project, action: "pan", track: "t0" }, async (guard) => {
      assert(guard);
      return { status: "verified" };
    });
  const b = await f.p.control({ action: "status" });
  assert.equal(b.operations, 2);
  assert(b.implicit);
  assert.equal(f.ui.opens, 1);
  const upgraded = await f.begin();
  assert.equal(upgraded.title, "编排");
  assert(!upgraded.implicit);
  assert.equal(f.ui.opens, 1);
  assert.equal(
    (await f.p.around("tracks", { action: "volume", project: "other" }, () => assert.fail())).code,
    "wrong_job",
  );
  const g = host([unit]);
  await g.begin({ display: "manual" });
  assert(!g.ui.active && !g.sent.length);
  const r = host();
  await r.p.control({ action: "begin", title: "离线", total: 2 });
  assert(!r.ui.active);
  assert.equal(
    (await new Engine(true).call("logic_progress", { action: "begin", title: "检查", project, total: 1 })).code,
    "read_only",
  );
});
test("a panel request pauses writes and stale commands cannot take over the next task", async () => {
  const { p, ui, begin } = host();
  const b = await begin();
  ui.request(b.id, 3, 1);
  const step = () =>
    p.around("tracks", { project, action: "pan", track: "t0" }, async () => ({ status: "verified" }));
  assert.equal((await step()).code, "job_paused");
  const review = await p.control({ action: "check" });
  assert.equal(review.editorRequest.command, "takeover");
  assert.equal(
    (await p.control({ action: "resume", review: review.review, confirm: true })).status,
    "verified",
  );
  assert.equal((await step()).status, "verified");
  await p.control({ action: "finish" });
  await begin();
  ui.request(b.id, 1, 2);
  assert.equal((await step()).status, "verified");
  p.shutdown();
  assert(!ui.active);
});
test("studio and trio defaults require no pilot insert, legacy seals can be inspected without mutating the user profile", async () => {
  const source = [
    {
      id: "track",
      instrument: "vital",
      inserts: ["Channel EQ", "Pilot Bridge"],
      midiID: 4,
      rackID: 6,
      bridgeID: 8,
    },
  ];
  assert.deepEqual(directProfile(source), [{ id: "track", instrument: "vital", inserts: ["Channel EQ"] }]);
  assert.equal(source[0].inserts.length, 2);
  for (const layout of ["trio", "studio"]) {
    const v = await template({ action: "blueprint", layout }, undefined, async () => ({
      status: "observed",
      instruments: [],
    }));
    assert(!JSON.stringify(v).match(/bridgeID|rackID|midiID|Pilot (Rack|Bridge|MIDI)/));
    assert.equal(v.profile.filter((x) => x.instrument === "vital").length > 0, true);
  }
});

test("two equal track labels need an identity. The updates stay on their own rows.", async () => {
  const { begin, p } = host();
  await begin();
  const ambiguous = await p.control({ action: "update", trackStatus: [{ name: "合成器", note: "不能猜测" }] });
  assert.deepEqual(ambiguous.unresolvedTrackNames, ["合成器"]);
  assert.equal(ambiguous.trackStatus.length, 3);
  assert(!ambiguous.trackStatus.some((t) => t.note === "不能猜测"));
  const fresh = await p.control({
    action: "update",
    trackStatus: [
      { name: "合成器", track: "t1", note: "第一个声部" },
      { name: "合成器", track: "t2", note: "第二个声部" },
    ],
  });
  assert.equal(fresh.trackStatus.length, 3);
  assert(!fresh.unresolvedTrackNames);
  assert.equal(fresh.trackStatus.find((t) => t.name === "3 · 合成器").note, "第二个声部");
});
test("saved edits mark their scope rather than claiming the live project changed", async () => {
  const { p, begin } = host();
  await begin();
  await p.around("score", { action: "inspect" }, async () => ({
    status: "observed",
    digest: "abc",
    tracks: [{ id: "track", name: "电钢琴" }],
  }));
  await p.around("score", { action: "commit" }, async () => ({
    status: "verified",
    digest: "abc",
    packageWritten: true,
    diff: { regions: [{ after: { track: "track" } }] },
  }));
  const s = await p.control({ action: "status" });
  assert.equal(s.evidence, "package");
  assert(s.trackStatus.find((t) => t.name === "电钢琴").note.includes("待载入"));
});
test("a version switch rebinds the new window and does not reuse another project's AU identity", async () => {
  const { p, world, ui, begin } = host();
  const b = await begin();
  const next = "p_123456789abcdef01234";
  await p.around("project", { project, action: "loadVersion" }, async () => {
    world.project = next;
    world.windows[0].document = "file:///Logic/Other.logicx";
    world.tracks = [{ name: "弦乐", track: "n", index: 1 }];
    return { status: "verified", project: next };
  });
  const s = await p.control({ action: "status" });
  assert.equal(s.project, next);
  assert.equal(s.trackStatus[0].name, "弦乐");
  assert.equal(s.trackStatus.length, 1);
  assert.equal(s.id, b.id);
  assert.equal(ui.opens, 2);
  p.shutdown();
});

test("a long project fits the window while MCP and an old AU receive bounded summaries", async () => {
  const f = host([unit], 512);
  for (const row of f.world.tracks) row.name = "🎹".repeat(51) + row.index;
  const initial = await f.begin();
  const full = f.ui.frames.at(-1);
  assert.equal(full.trackStatus.length, 512);
  assert.equal(new Set(full.trackStatus.map((t) => t.name)).size, 512);
  assert.equal(initial.trackStatus.length, 64);
  assert.equal(initial.moreTracks, 448);
  assert.equal(f.sent.at(-1).display.trackStatus.length + f.sent.at(-1).display.moreTracks, 512);
  await f.p.around("tracks", { project, action: "volume", track: "t511" }, async () => ({
    status: "verified",
  }));
  assert.equal(f.sent.at(-1).display.trackStatus[0].index, 512);
  assert.equal(f.ui.frames.at(-1).trackStatus[0].index, 512);
  await f.p.control({ action: "unbind" });
  assert.equal(f.ui.frames.at(-1).bridgeBound, false);
});
test("user dismissal survives version changes; a fresh job may show the panel again", async () => {
  for (const manual of [true, false]) {
    const { p, world, ui, begin } = host();
    await begin();
    if (manual) await p.control({ action: "hide" });
    else {
      ui.active = false;
      ui.status = { visible: false, reason: "dismissed" };
    }
    const next = "p_123456789abcdef01234";
    await p.around("project", { project, action: "loadVersion" }, async () => {
      world.project = next;
      world.windows[0].document = "file:///Logic/Other.logicx";
      return { status: "verified", project: next };
    });
    assert.equal(ui.opens, 1);
    assert(!ui.active);
    await p.control({ action: "finish" });
    await begin({ project: next });
    assert.equal(ui.opens, 2);
  }
});
test("track numbers follow verified rename and duplicate receipts without phantom rows", async () => {
  const { p, world, begin } = host();
  await begin();
  await p.control({ action: "update", trackStatus: [{ track: "t1", name: "合成器", note: "工作完成" }] });
  await p.around("tracks", { project, action: "rename", track: "t2", name: "合成贝斯" }, async () => {
    world.tracks = world.tracks.map((t, i) => ({ ...t, name: i === 2 ? "合成贝斯" : t.name, track: "r" + i }));
    return { status: "verified", previous: "合成器", track: { ...world.tracks[2] } };
  });
  const renamed = await p.control({ action: "status" });
  assert.equal(renamed.trackStatus.length, 3);
  assert.equal(renamed.trackStatus.find((t) => t.name === "合成器").note, "工作完成");
  assert.match(renamed.trackStatus.find((t) => t.name === "合成贝斯").note, /重命名/);
  await p.around("edit", { project, action: "apply", operation: "duplicateTrack", track: "r0" }, async () => {
    world.tracks.splice(1, 0, { ...world.tracks[0] });
    world.tracks = world.tracks.map((t, i) => ({ ...t, track: "u" + i, index: i + 1 }));
    return { status: "verified", result: { newTrackIndex: 2, newTrackName: "电钢琴" } };
  });
  const copied = await p.control({ action: "status" });
  assert.equal(copied.trackStatus.length, 4);
  assert.equal(copied.trackStatus.find((t) => t.index === 3).note, "工作完成");
  assert.match(copied.trackStatus.find((t) => t.index === 2).note, /复制轨道设置/);
  assert(!copied.trackStatus.some((t) => t.note.endsWith("处理中")));
});
