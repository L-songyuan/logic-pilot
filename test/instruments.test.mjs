import { test } from "node:test";
import assert from "node:assert/strict";
import { timingNotes } from "../src/note-timing.ts";
import { validate, safe } from "../src/catalog.ts";
import { Engine } from "../src/engine.ts";
import { profiles, compareProfile, template } from "../src/template.ts";
const note = (start, duration, pitch = 60) => ({ start, duration, pitch, channel: 1, velocity: 82 });
const base = [note(0, 1), note(2, 0.5, 65)];
const current = base.map((n, i) => ({ ...n, row: i + 1 }));
const events = [
  { row: 1, Position: [5, 1, 1, 1], Length: [0, 1, 0, 0] },
  { row: 2, Position: [5, 3, 1, 1], Length: [0, 0, 2, 0] },
];
const context = { originBar: 5, meter: "4/4", division: 16, bpm: 120 };
function delta(target, now = current, snapshot = events, end = 6, keep = false) {
  return timingNotes(base, target, now, snapshot, context, end, keep);
}
test("Timing mode splits beats, divisions and ticks, finds a positive-duration edit order", () => {
  const result = delta([note(0.25, 0.5), note(2 + 12 / 960, 0.5, 65)]);
  assert.equal(result.allowed, true);
  assert.deepEqual(
    result.moves.map((m) => m.field),
    ["positionDivisions", "lengthDivisions", "lengthBeats", "positionTicks"],
  );
  assert.deepEqual(result.moves.at(-1), { row: 2, field: "positionTicks", expected: 1, value: 13 });
  assert.equal(result.final[0].start, 0.25);
  assert.equal(result.final[0].duration, 0.5);
  const target = [note(0, 0.25), base[1]],
    manual = [{ ...current[0], duration: 0.75 }, current[1]];
  const observed = [{ ...events[0], Length: [0, 0, 3, 0] }, events[1]];
  assert.equal(delta(target, manual, observed).allowed, false);
  assert.deepEqual(delta(target, manual, observed, 6, true).final, manual);
});
test("Timing rejects altered voices, crossing moves, chords, noncanonical fields, extraneous rows and unknown boundaries", () => {
  for (const list of [
    [note(0, 0.75, 61), base[1]],
    [base[1]],
    [note(0, 2.1), base[1]],
    [base[0], note(3.75, 0.5, 65)],
    [base[0], note(0, 1, 65)],
  ]) {
    assert.throws(() => delta(list));
  }
  assert.throws(() => delta(base, current, events, NaN));
  assert.throws(() => delta(base, current, [...events, events[1]]));
  assert.throws(() => delta(base, current, [{ ...events[0], Position: [5, 1, 2, 1] }, events[1]]));
});
test("Rack instruments, preset copies, and numeric MCU edits have independent guards", async () => {
  const id = { instance: "rk-0123456789abcdef", expectedTag: 19, revision: "v", expectedPID: 8 };
  const page = {
    project: "p",
    session: "s",
    track: "t",
    stripName: "Keys",
    plugin: "Alchemy",
    bank: "b",
    confirm: true,
  };
  for (const [tool, a] of [
    ["rack", { action: "read", instance: "au-0123456789abcdef" }],
    ["rack", { action: "previewRestore", ...id, expectedTag: 0 }],
    ["rack", { action: "restore", ...id, confirm: true }],
    ["rack", { action: "preview", ...id, recipe: { fullState: "data" } }],
    ["vital", { action: "render", matrix: { oscillators: [{ index: 4 }] } }],
    [
      "vital",
      { action: "render", matrix: { routes: [{ source: "bogus", destination: "osc_1_pan", amount: 0.25 }] } },
    ],
    [
      "vital",
      {
        action: "render",
        matrix: {
          lfos: [
            {
              index: 1,
              points: [
                { x: -1, value: 1 },
                { x: 1, value: 0 },
              ],
            },
          ],
        },
      },
    ],
    ["patch", { action: "export", instrument: "vital", preset: "old", directory: "/tmp/a", name: "new" }],
    ["surface", { action: "pageStep", ...page, steps: 1 }],
    ["surface", { action: "instrumentPage", ...page, plugin: "Other" }],
    [
      "workspace",
      {
        project: "p",
        directory: "/test",
        action: "preview",
        target: "/test2",
        structure: {
          operation: "split",
          id: "x",
          newId: "right",
          learned: true,
          expectedTitle: "split",
          destination: "e",
          binding: "b",
        },
      },
    ],
  ])
    assert.ok(validate("logic_" + tool, a), JSON.stringify(a));
  assert.ok(safe("logic_rack", { action: "previewRestore" }));
  assert.ok(safe("logic_patch", { action: "fields" }));
  const readonly = new Engine(true);
  for (const [tool, a] of [
    ["surface", { action: "instrumentPage", ...page }],
    [
      "surface",
      {
        action: "pageStep",
        ...page,
        strip: 1,
        steps: 1,
        ticket: "t",
        expectedLabel: "Cutoff",
        expectedDisplay: "1 kHz",
      },
    ],
    ["rack", { action: "restore", ...id, plan: "p", confirm: true }],
    [
      "patch",
      {
        action: "export",
        instrument: "vital",
        preset: "old",
        directory: "/tmp/a",
        name: "new",
        plan: "a",
        changes: [{ field: "volume", raw: 1600, expected: 1800 }],
        confirm: true,
      },
    ],
  ])
    assert.equal((await readonly.call("logic_" + tool, a)).code, "read_only");
});
test("Studio blueprint uses direct instruments; legacy comparisons still distinguish Rack and MIDI registrations", async () => {
  const result = await template({ action: "blueprint", layout: "studio" }, undefined, async (op) => {
    assert.equal(op, "synth");
    return { status: "observed", instruments: [] };
  });
  assert.equal(result.profile.length, 6);
  assert.equal(result.returns.length, 2);
  assert.equal(result.collaboration.audioInsert, false);
  assert(!JSON.stringify(result).match(/bridgeID|rackID|midiID|Pilot Bridge|Pilot Rack|Pilot MIDI/));
  const lead = result.profile.find((x) => x.id === "lead");
  assert.equal(lead.instrument, "vital");
  const p = { ...lead, rackID: 14, bridgeID: 14, midiID: 14 };
  assert.throws(() => profiles([{ ...p, instrument: "retro" }]));
  const found = compareProfile(
    [p],
    { status: "observed", tracks: [{ name: p.name, track: "t" }] },
    [],
    [],
    [{ tag: p.rackID }],
  );
  assert.equal(found.channels[0].rackTagMatches, 1);
  assert.ok(found.channels[0].unknown.includes("Pilot Rack"));
  assert.equal(found.channels[0].bridgeTagMatches, 0);
});
