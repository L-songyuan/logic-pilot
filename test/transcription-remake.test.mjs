// A simulated host drives the real retained-take and scoring code. No session,
// transport, recording or project operation is sent to the native bridge.
// Optional offline DSP cross-check: point LOGIC_PILOT_TEST_AUDIO_BRIDGE to an
// isolated build. Only compare and preview receive generated local WAV files.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Hearing } from "../src/hearing.ts";
import { sha } from "../src/local.ts";
import { projectModel } from "../src/score-format.ts";
import { TranscriptionLoop } from "../src/transcription.ts";
import { comparePassage } from "../src/transcription-media.ts";
import { validate } from "../src/catalog.ts";
import { saveFixture } from "./score-fixtures.mjs";
import { wave } from "./studio-fixtures.mjs";

const rate = 16000;
const project = "p_" + "e".repeat(20);
const sections = [
  { id: "first", fromTick: 0, toTick: 1920, referenceStart: 0, seconds: 1, weight: 1 },
  { id: "second", fromTick: 1920, toTick: 3840, referenceStart: 1, seconds: 1, weight: 1 },
];
const nativeAudio = process.env.LOGIC_PILOT_TEST_AUDIO_BRIDGE;
const dimensions = ["timbre", "dynamics", "bass", "space", "master"];
const gainDb = 20 * Math.log10(0.5);
function rms(bytes) {
  let sum = 0;
  for (let i = 44; i < bytes.length; i += 2) sum += bytes.readInt16LE(i) ** 2;
  return Math.sqrt(sum / ((bytes.length - 44) / 2));
}
function wavPart(file, start, seconds) {
  const data = readFileSync(file);
  const hz = data.readUInt32LE(24);
  const first = 44 + 4 * Math.round(start * hz),
    frames = Math.round(seconds * hz);
  const part = Buffer.concat([data.subarray(0, 44), data.subarray(first, first + frames * 4)]);
  assert.equal(part.length, 44 + frames * 4);
  part.writeUInt32LE(part.length - 8, 4);
  part.writeUInt32LE(part.length - 44, 40);
  return part;
}
function offlineDSP(root, op, args) {
  const compare = op === "transcriptionAudio" && args.action === "compare";
  const listen = op === "listen" && args.action === "preview";
  assert(compare || listen, "Unapproved native operation");
  const files = compare ? [args.referencePath, args.candidatePath] : args.clips.map((c) => c.path);
  for (const file of files) assert(realpathSync(file).startsWith(root + sep));
  if (nativeAudio) {
    return JSON.parse(
      childProcess.execFileSync(nativeAudio, [], {
        input: JSON.stringify({ op, args }),
        maxBuffer: 14 * 1024 * 1024,
        timeout: 20000,
      }),
    );
  }
  // Deterministic model of the two DSP responses for normal offline CI.
  if (compare) {
    const left = wavPart(files[0], args.referenceStart, args.seconds);
    const right = wavPart(files[1], args.candidateStart, args.seconds);
    const a = rms(left);
    const b = rms(right);
    const levelDeltaDb = 20 * Math.log10(b / a) - args.candidateGainDb;
    return {
      status: "observed",
      metrics: Object.fromEntries(dimensions.map((k) => [k, { score: 98, confidence: 0.9 }])),
      inputs: { referenceRate: left.readUInt32LE(24), candidateRate: right.readUInt32LE(24) },
      measurements: { levelDeltaDb },
      alignment: { accepted: true, offsetMs: 0 },
      issues: [],
    };
  }
  const bytes = args.clips.map((c) => wavPart(c.path, c.start, args.seconds));
  for (const b of bytes) {
    const gain = 3500 / rms(b);
    for (let i = 44; i < b.length; i += 2) b.writeInt16LE(Math.round(b.readInt16LE(i) * gain), i);
  }
  return {
    status: "observed",
    matched: true,
    spreadLU: 0,
    audioCount: 2,
    seconds: args.seconds,
    clips: bytes.map((b) => ({ frames: (b.length - 44) / 4, sampleRate: b.readUInt32LE(24), sha256: sha(b) })),
    _clips: bytes.map((b) => b.toString("base64")),
  };
}
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "remake-test-")));
  const tmp = process.env.TMPDIR;
  process.env.TMPDIR = root;
  t.after(() => {
    if (tmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmp;
    rmSync(root, { recursive: true, force: true });
  });
  const path = saveFixture(root),
    data = readFileSync(join(path, "Alternatives/000/ProjectData"));
  const live = { m: projectModel(data), path, project, pid: 72, core: sha(data) };
  const body = (time, ch) =>
    0.21 * Math.sin(2 * Math.PI * (time < 1 ? 82 : 124) * time) +
    0.14 * Math.sin(2 * Math.PI * (ch ? 660 : 440) * time);
  const referencePath = wave(root, "reference", 2, body, { rate });
  const candidate = wave(
    root,
    "synthetic",
    2,
    (time, ch) => 0.5 * body(time, ch) + 0.002 * Math.sin(2 * Math.PI * 330 * time),
    { rate },
  );
  const bytes = readFileSync(candidate);
  const ref = { referencePath, referenceDigest: sha(readFileSync(referencePath)), alignmentMs: 40 };
  const calls = [],
    files = [];
  const host = { edited: false, payload: sha("version"), preview: undefined };
  function driver(op, args) {
    calls.push({ op, ...args });
    if (op === "template" && args.action === "inspect") {
      assert.equal(args.source, path);
      return {
        status: "observed",
        digest: host.payload,
        payloadDigest: host.payload,
        autosaveState: "none",
        projectDataSHA256: live.core,
      };
    }
    if (op === "snapshot") {
      assert.equal(args.project, project);
      return {
        status: "observed",
        project,
        pid: live.pid,
        temporaryProject: false,
        windows: [{ arrange: true, document: pathToFileURL(path).href, edited: host.edited }],
        tracks: [{ name: "Keys", track: "t", index: 1 }],
        regions: [{ name: "Seed", track: "t", region: "r", kind: "midi", start: { bar: 1 } }],
      };
    }
    if (op === "transcriptionAudio") files.push(args.candidatePath);
    const response = offlineDSP(root, op, args);
    if (op === "listen") host.preview = response;
    return response;
  }
  let metadata;
  const h = new Hearing(async (op, args) => {
    assert.equal(op, "hear");
    assert(["status", "audition"].includes(args.action));
    if (args.action === "status") return { ...metadata, status: "observed" };
    return {
      ...metadata,
      status: "verified",
      method: "audition",
      source: host.source ?? "logic_process_output",
      closed: true,
      clockChecks: 10,
      capturedBlocks: 100,
      playheadRestored: true,
      transportTouched: true,
      requestedMuteDuringTap: true,
      sampleRate: rate,
      channels: 2,
      frames: 2 * rate,
      firstDeviceFrame: 0,
      endDeviceFrame: 2 * rate,
      interaction: { mode: "background", activations: 0, unhiddenEvents: 0 },
      sha256: sha(bytes),
      float32PlanarSHA256: sha("test"),
      sourceLevels: { silent: false },
      gainDb,
      _audio: bytes.toString("base64"),
    };
  });
  t.after(() => h.clear());
  async function capture({ context = {}, localOnly = false, ...changes } = {}) {
    metadata = {
      project,
      pid: live.pid,
      document: "Source.logicx",
      scene: "fixture",
      plan: "mock",
      playing: false,
      auditionReady: true,
      audioProcess: 24,
      outputDevice: 3,
      context: {
        documentPath: path,
        diskSHA256: live.core,
        dirty: false,
        solo: [],
        soloTrack: "",
        routeInstance: "routeA",
        ...context,
      },
      observedStart: { bar: 1, absoluteTick: 0 },
      editedAfter: false,
      ...changes,
    };
    const base = { project, retain: true, bar: 1, durationMs: 2000, localOnly };
    const start = await h.call({ ...base, action: "status" });
    const out = await h.call({
      ...base,
      action: "audition",
      includeAudio: !localOnly,
      expectedPID: metadata.pid,
      plan: start.plan,
      confirm: true,
      allowSystemPrompt: true,
      allowCapture: true,
      allowSound: true,
    });
    if (host.source) return out;
    assert.equal(out.status, "verified", out.message);
    return out.receipt;
  }
  const request = (receipt, extra = {}) => ({
    action: "measure",
    round: 1,
    section: "first",
    receipt,
    project,
    allowFile: true,
    includeAudio: true,
    ...extra,
  });
  const run = (receipt, extra = {}, read = driver) =>
    comparePassage(request(receipt, extra), sections[0], ref, h, live, undefined, read);
  return { root, live, ref, candidate, h, host, files, calls, capture, request, run, driver };
}

