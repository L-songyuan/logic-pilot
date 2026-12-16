import { presetBlock, storedProgram, adjustAlchemy, loadPreset } from "./score-presets.ts";
import { join } from "node:path";
import { native } from "./bridge.ts";
import type { Args } from "./catalog.ts";
import { insist, sha, stable, readLocal } from "./local.ts";
import {
  projectModel,
  type Score,
  type Track,
  type RecordData,
  unique,
  parseRecords,
  serial,
  insertIndex,
  effectName,
} from "./score-format.ts";
import { integer } from "./score-events.ts";
import { lanes } from "./score-automation.ts";

// A saved slot, an AUParameter address and a CSParameterOrder index have
// distinct namespaces. Never treat an arbitrary byte string as an AU state.
export const allowedStock = [
  "Retro Synth",
  "Alchemy",
  "Channel EQ",
  "Compressor",
  "ChromaVerb",
  "St-Delay",
  "Tape Delay",
  "Phat FX",
  "Gain",
  "Limiter",
  "DirMix",
  "Space D",
];
export function bus(m: Score) {
  const strip = unique(
    m.rs.filter((r) => r.tag === "OCuA" && r.p[4] === 76 && r.p.length >= 196 && r.p.readUInt16LE(6) === 0),
    "stereo output",
  );
  const env = unique(
    m.rs.filter((r) => r.tag === "ivnE" && r.p.subarray(-16).equals(strip.p.subarray(-48, -32))),
    "output channel",
  );
  return {
    strip,
    env,
    slot: env.key,
    name: "Stereo Out",
    id: "stereo-out",
    row: 0,
    kind: "output",
    rowRecord: env,
    plugins: m.rs.filter((r) => r.tag === "UCuA" && serial(r) === serial(strip) && r.key === strip.key),
  };
}
export function returns(m: Score): Track[] {
  const result: Track[] = [];
  for (const strip of m.rs.filter(
    (r) => r.tag === "OCuA" && r.p[4] === 66 && r.p.length >= 196 && r.p.readInt16LE(94) > 0,
  )) {
    const env = m.rs.filter((r) => r.tag === "ivnE" && r.p.subarray(-16).equals(strip.p.subarray(-48, -32)));
    if (env.length !== 1) continue;
    const id = "aux-" + env[0].p.subarray(-16).toString("hex").slice(0, 24);
    const size = env[0].p.readUInt16LE(158);
    const name = env[0].p.toString("utf8", 160, 160 + size);
    result.push({
      strip,
      env: env[0],
      slot: env[0].key,
      id,
      name,
      row: 0,
      kind: "aux",
      rowRecord: env[0],
      plugins: m.rs.filter((r) => r.tag === "UCuA" && serial(r) === serial(strip) && r.key === strip.key),
    });
  }
  return result;
}
export function selectTrack(m: Score, id: unknown): Track {
  if (typeof id === "string" && id.startsWith("aux-"))
    return unique(
      returns(m).filter((t) => t.id === id),
      "auxiliary return",
    );
  return id === "stereo-out"
    ? bus(m)
    : unique(
        m.tracks.filter((t) => t.id === id),
        "track UUID",
      );
}
const audioFX = (x: RecordData) => x.p.length >= 172 && x.p[4] === 1 && !!effectName(x);
export const slotOf = (t: Track, x: RecordData) => x.p.readUInt16LE(6) + (t.kind === "instrument" ? 1 : 2);
export function fields(r: RecordData) {
  const p = r.p,
    { offset, bytes } = presetBlock(r);
  insist(
    p.readUInt32LE(offset) === bytes &&
      p.toString("ascii", offset + 12, offset + 20) === "GAMETSPP" &&
      p.readUInt32LE(offset + 20) === p.readUInt32LE(140),
    "No supported native parameter block.",
  );
  const count = Math.min(p.readUInt32LE(offset + 8), Math.floor((bytes - 28) / 4));
  insist(count > 0 && count <= 8192, "Unsupported parameter layout.");
  const values = Array.from({ length: count }, (_, i) => p.readFloatLE(offset + 28 + i * 4));
  return { offset: offset + 28, values };
}
type Limits = [number, number, string];
function bounds(plugin: string, index: number): Limits | undefined {
  if (plugin === "Channel EQ" && index < 32) {
    if (index % 4 === 0) return [0, 1, "switch"];
    if (index % 4 === 1) return [20, 20000, "Hz"];
    if (index % 4 === 2 && index > 2 && index < 30) return [-24, 12, "dB"];
    if (index % 4 === 3) return [0.1, 10, "Q"];
  }
  const rules: Record<string, Record<number, Limits>> = {
    Compressor: {
      0: [-50, 0, "dB"],
      1: [1, 20, "ratio"],
      2: [0, 200, "ms"],
      3: [5, 5000, "ms"],
      4: [-12, 12, "dB"],
      5: [0, 1, "ratio"],
    },
    ChromaVerb: {
      0: [0, 100, "%"],
      1: [0, 100, "%"],
      3: [0, 200, "ms"],
      5: [0.1, 10, "s"],
      8: [0, 100, "%"],
      9: [0, 100, "%"],
    },
    "St-Delay": { 0: [0, 100, "%"], 1: [0, 100, "%"], 4: [0, 80, "%"], 5: [0, 80, "%"] },
    "Tape Delay": { 0: [0, 100, "%"], 3: [0, 80, "%"] },
    Limiter: { 0: [0, 6, "dB"], 4: [-6, 0, "dB"] },
    Gain: { 4: [-36, 6, "dB"] },
    AdLimit: { 1: [0, 6, "dB"], 2: [-6, 0, "dB"] },
  };
  return rules[plugin]?.[index];
}
export async function pluginFields(m: Score, a: Args) {
  const t = selectTrack(m, a.track),
    r = unique(
      t.plugins.filter((x) => audioFX(x) && slotOf(t, x) === a.slot),
      "parameter slot",
    );
  const plugin = effectName(r)!;
  if (["Alchemy", "Pilot Rack", "Vital"].includes(plugin)) {
    const rows = storedProgram(r).filter((x) =>
      x.field.toLowerCase().includes(String(a.query ?? "").toLowerCase()),
    );
    const offset = Number(a.offset ?? 0);
    return {
      plugin,
      slot: a.slot,
      expectedPluginDigest: sha(r.p),
      total: rows.length,
      offset,
      parameters: rows.slice(offset, offset + Number(a.limit ?? 80)),
      scope: "Stored base settings, not modulated or live values. Change Vital via a measured recipe.",
    };
  }
  const { values } = fields(r);
  const dictionary = await native("dictionary", {
    action: "logic",
    plugin:
      (
        { "St-Delay": "Stereo Delay", DirMix: "Direction Mixer", AdLimit: "Adaptive Limiter" } as Record<
          string,
          string
        >
      )[plugin] ?? plugin,
    limit: 160,
  });
  const rows = (dictionary.parameters ?? []) as Args[];
  const params = values.map((value, index) => {
    const rule = bounds(plugin, index);
    return {
      index,
      raw: Number.isFinite(value) ? value : null,
      label: rows.find((r) => r.surfaceID === index)?.name,
      writable: !!rule,
      ...(rule ? { min: rule[0], max: rule[1], unit: rule[2] } : {}),
    };
  });
  const filtered = params.filter(
    (x) =>
      !a.query ||
      String(x.label ?? "")
        .toLowerCase()
        .includes(String(a.query).toLowerCase()),
  );
  const start = Number(a.offset ?? 0);
  return {
    plugin,
    slot: a.slot,
    expectedPluginDigest: sha(r.p),
    total: filtered.length,
    offset: start,
    parameters: filtered.slice(start, start + Number(a.limit ?? 80)),
    scope:
      "Local stored PST numeric values. Labels are catalog candidates. Edits restricted to bounded controls. Not live feedback.",
  };
}
function adjust(r: RecordData, moves: Args[]) {
  const name = effectName(r)!,
    { offset, values } = fields(r),
    used = new Set<number>();
  for (const move of moves) {
    const i = integer(move.index, 0, values.length - 1),
      limits = bounds(name, i);
    insist(
      !used.has(i) && limits && Math.abs(Number(move.expected) - values[i]) < 0.00001,
      "Check current parameter, bounds and unique index.",
    );
    used.add(i);
    const value = Number(move.value);
    insist(
      Number.isFinite(value) &&
        value >= limits[0] &&
        value <= limits[1] &&
        (limits[2] !== "switch" || Number.isInteger(value)),
      "Value outside control bounds.",
    );
    r.p.writeFloatLE(value, offset + 4 * i);
    insist(r.p.readFloatLE(offset + 4 * i) === Math.fround(value), "Parameter readback failed.");
  }
}
async function factory(name: string) {
  insist(allowedStock.includes(name), "No supported local factory channel for this plug-in.");
  const state = await native("doctor", {});
  insist(typeof state.path === "string" && state.installed, "Locate Logic first.");
  const folder = join(state.path, "Contents/Resources/Project Templates/NewProject");
  for (const file of [
    "01 Hip Hop.logicx",
    "02 Electronic.logicx",
    "03 Songwriter.logicx",
    "06 Music For Picture.logicx",
  ]) {
    const bytes = await readLocal(join(folder, file, "Alternatives/000/ProjectData"), [""], 128 * 1024 * 1024);
    const list = parseRecords(bytes).records.filter(
      (x) => x.tag === "UCuA" && audioFX(x) && effectName(x) === name && x.header.readUInt16LE(4) === 4,
    );
    if (name === "Alchemy") {
      // Never trim the separate parameter archive in a legacy Alchemy chunk.
      // Restrict transplantation to complete, self-contained text preset states.
      const text = list.filter(
        (r) =>
          presetBlock(r).offset === 172 &&
          r.p[157] === 2 &&
          r.p.indexOf("<alchemypreset>") === 174 &&
          r.p[151] === 8,
      );
      if (!text.length) continue;
      return Buffer.concat([text[0].p, Buffer.alloc(4)]);
    }
    if (!list.length) continue;
    const r = list.sort((a, b) => a.p.length - b.p.length)[0];
    presetBlock(r);
    // Logic stores additional controller state before the current setting. Preserve
    // everything including that prefix. Only extend the v4 suffix to v5.
    return Buffer.concat([r.p, Buffer.alloc(4)]);
  }
  throw Error("The installed Logic templates do not expose this plug-in.");
}
const four = (s: string) => Buffer.from(s, "ascii").readUInt32BE();
async function pilot(name: string, op: Args) {
  const rack = name === "Pilot Rack",
    bridge = name === "Pilot Bridge",
    vital = name === "Vital",
    midi = name === "Pilot MIDI";
  insist(rack || bridge || vital || midi, "Unknown registered AU.");
  const subtype = midi ? "Plm2" : rack ? "PlRk" : bridge ? "Plb2" : "Vita",
    type = midi ? "aumi" : bridge ? "aufx" : "aumu",
    maker = vital ? "Tyte" : "LPil";
  const installed = await native("dictionary", { action: "units", query: name, limit: 160 });
  insist(
    (installed.units as Args[]).some((u) => u.name === name && stable(u.id) === stable([type, subtype, maker])),
    "Required Audio Unit not registered.",
  );
  const params = vital
    ? []
    : midi
      ? [0, 100, integer(op.tag, 1, 999)]
      : bridge
        ? [0, 0, 100, integer(op.tag, 1, 999)]
        : [integer(op.tag, 1, 999), 0, 0, 0, 0];
  const blob = Buffer.alloc(12 + params.length * 8);
  blob.writeUInt32BE(params.length, 8);
  params.forEach((v, i) => {
    blob.writeUInt32BE(i, 12 + i * 8);
    blob.writeFloatBE(v, 16 + i * 8);
  });
  let patch = "";
  if (vital || op.recipe) {
    insist(
      !bridge && !!op.recipe && !!op.snapshot,
      "Render and supply the complete Vital recipe with snapshot.",
    );
    const generated = await native("vital", {
      ...(op.recipe as Args),
      action: "render",
      snapshot: op.snapshot,
      _package: true,
    });
    insist(
      typeof generated._preset === "string",
      "Preset failed isolated verification. " + String(generated.message ?? ""),
    );
    const program = Buffer.from(generated._preset, "base64");
    insist(sha(program) === generated.presetSHA256, "Preset integrity failure.");
    patch =
      "<key>" +
      (vital ? "jucePluginState" : "PilotPatch1") +
      "</key><data>" +
      (vital ? Buffer.concat([program, Buffer.alloc(1)]) : program).toString("base64") +
      "</data>";
  }
  const xml = Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>' +
      (vital ? "" : "<key>data</key><data>" + blob.toString("base64") + "</data>") +
      patch +
      "<key>manufacturer</key><integer>" +
      four(maker) +
      "</integer><key>name</key><string>Untitled</string><key>subtype</key><integer>" +
      four(subtype) +
      "</integer><key>type</key><integer>" +
      four(type) +
      "</integer><key>version</key><integer>0</integer></dict></plist>\n",
  );
  const n = Math.ceil((xml.length + 1) / 4) * 4;
  const p = Buffer.alloc(172 + n + 20);
  p.writeUInt32LE(424);
  p[4] = 1;
  p.writeUInt16LE(0x1235, 10);
  p.set(bridge ? [2, 1, 1, 2] : [1, 0, 1, 2], 81);
  p[118] = bridge ? 2 : 0;
  p[119] = 2;
  p.write(name.slice(0, 11), 120, "ascii");
  p.writeUInt32LE(four(maker), 132);
  p.writeUInt32LE(four(type), 136);
  p.writeUInt32LE(four(subtype), 140);
  p[146] = 200;
  p[151] = bridge ? 0 : 8;
  p.writeUInt32LE(n, 152);
  p[156] = bridge ? 2 : 0;
  p.write("46ia", 166);
  p[170] = 1;
  if (midi) {
    p[4] = 2;
    p[83] = 0;
    p[84] = 0;
    p[119] = 0;
    p[151] = 2;
  }
  xml.copy(p, 172);
  return p;
}
export async function pluginEdit(m: Score, op: Args, previous?: Buffer) {
  const t = selectTrack(m, op.track);
  if (op.op === "pilotMidi") {
    const instrument = unique(
      t.plugins.filter((x) => audioFX(x) && x.p[6] === 0),
      "instrument",
    );
    const index =
      unique(
        t.plugins.filter((x) => x.p[4] === 5),
        "channel settings",
      ).header.readUInt16LE(18) - 2;
    const count = t.strip.p.readUInt16LE(26);
    insist(
      t.kind === "instrument" &&
        m.format.version === 2514 &&
        index >= 3 &&
        index < count &&
        t.strip.p.length === 201 + 4 * count &&
        !t.plugins.some((x) => x.p[4] === 2 || insertIndex(x) === index) &&
        !t.strip.p.readUInt32LE(132 + 4 * index),
      "Require a free MIDI FX slot on one instrument.",
    );
    const payload = await pilot("Pilot MIDI", op);
    const header = Buffer.from(instrument.header);
    header.writeUInt16LE(index, 18);
    Buffer.from(sha(t.id + "-midi").slice(0, 32), "hex").copy(payload, payload.length - 20);
    const x = { ...instrument, header, p: payload };
    const successor = t.plugins.find((v) => insertIndex(v) > index);
    insist(successor, "Unknown slot order.");
    m.rs.splice(m.rs.indexOf(successor), 0, x);
    t.plugins.splice(t.plugins.indexOf(successor), 0, x);
    t.strip.p.writeUInt32LE(1, 132 + 4 * index);
    return;
  }
  if (op.op === "send") {
    insist(t.kind === "audio" || t.kind === "instrument", "A send must start at a normal track.");
    const target = selectTrack(m, op.destination),
      bus = target.strip.p.readInt16LE(94);
    insist(
      target.kind === "aux" &&
        bus >= 1 &&
        bus < 255 &&
        target.strip.p.readInt16LE(92) === 0 &&
        t.strip.p.readInt16LE(92) === 0,
      "Use one existing bus feeding a direct stereo return.",
    );
    const send = integer(op.send, 1, 2) - 1;
    const slot = t.plugins.find((x) => insertIndex(x) === send);
    const donor =
      slot ??
      m.rs.find(
        (x) =>
          x.tag === "UCuA" &&
          x.p.length === 76 &&
          x.p[4] === 0 &&
          x.p[20] === bus + 1 &&
          x.p.subarray(60).equals(target.strip.p.subarray(-16)),
      );
    insist(
      donor &&
        donor.p.length === 76 &&
        donor.p[4] === 0 &&
        donor.p[20] === bus + 1 &&
        donor.p.subarray(60).equals(target.strip.p.subarray(-16)),
      "No verified send to this bus. Use an existing route.",
    );
    const level = integer(Math.round(90 * 2 ** 24 * 10 ** (Number(op.volumeDb) / 40)), 0, 0x7fffffff);
    insist(
      m.format.version === 2514 &&
        t.strip.p.readUInt16LE(26) >= 4 &&
        t.strip.p.length === 201 + 4 * t.strip.p.readUInt16LE(26),
      "Unsupported channel layout.",
    );
    if (!slot)
      insist(
        !t.plugins.some((x) => x.p[4] === 0 && x.p[20] === bus + 1) && !t.strip.p.readUInt32LE(132 + 4 * send),
        "Send already exists or is reserved.",
      );
    const r = slot ?? { ...donor, header: Buffer.from(donor.header), p: Buffer.from(donor.p) };
    r.p.writeUInt32LE(level, 24);
    r.p[17] = level >>> 24;
    if (!slot) {
      r.header.writeUInt16LE(serial(t.strip), 14);
      r.header.writeUInt16LE(send, 18);
      r.p[6] = send;
      Buffer.from(sha(t.id + "send" + send).slice(0, 32), "hex").copy(r.p, 44);
      t.strip.p.writeUInt32LE(1, 132 + 4 * send);
      m.rs.splice(m.rs.indexOf(t.strip) + 1, 0, r);
      t.plugins.unshift(r);
    }
    return;
  }
  const slot = integer(op.slot, 1, 15);
  const oldSlots = t.plugins.filter(audioFX).map(insertIndex);
  const chain = t.plugins.filter(audioFX).sort((a, b) => slotOf(t, a) - slotOf(t, b));
  insist(
    m.format.version === 2514 && ["audio", "instrument", "output", "aux"].includes(t.kind),
    "Use a Logic 13 channel.",
  );
  const first = t.kind === "instrument" ? 1 : 2;
  const at = slot - first;
  insist(
    at >= 0 &&
      at <= chain.length &&
      chain.every(
        (x, i) => slotOf(t, x) === i + first && insertIndex(x) === i + 2 && x.header.readUInt16LE(4) === 5,
      ),
    "Sparse or unrecognized channel strip. Preserve its chain.",
  );
  const old = chain[at];
  if (op.op !== "insert")
    insist(old && sha(old.p) === op.expectedPluginDigest, "Recheck target plug-in and digest.");
  if (op.op === "bypass") {
    insist(
      slot >= 2 && typeof op.enabled === "boolean" && [0, 1].includes(old.p[112]),
      "Choose a verified effect and explicit bypass state.",
    );
    old.p[112] = op.enabled ? 1 : 0;
    return;
  }
  if (op.op === "preset") {
    await loadPreset(old, op);
    return;
  }
  if (op.op === "parameters") {
    insist(Array.isArray(op.moves) && op.moves.length, "Choose bounded parameter edits.");
    if (effectName(old) === "Alchemy") adjustAlchemy(old, op.moves);
    else adjust(old, op.moves);
    return;
  }
  if (t.kind !== "output") {
    const automation = lanes(m.automation(t).p);
    insist(
      !automation.some((x) => Number(x.address.split("/")[0]) >= Math.min(slot, Number(op.toSlot ?? slot))),
      "The affected slot has automation. Relink it separately.",
    );
  }
  const name = String(op.plugin);
  if (op.op === "removePlugin" || op.op === "orderPlugin") {
    insist(slot >= 2, "Cannot remove an instrument here.");
    chain.splice(at, 1);
    if (op.op === "orderPlugin") chain.splice(integer(op.toSlot, 2, first + chain.length) - first, 0, old);
  } else {
    let payload: Buffer;
    if (op.op === "restorePlugin") {
      insist(previous, "Specify a previous version.");
      const prev = selectTrack(projectModel(previous), op.track);
      const saved = unique(
        prev.plugins.filter((r) => audioFX(r) && slotOf(prev, r) === slot),
        "saved plug-in",
      );
      insist(
        saved.header.readUInt16LE(4) === 5 && prev.kind === t.kind && saved.p.readUInt16LE(146) !== 65535,
        "Version mismatch.",
      );
      payload = Buffer.from(saved.p);
    } else {
      insist(
        (slot === 1) === ["Pilot Rack", "Vital", "Retro Synth", "Alchemy"].includes(name),
        "Wrong effect or instrument slot.",
      );
      payload = ["Pilot Rack", "Pilot Bridge", "Vital"].includes(name)
        ? await pilot(name, op)
        : await factory(name);
    }
    const sample =
      old ?? chain[0] ?? m.rs.find((r) => r.tag === "UCuA" && audioFX(r) && r.header.readUInt16LE(4) === 5);
    insist(sample, "One existing effect or instrument is required.");
    if (old && name === "Pilot Bridge" && effectName(old) === "Pilot Bridge") old.p.copy(payload, 0, 0, 152);
    const header = Buffer.from(sample.header);
    header.writeUInt16LE(serial(t.strip), 14);
    const newUnit = { ...sample, header, p: payload };
    if (op.op === "insert") {
      insist(slot > 1 && chain.length < 9, "Insert a supported effect into a free slot.");
      const id = Buffer.from(sha(stable([t.id, slot, name, chain.map((x) => sha(x.p))])).slice(0, 32), "hex");
      id[6] = (id[6] & 15) | 64;
      id[8] = (id[8] & 63) | 128;
      id.copy(payload, payload.length - 20);
      chain.splice(at, 0, newUnit);
    } else {
      old.p.copy(payload, payload.length - 20, old.p.length - 20);
      chain[at] = newUnit;
    }
  }
  const reserved = t.plugins.filter((x) => !audioFX(x));
  insist(
    chain.every((_, i) => !reserved.some((r) => insertIndex(r) === i + 2)),
    "Unsupported reserved slot.",
  );
  for (const x of t.plugins.filter(audioFX)) m.rs.splice(m.rs.indexOf(x), 1);
  chain.forEach((x, i) => {
    x.header.writeUInt16LE(i + 2, 18);
    x.p.writeUInt16LE(i, 6);
  });
  // Logic uses the channel strip slot table even when the plug-in
  // records themselves are present. A fresh stereo output has no table.
  const desc = t.strip.p;
  const count = desc.readUInt16LE(26);
  insist(
    (count === 0 || (count >= 4 && count <= 64)) &&
      desc.length === 201 + 4 * count &&
      (!count || chain.length + 2 <= count),
    "Unrecognized channel slot table.",
  );
  if (!count) {
    insist(
      !t.plugins.length && ["output", "aux"].includes(t.kind),
      "Prepare this channel before inserting effects.",
    );
    t.strip.p = Buffer.concat([desc.subarray(0, 132), Buffer.alloc(64), desc.subarray(132)]);
    t.strip.p.writeUInt16LE(16, 26);
  }
  for (const slot of oldSlots) {
    insist(slot < count, "Invalid plug-in slot.");
    t.strip.p.writeUInt32LE(0, 132 + 4 * slot);
  }
  for (const x of chain) t.strip.p.writeUInt32LE(1, 132 + 4 * insertIndex(x));
  const anchor = m.rs.indexOf(t.strip);
  insist(anchor >= 0, "Missing mixer channel.");
  m.rs.splice(anchor + 1, 0, ...chain);
  t.plugins = [...reserved, ...chain];
}
