import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Workspace } from "../src/workspace.ts";
import { Progress } from "../src/progress.ts";
import { append, readJournal } from "../src/journal.ts";
import { fromRevision, suggestLinks, bindings, goals } from "../src/workspace-model.ts";
import { Engine, native } from "../src/engine.ts";
import { sha, stable } from "../src/local.ts";
import { connect } from "./client.mjs";
import { stage, wave } from "./studio-fixtures.mjs";

const parent = mkdtempSync(join(tmpdir(), "Logic Pilot sync "));
after(() => rmSync(parent, { recursive: true, force: true }));
const mac = { skip: process.platform !== "darwin" };
// An in-memory host implements only the allowed semantic commands. Unexpected
// requests (UI, MIDI, playback, history, opening a project) fail immediately.
function simulated() {
  const folder = mkdtempSync(join(parent, "client-"));
  const project = "p1",
    path = join(folder, "QA.logicx"),
    directory = join(folder, "events");
  mkdirSync(path);
  const tracks = ["Pad", "Bass", "Keys"].map((name, i) => ({
    name,
    track: "t" + i,
    selected: i === 0,
    volumeDb: -6,
    pan: 0,
    mute: false,
    solo: false,
  }));
  const regions = tracks.map((t, i) => ({
    track: t.track,
    region: "r" + i,
    name: t.name,
    kind: "audio",
    selected: t.selected,
    start: { bar: 1 },
    end: { bar: 5 },
  }));
  const live = {
    mode: "background",
    status: "observed",
    project,
    windowsAccessible: true,
    windows: [{ window: "w", arrange: true, main: true, edited: false, document: pathToFileURL(path).href }],
    arrangeWindow: "w",
    frontWindow: "w",
    active: false,
    hidden: false,
    temporaryProject: false,
    tracks,
    regions,
    transport: { play: false, record: false, tempo: 120, meter: "4/4", "position.bar": 1 },
    omittedTrackCount: 0,
    omittedRegionCount: 0,
  };
  const links = tracks.map((t, i) => ({ id: t.name.toLowerCase(), track: t.track, region: regions[i].region }));
  const writes = [];
  const flags = {};
  const key = () => sha(stable(regions.map((r) => [r.start, r.end])));
  const run = async (op, a, signal, guard) => {
    if (op === "snapshot") return structuredClone(live);
    if (op === "edit" && a.action === "inspect") return { status: "observed", layout: key(), ready: true };
    if (a.action === "preview" && ["edit", "batch"].includes(op))
      return { status: "observed", plan: sha(stable(a)), route: op };
    assert.equal(guard, true);
    assert.equal(a.project, live.project);
    writes.push([op, a.action]);
    if (op === "tracks" && a.action === "select") {
      for (const t of tracks) t.selected = t.track === a.track;
      for (const r of regions) r.selected = false;
    } else if (op === "regions" && a.action === "select") {
      for (const r of regions) r.selected = r.region === a.region;
    } else if (op === "batch" && a.action === "apply") {
      for (const t of a.changes) {
        const row = tracks.find((x) => x.track === t.track),
          f = t.field === "volume" ? "volumeDb" : "pan";
        assert.equal(row[f], t.expected);
        row[f] = t.target;
      }
    } else if (op === "edit" && ["apply", "restore"].includes(a.action)) {
      const clip = regions.find((r) => r.region === a.region);
      assert.ok(clip.selected);
      const before = key(),
        fromBar = clip.start.bar,
        toBar = clip.end.bar;
      if (a.action === "restore") {
        assert.equal(a.expectedLayout, before);
        clip.start = { bar: a.fromBar };
        clip.end = { bar: a.toBar };
        assert.equal(key(), a.resultLayout);
      } else if (a.operation === "moveToBar") {
        clip.start.bar = a.bar;
        clip.end.bar = a.bar + toBar - fromBar;
      } else if (a.operation === "trimStart") clip.start.bar = a.bar;
      else if (a.operation === "trimEnd") clip.end.bar = a.bar;
      else assert.fail("unexpected edit");
      const after = key();
      live.windows[0].edited = true;
      if (flags.throw) throw Error("interrupted");
      if (flags.takeover) {
        live.active = true;
        live.inputBusy = "text_editing";
      }
      if (flags.sideEffect) tracks[2].pan = 35;
      if (flags.playhead) live.transport["position.bar"] = 4;
      return {
        status: "verified",
        beforeLayout: before,
        afterLayout: after,
        _restore: {
          operation: a.operation === "moveToBar" ? "moveToPlayhead" : a.operation,
          fromBar,
          toBar,
          expectedLayout: after,
          resultLayout: before,
        },
      };
    } else assert.fail("unexpected " + op + "/" + a.action);
    live.windows[0].edited = true;
    return { status: "verified" };
  };
  const session = () => {
    const progress = new Progress(run),
      workspace = new Workspace(run, progress);
    return {
      progress,
      call: (action, a = {}) => workspace.call({ action, project: live.project, directory, ...a }),
    };
  };
  const { call } = session();
  const create = async (extra = {}) => {
    const r = await call("create", { links, title: "QA", total: 3, confirm: true, ...extra });
    assert.equal(r.status, "verified", r.message);
    return r;
  };
  return {
    project,
    folder,
    path,
    directory,
    live,
    tracks,
    regions,
    links,
    writes,
    flags,
    run,
    session,
    call,
    create,
  };
}
const move = (id = "pad", value = 7) => ({ id, field: "move", value });
const fader = (id = "bass", value = -4) => ({ id, field: "volumeDb", value });
async function perform(call, a, restore = false) {
  const preview = await call(restore ? "previewRestore" : "preview", a);
  assert.ok(preview.allowed && preview.plan, JSON.stringify(preview));
  const done = await call(restore ? "restore" : "apply", { ...a, plan: preview.plan, confirm: true });
  assert.equal(done.status, "verified", JSON.stringify(done));
  return done;
}
test("real paths, cross-connection milestones, targeted controls, selection return and inverse order", async () => {
  const f = simulated(),
    created = await f.create();
  const update = await f.call("update", { head: created.head, confirm: true, done: 1, note: "checked" });
  assert.equal(update.done, 1);
  const { call, progress } = f.session();
  const check = await call("check");
  assert.deepEqual(check.manualChanges, []);
  const job = await call("attach", { head: update.head, confirm: true });
  assert.equal(job.done, 1);
  assert.ok(job.recent.some((x) => x.action === "1/3 · checked" && x.result === "milestone"));
  assert.equal(job.editorBound, false);
  const changes = [
    fader(),
    { id: "keys", field: "pan", value: -24 },
    move(),
    { id: "bass", field: "trimEnd", value: 3 },
  ];
  const needs = await call("preview", { changes });
  assert.ok(needs.blockers.includes("single_selection_required"));
  const result = await perform(call, { changes, selectTargets: true });
  assert.equal(result.steps, 4);
  assert.ok(result.selectionRestored);
  assert.equal(f.tracks[1].volumeDb, -4);
  assert.equal(f.tracks[2].pan, -24);
  assert.equal(f.regions[0].start.bar, 7);
  assert.equal(f.regions[1].end.bar, 3);
  assert.ok(f.regions[0].selected);
  assert.equal((await progress.control({ action: "status" })).note.includes("Bass"), true);
  const next = f.session();
  await perform(next.call, { selectTargets: true }, true);
  assert.equal(f.tracks[1].volumeDb, -6);
  assert.equal(f.tracks[2].pan, 0);
  assert.equal(f.regions[0].start.bar, 1);
  assert.equal(f.regions[1].end.bar, 5);
  assert.ok(f.regions[0].selected && f.tracks[0].selected);
  assert.equal((await next.call("previewRestore")).status, "refused");
  const log = await next.call("history");
  assert.deepEqual(
    log.entries.map((row) => row.event),
    ["restore", "pending", "apply", "pending", "update", "create"],
  );
});
test("same-field conflict stops by default, explicit keepManual preserves it, another field can still change", async () => {
  const f = simulated();
  await f.create();
  f.tracks[1].volumeDb = -2;
  const a = { changes: [fader(), { id: "pad", field: "pan", value: 14 }] };
  const conflict = await f.call("preview", a);
  assert.equal(conflict.allowed, false);
  assert.equal(conflict.plan, undefined);
  assert.equal(conflict.conflicts[0].id, "bass");
  assert.equal((await f.call("apply", { ...a, plan: "fake", confirm: true })).status, "refused");
  assert.equal(f.writes.length, 0);
  const done = await perform(f.call, { ...a, keepManual: true });
  assert.deepEqual(done.kept, conflict.conflicts);
  assert.equal(f.tracks[1].volumeDb, -2);
  assert.equal(f.tracks[0].pan, 14);
  const review = await f.call("check");
  assert.equal(review.manualChanges[0].current, -2);
  f.tracks[2].pan = 6;
  assert.equal((await f.call("accept", { review: review.review, confirm: true })).status, "refused");
  const next = await f.call("check");
  assert.equal((await f.call("accept", { review: next.review, confirm: true })).status, "verified");
  assert.deepEqual((await f.call("check")).manualChanges, []);
});
test("stale previews, changed files and foreground edits cannot be automatically retargeted", async () => {
  const f = simulated();
  await f.create();
  const a = { changes: [move()] },
    preview = await f.call("preview", a);
  assert.ok(preview.plan);
  f.live.active = true;
  f.live.focus = { role: "AXGroup", description: "Tracks" };
  assert.equal((await f.call("preview", a)).plan, preview.plan);
  f.live.inputBusy = "pointer_down";
  assert.equal((await f.call("preview", a)).plan, undefined);
  delete f.live.inputBusy;
  f.live.active = false;
  f.live.transport.play = true;
  assert.ok((await f.call("preview", a)).blockers.includes("transport_busy"));
  f.live.transport.play = false;
  f.regions[1].start.bar = 2;
  assert.equal((await f.call("apply", { ...a, plan: preview.plan, confirm: true })).status, "refused");
  f.live.project = "new";
  assert.equal((await f.call("preview", a)).status, "refused");
  let review = await f.call("check");
  assert.equal(review.newSession, true);
  await f.call("accept", { review: review.review, confirm: true });
  assert.ok((await f.call("preview", a)).plan);
  renameSync(f.path, f.path + ".backup");
  mkdirSync(f.path);
  assert.equal((await f.call("check")).status, "refused");
  assert.equal(f.writes.length, 0);
});
test("lost responses and concurrent user edits leave a recoverable journal, never a retried command", async () => {
  for (const reason of ["throw", "takeover", "sideEffect", "playhead"]) {
    const f = simulated();
    await f.create();
    const a = { changes: [move(), move("bass", 10)], selectTargets: true };
    const p = await f.call("preview", a);
    f.flags[reason] = true;
    const r = await f.call("apply", { ...a, plan: p.plan, confirm: true });
    assert.equal(r.status, "partial", JSON.stringify(r));
    assert.equal(r.retryWithoutInspection, false);
    assert.equal(f.writes.length, 1);
    f.live.active = false;
    delete f.live.inputBusy;
    const { call } = f.session();
    const inspection = await call("check");
    assert.equal(inspection.needsReview, true);
    assert.deepEqual(
      inspection.recovery.items.map((t) => t.state),
      ["target", "original"],
    );
    assert.equal((await call("preview", a)).status, "refused");
    assert.equal((await call("accept", { review: inspection.review, confirm: true })).status, "verified");
    assert.equal(f.writes.length, 1);
    assert.equal((await call("status")).needsReview, false);
  }
});