// Exercise TranscriptionLoop.bind and score.verify against the synthetic
// package. Intercept all spawn calls in this isolated test thread.
function simulateHost(t, driver) {
  const mock = t.mock.method(childProcess, "spawn", () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const chunks = [];
    child.stdin.on("data", (b) => chunks.push(b));
    child.stdin.on("end", () => {
      const { op, args } = JSON.parse(Buffer.concat(chunks));
      child.stdout.end(JSON.stringify(driver(op, args)));
      child.emit("close", 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}
test("a retained capture is measured at its actual musical offset with protection undone and level-matched stereo previews", async (t) => {
  const f = fixture(t),
    receipt = await f.capture();
  const answer = await comparePassage(
    f.request(receipt, { section: "second" }),
    sections[1],
    f.ref,
    f.h,
    f.live,
    undefined,
    f.driver,
  );
  assert.equal(answer.origin, "logic_process_output");
  assert.equal(answer.candidateHash, sha(readFileSync(f.candidate)));
  assert.deepEqual(
    f.calls.map((c) => [c.op, c.action]),
    [
      ["transcriptionAudio", "compare"],
      ["listen", "preview"],
    ],
  );
  const [compare, listen] = f.calls;
  assert.equal(compare.referenceStart, 1);
  assert.equal(compare.candidateStart, 1);
  assert.equal(compare.candidateGainDb, gainDb);
  assert.equal(listen.matchLoudness, true);
  assert.equal(listen.includeAudio, true);
  assert(Math.abs(answer.result.measurements.levelDeltaDb) < 0.2);
  assert(answer.preview.spreadLU <= 0.2);
  for (const k of dimensions) assert(Number.isFinite(answer.result.metrics[k].score));
  const pair = answer.preview.waves.map((s) => Buffer.from(s, "base64"));
  assert(Math.abs(20 * Math.log10(rms(pair[0]) / rms(pair[1]))) < 0.2);
  assert.equal(pair.length, 2);
  assert(!existsSync(compare.candidatePath));
  assert.equal(f.h.proof(receipt, project).sha256, answer.candidateHash);
});

test("old, dirty, solo, local-only and wrong-document receipts are refused before formal scoring", async (t) => {
  const f = fixture(t);
  for (const changes of [
    { context: { diskSHA256: sha("old") } },
    { context: { dirty: true }, editedAfter: true },
    { editedAfter: true },
    { context: { solo: ["Keys"], soloTrack: "t" } },
    { context: { solo: ["Keys", "Drums"] } },
    { context: { solo: [""] } },
    { context: { solo: [], soloTrack: "t" } },
    { context: { documentPath: join(f.root, "Other.logicx") } },
    { pid: 73 },
    { localOnly: true },
    { observedStart: { bar: 1, absoluteTick: 960 } },
  ]) {
    const receipt = await f.capture(changes);
    await assert.rejects(f.run(receipt));
  }
  const clean = await f.capture();
  await assert.rejects(f.run(clean, { allowFile: false }));
  await assert.rejects(f.run(clean, { project: "other" }));
  await assert.rejects(f.run(clean, { candidatePath: f.candidate }));
  await assert.rejects(f.run(clean, { action: "spot", tier: "tone" }));
  const unrelated = new Hearing(() => assert.fail("No live capture allowed"));
  await assert.rejects(
    comparePassage(f.request(clean), sections[0], f.ref, unrelated, f.live, undefined, f.driver),
  );
  f.host.source = "offline_render";
  const invalid = await f.capture();
  assert.equal(invalid.code, "hear_proof");
  assert(!invalid.receipt);
  assert.deepEqual(f.calls, []);
});

test("temporary comparison files cannot be altered, retained after failures, or used after forget", async (t) => {
  const f = fixture(t),
    receipt = await f.capture();
  let path;
  await assert.rejects(
    f.h.withComparisonTake(receipt, project, async (p, meta) => {
      path = p;
      assert.equal(statSync(path).mode & 0o077, 0);
      assert.equal(sha(readFileSync(path)), meta.sha256);
      meta.context.dirty = true;
      writeFileSync(path, Buffer.from("changed"));
    }),
    /Temporary WAV changed/,
  );
  assert(!existsSync(path));
  assert.equal(f.h.proof(receipt, project).context.dirty, false);
  await assert.rejects(
    f.run(receipt, {}, async (op, args) => {
      path = args.candidatePath;
      throw Error("decoder failed");
    }),
    /decoder failed/,
  );
  assert(!existsSync(path));
  await assert.rejects(
    f.h.withComparisonTake(receipt, project, async (p) => {
      path = p;
      await f.h.call({ action: "forget", project, receipt, confirm: true });
    }),
    /No intact/,
  );
  assert(!existsSync(path));
  await assert.rejects(f.run(receipt), /No intact/);
});

async function planned(t) {
  const f = fixture(t);
  simulateHost(t, f.driver);
  const session = { job: "mock-remake", project, paused: false };
  const loop = new TranscriptionLoop(f.h, () => session);
  const choice = loop.offer("remake");
  const begin = { goal: "remake", iterationMode: "iterative", choiceId: choice.choiceId };
  assert.equal(loop.beforeBegin(begin), undefined);
  loop.start(begin, session.job);
  t.after(() => loop.reset());
  const call = async (args) => {
    const invalid = validate("logic_transcription", args);
    if (invalid) return { status: "refused", message: invalid };
    return loop.call(args);
  };
  const plan = await call({
    action: "plan",
    source: f.live.path,
    referencePath: f.ref.referencePath,
    sections,
    requireBounce: false,
  });
  assert.equal(plan.status, "verified", plan.message);
  return { ...f, loop, call };
}

test("formal measurements require a clean matching host and disclose order only for a fresh timed review", async (t) => {
  const f = await planned(t),
    receipt = await f.capture();
  const measure = f.request(receipt);
  f.host.edited = true;
  assert.equal((await f.call(measure)).status, "refused");
  f.host.edited = false;
  assert.equal((await f.call({ ...measure, includeAudio: false })).status, "refused");
  assert(!f.calls.some((c) => c.op === "transcriptionAudio"));
  const r = await f.call(measure);
  assert.equal(r.status, "verified", r.message);
  assert.equal(r.provisional, true);
  assert.equal(r.order, "blinded");
  assert.equal(r.candidateClip, undefined);
  assert.equal(r.audioCount, 2);
  assert.equal(r.section.proof.origin, "logic_process_output");
  assert.equal(r.section.metrics.listening, undefined);
  assert.equal(r.objective.metTarget, false);
  assert.ok(r.ticket);
  const { section } = await f.call({ action: "detail", section: "first" });
  assert.equal(section.listening, undefined);
  const review = {
    action: "review",
    ticket: r.ticket,
    heard: true,
    listener: "model",
    rating: 80,
    confidence: 0.8,
    observations: [
      { at: 0.25, comment: "Synthetic listening declaration for the test.", dimension: "timbre", severity: 30 },
    ],
  };
  for (const change of [
    { heard: false },
    { ticket: "foreign" },
    { observations: [{ at: 1.5, comment: "late" }] },
  ])
    assert.equal((await f.call({ ...review, ...change })).status, "refused");
  const sealed = await f.call(review);
  assert.equal(sealed.status, "verified", sealed.message);
  assert.equal(sealed.listenerVerified, false);
  assert.notEqual(sealed.order.candidate, sealed.order.reference);
  const index = sealed.order.candidate === "A" ? 0 : 1;
  assert.equal(sha(Buffer.from(r._clips[index], "base64")), f.host.preview.clips[1].sha256);
  const details = (await f.call({ action: "detail", section: "first" })).section;
  assert.equal(details.metrics.listening.score, 80);
  assert.equal(details.metrics.listening.details.source, "declared");
  assert(details.issues.some((q) => q.code === "listening_difference" && q.at === 0.25));
  assert.equal((await f.call(review)).status, "refused");
  assert.equal((await f.call(measure)).status, "refused");
  assert.deepEqual((await f.call({ action: "status" })).remaining, ["second"]);
  assert(f.files.every((path) => !existsSync(path)));
});

test("rounds never combine host versions or output routes; file spots earn no listening credit", async (t) => {
  const f = await planned(t);
  const spot = await f.call({ action: "spot", tier: "section", section: "first", candidatePath: f.candidate });
  assert.equal(spot.status, "observed", spot.message);
  assert.equal(spot.diagnosticOnly, true);
  assert.equal(spot.countsTowardDelivery, false);
  assert(!spot.ticket);
  assert.deepEqual((await f.call({ action: "status" })).measured, []);
  const first = await f.capture();
  const measured = await f.call(f.request(first));
  assert.equal(measured.status, "verified", measured.message);
  const next = (receipt) => f.call(f.request(receipt, { section: "second" }));
  for (const patch of [{ outputDevice: 5 }, { context: { routeInstance: "other" } }]) {
    const other = await next(await f.capture(patch));
    assert.equal(other.status, "refused", other.message);
    assert.match(other.message, /route/i);
  }
  const old = f.host.payload;
  f.host.payload = sha("another payload with the same arrangement");
  assert.equal((await next(first)).status, "refused");
  f.host.payload = old;
  assert.deepEqual((await f.call({ action: "status" })).measured, ["first"]);
  const final = await next(first);
  assert.equal(final.status, "verified", final.message);
  f.host.payload = sha("changed while waiting for a decision");
  const stale = await f.call({ action: "decide", round: 1, confirm: true });
  assert.equal(stale.status, "refused", stale.message);
  assert.equal((await f.call({ action: "status" })).best, undefined);
  f.host.payload = old;
  const incomplete = await f.call({ action: "decide", round: 1, confirm: true });
  assert.equal(incomplete.status, "verified", incomplete.message);
  assert.equal(incomplete.decision, "review");
  assert.equal(incomplete.report.partial, true);
  assert.equal(incomplete.report.metTarget, false);
  const wrongRoute = await f.call(f.request(await f.capture({ outputDevice: 5 }), { round: 2 }));
  assert.equal(wrongRoute.status, "refused", wrongRoute.message);
  assert.match(wrongRoute.message, /route/i);
  assert.deepEqual((await f.call({ action: "status" })).measured, []);
});

test("an expired listening ticket cannot be reused and remeasurement issues a new ticket", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await planned(t);
  const pair = await f.call(f.request(await f.capture()));
  assert.equal(pair.status, "verified", pair.message);
  now += 301000;
  const review = {
    action: "review",
    ticket: pair.ticket,
    heard: true,
    listener: "model",
    rating: 88,
    confidence: 0.9,
    observations: [{ at: 0.1, comment: "Synthetic test only." }],
  };
  assert.equal((await f.call(review)).status, "refused");
  const fresh = await f.call(f.request(await f.capture()));
  assert.equal(fresh.status, "verified", fresh.message);
  assert.notEqual(fresh.ticket, pair.ticket);
  assert.equal((await f.call(review)).status, "refused");
  assert.equal((await f.call({ ...review, ticket: fresh.ticket })).status, "verified");
});

test("unmatched previews, corrupt WAV receipts and changing references cannot supply blind evidence", async (t) => {
  const f = fixture(t),
    receipt = await f.capture();
  for (const mutate of [
    (r) => {
      r.matched = false;
    },
    (r) => {
      r.clips[1].sha256 = sha("bad");
    },
  ]) {
    await assert.rejects(
      f.run(receipt, {}, (op, args) => {
        const r = f.driver(op, args);
        if (op === "listen") mutate(r);
        return r;
      }),
      /matched|measurement/,
    );
  }
  await assert.rejects(
    f.run(receipt, { includeAudio: false }, (op, args) => {
      const r = f.driver(op, args);
      writeFileSync(f.ref.referencePath, "changed during scoring");
      return r;
    }),
    /reference changed/,
  );
  assert(f.files.every((path) => !existsSync(path)));
});

test("a diagnostic solo has a narrow scope and the source cannot serve as its own candidate", async (t) => {
  const f = fixture(t);
  const receipt = await f.capture({ context: { solo: ["Keys"], soloTrack: "t" } });
  const spot = await f.run(receipt, { action: "spot", tier: "tone", includeAudio: false });
  assert.equal(spot.origin, "logic_process_solo");
  assert.equal(spot.solo, "Keys");
  await assert.rejects(f.run(receipt, { action: "spot", tier: "mix" }), /full mix/);
  await assert.rejects(f.run(receipt), /full mix/);
  await assert.rejects(
    comparePassage(
      { action: "spot", tier: "section", candidatePath: f.ref.referencePath },
      sections[0],
      f.ref,
      f.h,
      undefined,
      undefined,
      f.driver,
    ),
    /identical/,
  );
  assert.equal(f.calls.length, 1);
});

test("a single accepted time shift trims the correct side of the comparison preview", async (t) => {
  const f = fixture(t),
    receipt = await f.capture();
  for (const ms of [17, -17]) {
    const r = await f.run(receipt, {}, (op, args) => {
      const out = f.driver(op, args);
      if (op === "transcriptionAudio") out.alignment = { accepted: true, offsetMs: ms };
      return out;
    });
    const listen = f.calls.at(-1);
    assert.equal(listen.action, "preview");
    assert.equal(listen.seconds, 0.983);
    assert.deepEqual(
      listen.clips.map((c) => c.start),
      ms > 0 ? [0, 0.017] : [0.017, 0],
    );
    assert.equal(r.preview.listenAt, ms > 0 ? 0 : 0.017);
  }
});

test("minimum-duration and high-rate comparisons fit the matched-preview frame budget", async (t) => {
  const f = fixture(t);
  const capture = await f.capture();
  const brief = await comparePassage(
    f.request(capture),
    { ...sections[0], toTick: 768, seconds: 0.4 },
    f.ref,
    f.h,
    f.live,
    undefined,
    f.driver,
  );
  assert.equal(brief.preview.seconds, 0.4);
  assert.equal(f.calls[0].alignmentMs, 0);
  const tone = (t) => Math.sin(2 * Math.PI * 440 * t);
  const referencePath = wave(f.root, "high-a", 5, (t) => tone(t) * 0.25, { rate: 192000 });
  const candidatePath = wave(f.root, "high-b", 5, (t) => tone(t) * 0.2, { rate: 192000 });
  const high = await comparePassage(
    { action: "spot", tier: "mix", candidatePath, includeAudio: true },
    { ...sections[0], seconds: 5 },
    { referencePath, referenceDigest: sha(readFileSync(referencePath)), alignmentMs: 0 },
    f.h,
    undefined,
    undefined,
    f.driver,
  );
  assert(high.preview.seconds >= 4.49 && high.preview.seconds <= 4.5);
  assert(f.host.preview.clips.reduce((n, c) => n + c.frames, 0) <= 1728000);
});
