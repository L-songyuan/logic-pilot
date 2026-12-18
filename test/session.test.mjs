import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { Engine } from "../src/engine.ts";
import { Details, Tickets } from "../src/compact.ts";
import { Sessions } from "../src/session.ts";
import { note, saveFixture } from "./score-fixtures.mjs";
import { connect } from "./client.mjs";
const root = mkdtempSync(join(tmpdir(), "Pilot sessions "));
after(() => rmSync(root, { recursive: true, force: true }));
const mac = { skip: process.platform !== "darwin" };
function output(id, region = "m24") {
  return {
    directory: join(root, id),
    name: "改动",
    diskOnly: true,
    edits: [{ op: "append", region, events: [note(900, 66)] }],
  };
}
test("immutable, expiring one-use plans, bounded paged receipts, no media or prototype traversal", async () => {
  const t = new Tickets("q", 40, 80);
  const a = { source: "test" },
    k = t.put(a);
  a.source = "later";
  assert.equal(t.get(k, true).source, "test");
  assert.throws(() => t.get(k));
  const doomed = t.put(a);
  await delay(60);
  assert.throws(() => t.get(doomed));
  assert.throws(() => t.put({ body: "x".repeat(81) }));
  const d = new Details(),
    ref = d.hold({ arr: [42, 8, 9], _image: "secret", _audio: "secret", _clips: ["secret"] });
  assert.deepEqual(d.read({ ref }).data, { arr: [42, 8, 9] });
  assert.equal(d.read({ ref, path: ["constructor"] }).status, "refused");
  assert.deepEqual(d.read({ ref, path: ["arr"], offset: 1, limit: 1 }).data, [8]);
  assert.equal(new Details().read({ ref }).status, "refused");
});
test(
  "score brief plans are connection-bound, reject overrides, recheck changed inputs and refuse replay",
  mac,
  async () => {
    const e = new Engine(),
      source = saveFixture(join(root, "brief"));
    const call = (a) => e.call("logic_score", a);
    const expectedDigest = (await call({ action: "inspect", source })).digest;
    const request = { ...output("brief-out"), action: "preview", source, expectedDigest, reply: "brief" };
    const p = await call(request);
    assert.match(p.plan, /^q_/);
    const commit = { action: "commit", plan: p.plan, confirm: true };
    assert.equal((await new Engine().call("logic_score", commit)).status, "refused");
    assert.equal((await call({ ...commit, name: "wrong" })).status, "refused");
    assert.equal(
      (await e.call("logic_session", { action: "detail", ref: p.ref, path: ["diff", "regions"] })).total,
      1,
    );
    const result = await call(commit);
    assert.equal(result.status, "verified", JSON.stringify(result));
    assert(!result.inLogic && !result.savedByLogic && !result.audioVerified);
    assert.equal((await call(commit)).status, "refused");
    const p2 = await call({ ...request, ...output("stale") });
    writeFileSync(join(source, "manual"), "user");
    assert.equal((await call({ ...commit, plan: p2.plan })).status, "refused");
    assert(!existsSync(join(root, "stale")));
  },
);
test(
  "disk session short IDs, nested policy, native write, replay protection, checkpoint, resume, and manual change detection",
  mac,
  async () => {
    const source = saveFixture(join(root, "disk")),
      e = new Engine();
    const call = (a) => e.call("logic_session", a);
    const opened = await call({ action: "open", source, events: true });
    assert.equal(opened.status, "observed", JSON.stringify(opened));
    const { session, revision } = opened,
      ctx = { session, revision };
    const region = opened.objects.find((t) => t.kind === "midi").id;
    const page = await call({ ...ctx, action: "page", section: "events", within: region, limit: 1 });
    assert.equal(page.items[0].pitch, 60);
    assert.equal(page.items[0].region, region);
    assert.equal(page.cached, true);
    const directory = join(root, "journal");
    const ck = await call({ ...ctx, directory, action: "checkpoint", confirm: true });
    assert.equal(ck.status, "verified");
    const r = await call({
      ...ctx,
      action: "read",
      steps: [{ tool: "score", args: { action: "events", region } }],
    });
    assert.equal(r.results[0].noteRows[0][1], 60);
    for (const s of [
      { tool: "score", args: { ...output("fake"), action: "commit" } },
      { tool: "score", args: { action: "inspect", source: "/new.logicx" } },
      { tool: "session", args: { action: "close" } },
    ])
      assert.equal((await call({ ...ctx, action: "read", steps: [s] })).status, "refused");
    const req = { ...ctx, action: "preview", steps: [{ tool: "score", args: output("disk-out", region) }] };
    assert.equal(
      (await call({ ...req, steps: [{ tool: "score", args: output("fake", "@r5555") }] })).status,
      "refused",
    );
    const p = await call(req);
    assert.equal(p.status, "observed", JSON.stringify(p));
    const commit = { session, action: "commit", plan: p.plan, confirm: true };
    assert.equal((await call({ ...commit, steps: req.steps })).status, "refused");
    const out = await call(commit);
    assert.equal(out.status, "verified", JSON.stringify(out));
    assert.equal((await call(commit)).status, "refused");
    const saved = out.completed[0];
    assert.equal(saved.inLogic, false);
    assert.equal(
      (await e.call("logic_score", { source: saved.output, action: "events", region: "m24" })).events.length,
      2,
    );
    const p2 = await call({ ...req, steps: [{ tool: "score", args: output("stale2", region) }] });
    const projectData = "Alternatives/000/ProjectData";
    writeFileSync(join(source, projectData), readFileSync(join(saved.output, projectData)));
    assert.equal((await call({ ...commit, plan: p2.plan })).code, "session_conflict");
    assert(!existsSync(join(root, "stale2")));
    const delta = await call({ action: "delta", ...ctx });
    assert(delta.changes.some((r) => r.added?.pitch === 66));
    const restart = new Engine();
    const resumed = await restart.call("logic_session", { action: "resume", directory });
    assert.equal(resumed.history.last, "verified");
    assert(resumed.history.changed && !resumed.history.replay);
    assert.equal((await call({ session, action: "close" })).closed, true);
    assert.equal((await call({ ...ctx, action: "delta" })).status, "refused");
    writeFileSync(join(directory, "000002.json"), "{}");
    assert.equal((await restart.call("logic_session", { action: "resume", directory })).status, "refused");
  },
);
test(
  "SDK session subscription notifies without consuming the delta; read-only cannot stage a write",
  mac,
  async () => {
    const source = saveFixture(join(root, "watch"));
    const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1" } });
    try {
      const opened = await c.call("session", { action: "open", source });
      const { session, revision, resource: uri } = opened;
      assert.equal(
        (await c.call("session", { action: "commit", session, confirm: true, plan: "bad" })).code,
        "read_only",
      );
      assert.equal(
        (
          await c.call("session", {
            action: "checkpoint",
            session,
            confirm: true,
            revision,
            directory: join(root, "no"),
          })
        ).code,
        "read_only",
      );
      await assert.rejects(c.client.subscribeResource({ uri: "logicpilot://session/s_fabricated" }));
      let done;
      const update = new Promise((resolve) => {
        done = resolve;
      });
      c.client.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => done(n.params.uri));
      await c.client.subscribeResource({ uri });
      writeFileSync(join(source, "manual"), "new");
      assert.equal(await Promise.race([update, delay(8000, false, { ref: false })]), uri);
      const r = await c.client.readResource({ uri });
      const data = JSON.parse(r.contents[0].text);
      assert.equal(data.changed, 1);
      assert.notEqual(data.revision, revision);
      assert.equal((await c.call("session", { session, action: "delta" })).changed, 0);
      await c.client.unsubscribeResource({ uri });
    } finally {
      await c.close();
    }
  },
);

