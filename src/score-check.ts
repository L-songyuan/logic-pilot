import { projectRange } from "./score-safety.ts";
import { basename, dirname, join } from "node:path";
import type { Args } from "./catalog.ts";
import { insist, readLocal, sha, stable } from "./local.ts";
import { type Score, describeClip, describeTrack, effectName } from "./score-format.ts";
import { bus, returns, fields, slotOf } from "./score-plugins.ts";
import { storedProgram } from "./score-presets.ts";
import { lanes } from "./score-automation.ts";
import { readMaps } from "./score-maps.ts";
import { type Outcome } from "./bridge.ts";
import { currentReceipt } from "./master-state.ts";

export type Control = { track: string; slot: number; index?: number; field?: string };
const hash = (val: unknown) => sha(stable(val));
const scalar = (n: number) => Math.round(n * 1e5) / 1e5;

// A host save rewrites IDs of placements, preset headers and cached
// interpolation. Compare musical values and addresses, not package bytes.
export function expectation(m: Score, controls: Control[], checkEnd = false) {
  const points: Args = {},
    automated: Args = {};
  const tracks = [...m.tracks, ...returns(m)];
  try {
    tracks.push(bus(m));
  } catch {
    /* no recognized output in this document */
  }
  points.timeline = hash(readMaps(m));
  if (checkEnd) points.projectEnd = projectRange(m).endTick;
  for (const t of tracks) {
    const key = t.id;
    const { plugins, ...info } = describeTrack(t);
    const channel: Args = { ...info };
    points["channel/" + key] = channel;
    points["chain/" + key] = plugins.map(({ digest, ...data }) => data);
    try {
      for (const lane of lanes(m.automation(t).p)) {
        points["lane/" + key + "/" + lane.address] = hash(lane.points.map((p) => [p.tick, scalar(p.value)]));
        const f = lane.address === "0/10" ? "pan" : lane.address === "0/7" ? "volumeRaw" : "";
        if (f && lane.points.length) {
          automated[key + "/" + f] = channel[f];
          delete channel[f];
        }
      }
    } catch {
      points["unsupported/" + key] = true;
    }
    for (const r of t.plugins) {
      if (r.p[4] !== 1 || !effectName(r)) continue;
      const slot = slotOf(t, r);
      const requested = controls.filter((c) => c.track === key && c.slot === slot);
      if (!requested.length) continue;
      const header = "parameter/" + key + "/" + slot + "/";
      try {
        if (["Alchemy", "Vital", "Pilot Rack"].includes(effectName(r)!)) {
          const table = new Map(storedProgram(r).map((p) => [p.field, p.raw]));
          for (const c of requested) points[header + c.field] = table.get(c.field!) ?? null;
        } else {
          const values = fields(r).values;
          for (const c of requested)
            points[header + c.index] = Number.isFinite(values[c.index!]) ? values[c.index!] : null;
        }
      } catch {
        points["unsupported/" + header] = true;
      }
    }
  }
  for (const c of m.clips) {
    const { id, content, ...clip } = describeClip(c);
    const key = "region/" + c.track.id + "/" + c.start + "/" + c.kind;
    const rows = (points[key] ??= []) as string[];
    rows.push(hash({ clip, events: c.words?.map((w) => stable(w.event)).sort() }));
    if (c.protected) points["unsupported/" + key] = true;
  }
  for (const key of Object.keys(points)) if (key.startsWith("region/")) (points[key] as string[]).sort();
  const document = { controls, points, automated };
  return { ...document, checksum: hash(document) };
}

export async function compareSaved(
  source: string,
  digest: string,
  m: Score,
  offset = 0,
  limit = 24,
): Promise<Outcome> {
  const receiptPath = (await currentReceipt(source)) ?? join(dirname(source), "Version.json");
  const bytes = await readLocal(receiptPath, [".json"], 16 * 1024 * 1024);
  const receipt = JSON.parse(bytes.toString("utf8"));
  const expected = receipt.verification;
  insist(
    receipt.format === "logic-pilot-score/1" &&
      (receipt.name + ".logicx").normalize("NFC") === basename(source).normalize("NFC") &&
      expected &&
      Array.isArray(expected.controls) &&
      expected.controls.length <= 24576 &&
      expected.checksum ===
        hash({ controls: expected.controls, points: expected.points, automated: expected.automated }),
    "No intact matching 3.1 version checks.",
  );
  const state = expectation(m, expected.controls, Object.hasOwn(expected.points, "projectEnd")),
    actual = state.points;
  const all = new Set([...Object.keys(expected.points), ...Object.keys(actual)]);
  const diff: Args[] = [],
    unknown: string[] = [];
  for (const id of all) {
    if (id.startsWith("unsupported/")) {
      unknown.push(id);
      continue;
    }
    const before = expected.points[id],
      after = actual[id];
    // Pre-3.1.2 receipts recorded slot identity and bypass but no I/O counts.
    // Compare only that historical scope without weakening new receipts.
    if (
      id.startsWith("chain/") &&
      Array.isArray(before) &&
      Array.isArray(after) &&
      before.every((p) => p && typeof p === "object" && !("inputChannels" in p) && !("outputChannels" in p))
    ) {
      const legacy = after.map(({ inputChannels, outputChannels, ...entry }) => entry);
      if (stable(before) === stable(legacy)) continue;
    }
    if (
      id.startsWith("parameter/") &&
      typeof before === "number" &&
      typeof after === "number" &&
      Math.abs(before - after) <= 1e-5
    )
      continue;
    if (stable(before) !== stable(after)) diff.push({ id, expected: before ?? null, actual: after ?? null });
  }
  return {
    status: "observed",
    source: "logic_package",
    path: source,
    digest,
    versionDigest: receipt.digest,
    automatedReadings: Object.keys(state.automated).map((id) => ({
      id,
      initial: expected.automated?.[id],
      current: state.automated[id],
    })),
    packageChanged: digest !== receipt.digest,
    matched: !unknown.length && !diff.length,
    checked: all.size - unknown.length,
    unsupported: unknown.slice(0, 24),
    unsupportedCount: unknown.length,
    changed: diff.length,
    offset,
    differences: diff.slice(offset, offset + limit),
    inLogic: false,
    audioVerified: false,
    savedByLogic: false,
    scope:
      "Compared to the active master receipt or adjacent Version.json. Checks arrangement, note events, mixer, routing, effect order, automation nodes and targeted numeric controls. No live state, audio, curve shape, preset identity or host-save attribution.",
  };
}