test("pending records survive process loss and contention permits only one client to dispatch", async () => {
  const f = simulated();
  const head = await f.create();
  const args = { changes: [move()] },
    preview = await f.call("preview", args);
  const apply = { ...args, confirm: true, plan: preview.plan };
  const results = await Promise.all([f.call("apply", apply), f.session().call("apply", apply)]);
  assert.equal(results.filter((r) => r.status === "verified").length, 1);
  assert.equal(f.writes.length, 1);
  const last = (await readJournal(f.directory)).at(-1);
  await append(f.directory, last, "pending", {
    ...last.data,
    pending: { operation: "apply", steps: [], owner: process.pid },
  });
  const check = await f.call("check");
  assert.equal(check.inProgress, true);
  assert.equal((await f.call("accept", { review: check.review, confirm: true })).status, "refused");
  assert.equal((await f.call("update", { head: head.head, done: 2, confirm: true })).status, "refused");
  assert.equal((await f.call("status")).needsReview, true);
});
test("tampered history, stale prerequisites, duplicate targets and symlink records are blocked", async () => {
  const f = simulated();
  await f.create();
  const log = join(f.directory, "000001.json");
  const bytes = readFileSync(log),
    record = JSON.parse(bytes);
  record.data.done = 3;
  writeFileSync(log, JSON.stringify(record));
  assert.equal((await f.call("history")).status, "refused");
  writeFileSync(log, bytes);
  symlinkSync(log, join(f.directory, "000002.json"));
  assert.equal((await f.call("status")).status, "refused");
  assert.throws(() => bindings(f.live, [f.links[0], f.links[0]]));
  f.tracks[2].name = f.tracks[0].name;
  assert.throws(() => bindings(f.live, [f.links[0]]));
});
test("manual rename requires reviewed replacement, rebind never edits a track", async () => {
  const f = simulated();
  await f.create();
  f.tracks[1].name = "Renamed";
  const check = await f.call("check");
  assert.equal(check.requiresRelink, true);
  assert.equal(check.unresolved[0].id, "bass");
  const preview = await f.call("previewLinks", { links: f.links });
  assert.equal(preview.before[1].name, "Bass");
  assert.equal(preview.after[1].name, "Renamed");
  assert.equal(
    (await f.call("relink", { links: f.links.slice(0, 1), plan: preview.plan, confirm: true })).status,
    "refused",
  );
  assert.equal(
    (await f.call("relink", { links: f.links, plan: preview.plan, confirm: true })).status,
    "verified",
  );
  assert.deepEqual((await f.call("check")).manualChanges, []);
  assert.equal(f.writes.length, 0);
});
test("real sync and child revisions produce whole-bar edits, unsupported splits stay intact", mac, async () => {
  const f = simulated();
  const client = await connect();
  try {
    const path = wave(f.folder, "silent", 8, () => 0);
    const source = await stage(client, f.folder, [{ name: "Pad", path }], "Original");
    const revise = async (name, edits, curves) => {
      const spec = { directory: join(f.folder, name), source, edits, curves, bpm: 120 };
      const p = await client.call("arrange", { action: "preview", ...spec });
      assert.ok(p.plan, p.message);
      const result = await client.call("arrange", { ...spec, action: "commit", plan: p.plan, confirm: true });
      assert.equal(result.status, "verified", result.message);
      return result.directory;
    };
    const target = await revise("Next", [{ op: "move", clip: "c1", atBeat: 24 }]);
    const split = await revise("Split", [{ op: "split", clip: "c1", newId: "tail", atBeat: 8 }]);
    const curve = await revise("Curve", undefined, [
      { track: 1, parameter: "volume", points: [{ beat: 0, value: -7 }] },
    ]);
    const fractional = await revise("Partial", [{ op: "move", clip: "c1", atBeat: 3 }]);
    const suggestion = await f.call("suggest", { source });
    assert.ok(suggestion.complete);
    assert.equal(suggestion.links.length, 1);
    const started = await f.create({ source, links: suggestion.links });
    for (const folder of [curve, split, fractional]) {
      const p = await f.call("preview", { target: folder });
      assert.ok(!p.allowed && !p.plan);
      assert.ok(!p.proposed?.length);
    }
    assert.equal(f.writes.length, 0);
    const result = await perform(f.call, { target });
    assert.equal(f.regions[0].start.bar, 7);
    assert.notEqual(result.source.plan, started.source.plan);
    assert.equal((await f.call("preview", { target })).status, "refused");
    const restored = await perform(f.session().call, {}, true);
    assert.equal(f.regions[0].start.bar, 1);
    assert.equal(restored.source.plan, started.source.plan);
    writeFileSync(join(target, "Audio", "01 Pad.wav"), Buffer.from("changed"));
    assert.equal((await f.call("preview", { target })).status, "refused");
  } finally {
    await client.close();
  }
});
test(
  "setup by profile carries exact fader values but never guesses the plug-in from a label",
  mac,
  async () => {
    const f = simulated();
    const other = join(f.folder, "Sample.logicx");
    mkdirSync(join(other, "Alternatives", "000"), { recursive: true });
    writeFileSync(join(other, "Alternatives", "000", "ProjectData"), "track info");
    const c = await connect();
    try {
      const template = join(f.folder, "Template");
      const a = {
        source: other,
        diskSnapshot: (await native("template", { action: "inspect", source: other })).digest,
        directory: template,
        name: "Reference",
        profile: [{ id: "bass", name: "Bass", pan: -4, volumeDb: -12, instrument: "vital" }],
      };
      const p = await c.call("template", { ...a, action: "preview" });
      assert.ok(p.plan);
      const t = await c.call("template", { ...a, action: "capture", plan: p.plan, confirm: true });
      assert.equal(t.status, "verified");
      const run = async (op, a, ...rest) =>
        op === "template"
          ? c
              .call("template", { action: "inspect", source: template })
              .then((r) => ({ status: r.status, ...r.manifest.package }))
          : f.run(op, a, ...rest);
      const w = new Workspace(run);
      const call = (action, args = {}) =>
        w.call({ action, directory: f.directory, project: f.project, ...args });
      assert.equal((await call("create", { template, confirm: true })).status, "verified");
      const done = await perform(call, { useProfile: true });
      assert.equal(done.steps, 2);
      assert.equal(f.tracks[1].pan, -4);
      assert.equal(f.tracks[1].volumeDb, -12);
      assert.deepEqual(f.writes, [["batch", "apply"]]);
      await perform(call, {}, true);
      assert.equal(f.tracks[1].pan, 0);
      assert.equal(f.tracks[1].volumeDb, -6);
    } finally {
      await c.close();
    }
  },
);
test("MCP and CLI read-only guards reject all journal writes and attachments", async () => {
  const client = new Engine(true);
  for (const action of ["create", "accept", "attach", "update", "apply", "restore", "relink"]) {
    const args = { project: "p", directory: "/tmp/workspace", action, confirm: true };
    if (action === "create" || action === "relink") args.links = [{ id: "x", track: "t" }];
    if (action === "apply") args.changes = [move()];
    if (action === "apply" || action === "restore" || action === "relink") args.plan = "fake";
    if (action === "attach" || action === "update") args.head = "revision";
    if (action === "update") args.done = 1;
    if (action === "accept") args.review = "review";
    const r = await client.call("logic_workspace", args);
    assert.equal(r.code, "read_only", JSON.stringify(r));
    assert.deepEqual(r.dispatched, []);
  }
});
test("overlap on an unrelated source clip blocks even the earlier channel changes", async () => {
  const f = simulated();
  f.regions.push({
    ...f.regions[0],
    region: "other",
    name: "Keep",
    selected: false,
    start: { bar: 8 },
    end: { bar: 10 },
  });
  await f.create();
  const result = await f.call("preview", { changes: [fader(), move()] });
  assert.ok(result.blockers.includes("possible_overlap/pad"));
  assert.equal(result.plan, undefined);
  assert.equal(f.writes.length, 0);
});
test("a source revision cannot silently move an independently trimmed region", async () => {
  const f = simulated();
  const p = { name: "Test", rate: 48000, tracks: [{ name: "Pad", frames: 384000, sha256: "same" }] };
  const target = {
    ...p,
    layout: {
      bpm: 120,
      previous: "plan",
      clips: [{ id: "c1", track: 1, source: 0, at: 384000, frames: 384000 }],
      lanes: [],
    },
  };
  const live = { ...f.live, tempo: 120, meter: "4/4" };
  const links = bindings(live, [{ ...f.links[0], sourceClip: "c1" }]);
  const diff = fromRevision(p, "plan", target, live, links, [{ id: "pad", from: 1, to: 3 }]);
  assert.equal(diff.deferred[0].reason, "baseline_differs_from_source_relink");
  assert.deepEqual(diff.changes, []);
});
test(
  "Mapped structure revisions require an exact native preview and only relink after both intervals verify",
  mac,
  async () => {
    const c = await connect();
    try {
      for (const op of ["split", "duplicate", "interrupt"]) {
        const f = simulated(),
          split = op !== "duplicate";
        const source = await stage(
          c,
          f.folder,
          [{ name: "Pad", path: wave(f.folder, "empty", 8, () => 0) }],
          "First",
        );
        const spec = {
          directory: join(f.folder, "Second"),
          source,
          bpm: 120,
          edits: [{ op: split ? "split" : "duplicate", clip: "c1", newId: "tail", atBeat: split ? 8 : 16 }],
        };
        const preview = await c.call("arrange", { action: "preview", ...spec });
        assert.ok(preview.plan, JSON.stringify(preview));
        const child = await c.call("arrange", { ...spec, action: "commit", confirm: true, plan: preview.plan });
        const suggestion = await f.call("suggest", { source });
        await f.create({ source, links: suggestion.links });
        let writes = 0,
          positionOK = false;
        const run = async (name, a, signal, guard) => {
          if (name !== "edit") return f.run(name, a, signal, guard);
          assert.equal(guard, true);
          assert.equal(a.route, "assignment");
          assert.equal(a.operation, split ? "split" : "duplicate");
          if (a.action === "preview") {
            const at = positionOK ? (split ? 8 : 16) : 4;
            return {
              status: "observed",
              plan: "p",
              expected: [
                { name: "Pad", kind: "audio", from: 0, to: at },
                { name: "Pad", kind: "audio", from: at, to: split ? 16 : 32 },
              ],
            };
          }
          writes++;
          assert.equal(a.action, "apply");
          assert.equal(a.plan, "p");
          assert.equal(a.confirm, true);
          if (op === "interrupt") return { status: "unverified" };
          const first = f.regions[0];
          first.end.bar = split ? 3 : 5;
          f.regions.push({
            ...first,
            region: "r4",
            start: { bar: first.end.bar },
            end: { bar: split ? 5 : 9 },
            selected: false,
          });
          return {
            status: "verified",
            changed: true,
            historyGuard: { expectedLayout: "b", resultLayout: "a" },
          };
        };
        const args = {
          project: f.project,
          directory: f.directory,
          target: child.directory,
          structure: {
            id: suggestion.links[0].id,
            newId: "second",
            operation: split ? "split" : "duplicate",
            binding: "b",
            destination: "d",
            learned: true,
            expectedTitle: "confirmed",
            allowSplit: split,
          },
        };
        const session = new Workspace(run);
        const call = (action, extra = {}) => session.call({ action, ...args, ...extra });
        assert.equal((await call("preview")).status, "refused");
        positionOK = true;
        const p = await call("preview");
        assert.ok(p.plan, p.message);
        assert.equal((await call("apply", { plan: "old", confirm: true })).status, "refused");
        assert.equal(writes, 0);
        const result = await call("apply", { plan: p.plan, confirm: true });
        assert.equal(writes, 1);
        if (op === "interrupt") {
          assert.equal(result.status, "partial");
          assert.ok((await f.call("check")).recovery.requiresRelink);
          assert.equal((await call("apply", { plan: p.plan, confirm: true })).status, "refused");
          assert.equal(writes, 1);
          continue;
        }
        assert.equal(result.status, "verified", JSON.stringify(result));
        assert.equal(result.links[1].sourceClip, "tail");
        assert.deepEqual(
          result.links.map((x) => x.bounds),
          p.intervals,
        );
        assert.deepEqual((await f.call("check")).manualChanges, []);
        assert.equal((await f.call("preview", { changes: [move("second", 11)] })).status, "refused");
        assert.equal((await call("apply", { plan: p.plan, confirm: true })).status, "refused");
        assert.equal(writes, 1);
      }
    } finally {
      await c.close();
    }
  },
);