function host() {
  const data = {
    status: "observed",
    mode: "background",
    active: false,
    project: "p_test",
    pid: 55,
    windows: [{ arrange: true, document: "file:///tmp/SessionDemo.logicx", edited: false, window: "w_test" }],
    tracks: [{ track: "t", name: "钢琴", index: 1, pan: 0, solo: false, mute: false, power: true, arm: false }],
    regions: [],
    mixer: [
      { strip: "st", name: "钢琴", activeSlots: [{ slot: "fx", label: "EQ", occupied: true, bypass: false }] },
    ],
    transport: { play: false, record: false, tempo: 120, metronome: false },
  };
  const writes = [];
  const sim = { data, writes, reject: "", drift: false };
  const driver = async (op, a) => {
    if (op === "snapshot") return structuredClone(data);
    if (op === "batch" && a.action === "preview") {
      return {
        status: "observed",
        plan: "batch_" + data.tracks[0].pan,
        changes: a.changes.map((v) => ({ ...v, before: data.tracks[0][v.field], name: data.tracks[0].name })),
      };
    }
    assert.equal(a.confirm, true);
    writes.push(op);
    if (sim.reject === op) return { status: "refused", code: "changed", dispatched: [] };
    if (op === "batch") {
      assert.equal(a.plan, "batch_" + data.tracks[0].pan);
      data.tracks[0].pan = a.changes[0].target;
      if (sim.drift) data.tracks[0].name = "手工改动";
    } else if (op === "transport") data.transport[a.action] = a.enabled;
    else if (op === "mixer") data.mixer[0].activeSlots[0].bypass = a.enabled;
    else if (op === "tracks") data.tracks[0][a.action] = a.enabled;
    else throw Error("unexpected dispatch " + op);
    return { status: "verified", evidence: "readback" };
  };
  return { ...{ sim }, s: new Sessions(driver), restart: () => new Sessions(driver) };
}
const steps = [
  { tool: "tracks", args: { action: "pan", track: "@t1", value: -2 } },
  { tool: "mixer", args: { action: "bypass", strip: "@s1", slot: "fx", enabled: true } },
  { tool: "transport", args: { action: "metronome", enabled: true } },
  {
    tool: "tracks",
    args: { action: "power", track: "@t1", expectedName: "钢琴", expectedEnabled: true, enabled: false },
  },
];
const live = { action: "open", project: "p_test", mixer: true };
test("live mixed guard preflights every step before dispatch, verifies changes and offers a reversible list", async () => {
  const { s, sim } = host();
  const { session, revision } = await s.run(live);
  const req = { action: "preview", session, revision, steps };
  const bad = await s.run({
    ...req,
    steps: [...steps, { tool: "transport", args: { action: "play", allowSound: true } }],
  });
  assert.equal(bad.status, "refused");
  assert.equal(sim.writes.length, 0);
  const p = await s.run(req);
  assert.equal(p.status, "observed", p.message);
  assert.equal(sim.writes.length, 0);
  const w = await s.run({ session, action: "commit", plan: p.plan, confirm: true });
  assert.equal(w.status, "verified", JSON.stringify(w));
  assert.deepEqual(sim.writes, ["batch", "mixer", "transport", "tracks"]);
  assert.equal(w.restore.length, 4);
  const q = await s.run({ ...req, revision: w.revision, steps: w.restore });
  const done = await s.run({ session, action: "commit", plan: q.plan, confirm: true });
  assert.equal(done.status, "verified", JSON.stringify(done));
  assert.equal(done.revision, revision);
});
test("triggering a second client's edit invalidates tickets and notifies only once until acknowledged", async () => {
  const { s, sim } = host();
  const { session, revision } = await s.run(live);
  const ticket = await s.run({ session, revision, action: "preview", steps });
  sim.data.tracks[0].pan = 9;
  assert(await s.poll(session));
  assert(!(await s.poll(session)));
  const w = await s.run({ session, action: "commit", confirm: true, plan: ticket.plan });
  assert.equal(w.code, "session_conflict");
  assert.equal(sim.writes.length, 0);
  const r = await s.run({ session, revision, action: "delta" });
  assert.deepEqual(r.changes, [{ id: "@t1", set: { pan: 9 } }]);
  sim.data.active = true;
  assert.equal(await s.poll(session), false);
  sim.data.inputBusy = "text_editing";
  assert.equal((await s.run({ session, revision: r.revision, action: "preview", steps })).status, "refused");
});
test("passive foreground transitions keep a ticket valid, actual gestures do not", async () => {
  const { s, sim } = host();
  const { session, revision } = await s.run(live);
  const prepared = await s.run({ session, revision, action: "preview", steps });
  sim.data.active = true;
  const result = await s.run({ session, action: "commit", plan: prepared.plan, confirm: true });
  assert.equal(result.status, "verified", JSON.stringify(result));
  assert.deepEqual(sim.writes, ["batch", "mixer", "transport", "tracks"]);
  const undo = await s.run({ session, revision: result.revision, action: "preview", steps: result.restore });
  assert.equal(undo.status, "observed");
  sim.data.inputBusy = "pointer_down";
  assert.equal((await s.run({ session, action: "commit", plan: undo.plan, confirm: true })).status, "refused");
  assert.equal(sim.writes.length, 4);
});
test("partial work and interrupted intents require inspection; no replay on restart", async () => {
  const { s, sim, restart } = host(),
    directory = join(root, "live-check");
  const { session, revision } = await s.run(live);
  await s.run({ action: "checkpoint", directory, session, revision, confirm: true });
  const p = await s.run({ action: "preview", session, revision, steps });
  sim.reject = "mixer";
  const w = await s.run({ action: "commit", session, confirm: true, plan: p.plan });
  assert.equal(w.status, "partial");
  assert.equal(w.completed.length, 1);
  assert.equal(w.failedStep, 2);
  assert.deepEqual(sim.writes, ["batch", "mixer"]);
  const re = restart(),
    a = await re.run({ action: "resume", directory, project: live.project });
  assert.equal(a.history.reviewRequired, true);
  assert.equal(a.history.replay, false);
  const b = await re.run({ action: "preview", session: a.session, revision: a.revision, steps: w.recovery });
  assert.equal(b.status, "refused");
  assert.deepEqual(sim.writes, ["batch", "mixer"]);
  const g = host(),
    t = await g.s.run(live);
  g.sim.drift = true;
  const v = await g.s.run({ action: "preview", session: t.session, revision: t.revision, steps });
  const z = await g.s.run({ action: "commit", session: t.session, confirm: true, plan: v.plan });
  assert.equal(z.status, "partial");
  assert.deepEqual(g.sim.writes, ["batch"]);
});
test("solo pulsing does not invalidate the cursor or authorize writing a masked value", async () => {
  const { s, sim } = host();
  sim.data.tracks.push({ track: "b", name: "合成器", solo: true });
  const { session, revision } = await s.run(live);
  sim.data.tracks[0].mute = true;
  assert.equal((await s.run({ action: "delta", session, revision })).changed, 0);
  const res = await s.run({
    action: "preview",
    session,
    revision,
    steps: [{ tool: "tracks", args: { track: "@t1", action: "mute", enabled: false } }],
  });
  assert.equal(res.status, "refused");
  assert.equal(sim.writes.length, 0);
});
test("document switches refuse dirty projects even with a claimed target; partially verified saves cannot be replayed", async () => {
  const { s, sim } = host();
  sim.data.windows[0].edited = true;
  const { session, revision } = await s.run(live);
  const fail = await s.run({
    action: "preview",
    session,
    revision,
    steps: [
      {
        tool: "project",
        args: {
          action: "loadVersion",
          allowSwitch: true,
          path: "/other.logicx",
          expectedDigest: "f".repeat(64),
        },
      },
    ],
  });
  assert.equal(fail.status, "refused");
  assert.equal(sim.writes.length, 0);
});
