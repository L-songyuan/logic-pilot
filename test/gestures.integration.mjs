// Opt-in, offline. Only requires Python with NumPy, SciPy and SoundFile.
// Exercise the same node/event serializers and Vital schema used by the MCP.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { curve, lanes } from "../src/score-automation.ts";
import { endWord, writeEvents, readEvents, eventValue } from "../src/score-events.ts";
import { validate } from "../src/catalog.ts";
import { wave } from "./studio-fixtures.mjs";

const scripts = fileURLToPath(new URL("../skills/logic-pro/scripts/", import.meta.url));
const python = process.env.PYTHON || "python3";
function run(args, input, ok = true) {
  const p = spawnSync(python, ["-B", ...args], {
    cwd: scripts,
    input,
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 2097152,
  });
  assert.ifError(p.error);
  if (!ok) {
    assert.notEqual(p.status, 0);
    assert(!p.stdout);
    return;
  }
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout);
}
const inputs = [
  {
    target: "lfo",
    knots: [
      [0, 0],
      [0.07, 1],
      [0.23, 0.45],
      [0.8, 0.2],
      [1, 0],
    ],
  },
  {
    target: "volume",
    unit: "beats",
    knots: [
      [0, 0],
      [0.06, -8],
      [0.5, 0],
    ],
    repeat: 2,
  },
  {
    target: "pan",
    unit: "ms",
    bpm: 120,
    knots: [
      [0, -64],
      [500, 63],
    ],
    shape: "smooth",
    reverse: true,
  },
  {
    target: "plugin",
    knots: [
      [0, 0],
      [960, 1],
    ],
    shape: "exp",
  },
  {
    target: "send",
    knots: [
      [0, 1],
      [147, 0.2],
      [730, 1],
    ],
    shape: "bezier",
  },
  {
    target: "cc",
    controller: 1,
    channel: 5,
    knots: [
      [17, 0],
      [64, 1],
      [190, 0],
    ],
  },
  {
    target: "pressure",
    channel: 2,
    knots: [
      [0, 1],
      [130, 127],
    ],
    shape: "log",
  },
  {
    target: "polyPressure",
    pitch: 41,
    channel: 4,
    knots: [
      [5, 99],
      [17, 0],
    ],
  },
  {
    target: "bend",
    channel: 12,
    knots: [
      [0, 0],
      [130, 8191],
      [310, -8192],
      [480, 0],
    ],
    shape: "linear",
  },
];
const data = run(
  [
    "-c",
    `import json,sys
from contour import design
specs=json.load(sys.stdin)
for invalid in [dict(target="plugin",knots=[[10,0],[20,1]]),dict(target="lfo",knots=[[0,0],[1,2]]),
                dict(target="cc",controller=1,knots=[[0,1],[0.1,2]]),
                dict(target="bend",unit="ms",knots=[[0,1],[5,2]]),
                dict(target="lfo",repeat=3,knots=[[0,1],[1,0]])]:
    try: design(**invalid)
    except ValueError: continue
    raise AssertionError(invalid)
budget=design(**specs[0],limit=2)
assert not budget['withinTolerance'] and "points" not in budget
print(json.dumps([design(**s) for s in specs],allow_nan=False))`,
  ],
  JSON.stringify(inputs),
);
assert.deepEqual(data[0], run(["contour.py"], JSON.stringify(inputs[0])));
for (const item of data) {
  assert(item.withinTolerance);
  const { target, points, events } = item;
  if (target === "lfo") {
    assert(points.length > 3 && points.length <= 24);
    assert.equal(points[0].x, 0);
    assert.equal(points.at(-1).x, 1);
    assert(points.every((p, i) => !i || p.x > points[i - 1].x));
    const matrix = { lfos: [{ index: 2, rateHz: 2, points }] };
    assert.equal(validate("logic_vital", { action: "render", style: "pluck", matrix }), undefined);
  } else if (points) {
    const lane = curve(endWord, { parameter: target, points, send: 1, slot: 2, index: 1 });
    const returned = lanes(lane)[0].points;
    assert.equal(returned.length, points.length);
    for (const [i, p] of returned.entries()) {
      assert.equal(p.tick, points[i].tick);
      assert(Math.abs(p.value - points[i].value) < 0.01);
    }
    if (target === "pan") {
      assert.equal(returned[0].value, 63);
      assert.deepEqual(returned.at(-1), { tick: 960, value: -64 });
    }
    if (target === "volume") {
      assert.equal(returned.at(-1).tick, 960);
      assert.equal(returned.filter((p) => p.value === -8).length, 2);
    }
  } else {
    const words = events.map((e) => ({ event: eventValue(e) }));
    assert.deepEqual(
      readEvents(writeEvents(words)).map((w) => w.event),
      events,
    );
    if (target === "cc") assert(events.some((e) => e.tick === 64 && e.value === 1));
    if (target === "bend") {
      assert(events.length > 4);
      assert.equal(events.at(-1).value, 0);
      assert(events.some((e) => e.value === -8192));
    }
  }
}
const root = mkdtempSync(join(tmpdir(), "logic-gestures-"));
try {
  const v = (i, ch) => Math.sin((i + 12) ** 2 * 0.372 + ch) * 0.32;
  const a = wave(root, "a", 0.25, (_, ch, i) => v(i, ch));
  const b = wave(root, "b", 0.25, (_, ch, i) => (i < 109 ? 0 : v(i - 109, ch) * 0.5));
  const compare = (x, y, lag = 8, ok = true) =>
    run(["compare.py", x, y, "--seconds", ".25", "--max-lag-ms", String(lag)], undefined, ok);
  const delayed = compare(a, b);
  assert.equal(delayed.lagSamples, 109);
  assert.equal(delayed.alignment, "applied");
  assert.equal(delayed.appliedShiftSamples, -109);
  assert.equal(compare(b, a).appliedShiftSamples, 109);
  assert(
    delayed.spectra.every((s) => s.convergence < 0.001) &&
      delayed.envelopeRmse < 0.001 &&
      delayed.melMaeDb < 0.02,
  );
  assert(Math.abs(delayed.b.rmsDb - delayed.a.rmsDb + 6.0206) < 0.01);
  const mono = wave(root, "mono", 0.25, (_, ch, i) => v(i, 0));
  const anti = wave(root, "anti", 0.25, (_, ch, i) => v(i, 0) * (ch ? -1 : 1));
  const phase = compare(anti, mono, 0);
  assert(phase.a.sideFraction > 0.999 && phase.a.monoRmsRatio < 0.001 && phase.b.sideFraction === 0);
  assert(phase.a.correlation < -0.999 && phase.b.correlation > 0.999);
  const layered = wave(
    root,
    "layered",
    0.25,
    (t, ch) => 0.25 * Math.sin(2 * Math.PI * 60 * t) + (ch ? 1 : -1) * 0.2 * Math.cos(2 * Math.PI * 4400 * t),
  );
  const bands = compare(layered, mono, 0).a.sideFractionByHz;
  assert(bands["20-120"] < 0.001 && bands["2000-20000"] > 0.999);
  const periodic = wave(root, "periodic", 0.25, (t) => Math.sin(2 * Math.PI * 500 * t) * 0.2);
  const other = wave(root, "cycle", 0.25, (t) => Math.sin(2 * Math.PI * 500 * t + 0.8) * 0.2);
  const ambiguous = compare(periodic, other);
  assert.equal(ambiguous.appliedShiftSamples, 0);
  assert.equal(ambiguous.alignment, "uncertain");
  assert(compare(a, periodic, 0).spectra.every((s) => s.convergence > 0.1));
  compare(
    a,
    wave(root, "silence", 0.25, () => 0),
    0,
    false,
  );
  compare(
    a,
    wave(root, "sr", 0.25, (t) => Math.cos(100 * t), { rate: 44100 }),
    0,
    false,
  );
  console.log(
    "Offline curves and A/B checks passed: Vital input, native automation and MIDI round trips, alignment, gain, phase, periodic ambiguity and invalid inputs.",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
