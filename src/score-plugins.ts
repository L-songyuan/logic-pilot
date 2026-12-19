import { homedir } from "node:os";
import { bankPreset, four, samplerProgram } from "./score-bank.ts";
import { adjustVital } from "./score-vital.ts";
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
  compressorKey,
} from "./score-format.ts";
import { integer } from "./score-events.ts";
import { lanes } from "./score-automation.ts";
import { compatibleStock, insertInput, repairChromaVerb } from "./score-io.ts";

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
  "Multipr",
  "AdLimit",
];
export const stockNames: Record<string, string> = {
  "St-Delay": "Stereo Delay",
  Amp: "Amp Designer",
  "Bass Amp": "Bass Amp Designer",
  ClipDist: "Clip Distortion",
  DirMix: "Direction Mixer",
  AdLimit: "Adaptive Limiter",
  Multipr: "Multipressor",
  "Space D": "Space Designer",
};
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
const orderedChain = (t: Track) => t.plugins.filter(audioFX).sort((a, b) => slotOf(t, a) - slotOf(t, b));

// Report each physical strip once. A summing stack is edited via its return.
export function stereoConflicts(m: Score) {
  const channels = [...m.tracks.filter((t) => t.kind === "instrument" || t.kind === "audio"), ...returns(m)];
  try {
    channels.push(bus(m));
  } catch {
    /* Some files have no recognized stereo output. */
  }
  const seen = new Set<RecordData>();
  return channels.flatMap((t) => {
    if (seen.has(t.strip)) return [];
    seen.add(t.strip);
    const chain = orderedChain(t);
    return chain.flatMap((r, at) => {
      if (
        effectName(r) !== "ChromaVerb" ||
        r.p[118] !== 1 ||
        r.p[119] !== 2 ||
        insertInput(m, t, chain, at) !== 2
      )
        return [];
      return [
        {
          track: t.id,
          slot: slotOf(t, r),
          plugin: "ChromaVerb",
          expectedPluginDigest: sha(r.p),
          bypass: r.p[112] === 1,
        },
      ];
    });
  });
}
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
export function bounds(plugin: string, index: number): Limits | undefined {
  // Only publish bounded numeric fields with a known raw representation.
  // Selectors with sparse or mode-dependent enum values stay read-only.
  if (plugin === "Retro Synth") {
    if ([401, 501, 603, 653].includes(index)) return [0, 1, "switch"];
    if ([11, 12, 103, 209, 210, 403, 404, 405, 406, 407, 504, 606, 656, 704, 706, 804, 806].includes(index))
      return [0, 1, "normalized"];
    if ([105, 107, 208, 408].includes(index)) return [-1, 1, "bipolar"];
    if ([702, 703, 705, 802, 803, 805].includes(index)) return [0, 10000, "ms"];
    if ([3, 307].includes(index)) return [-24, 24, "semitones"];
    if (index === 308) return [-50, 50, "cents"];
    if (index === 5) return [-48, 0, "dB"];
  }
  if (plugin === "Multipr") {
    if ([7, 18, 29, 40, 5, 16, 27, 38].includes(index)) return [-50, 0, "dB"];
    if ([8, 19, 30, 41, 6, 17, 28, 39].includes(index)) return [1, 10, "ratio"];
    if ([9, 20, 31, 42, 46].includes(index)) return [-18, 6, "dB"];
    if ([10, 21, 32, 43].includes(index)) return [0, 100, "ms"];
    if ([11, 22, 33, 44].includes(index)) return [5, 1000, "ms"];
    if ([2, 13, 24].includes(index)) return [40, 16000, "Hz"];
    if (index >= 49 && index <= 52) return [0, 1, "switch"];
  }
  if (plugin === "Phat FX") {
    if ([1, 13, 26, 37, 46, 55, 173, 174, 210, 220, 230].includes(index)) return [0, 1, "switch"];
    if ([2, 3, 4, 5, 6, 15, 17, 19, 28, 29, 30, 31, 38, 47, 56, 65, 66, 175, 176].includes(index))
      return [0, 1, "normalized"];
  }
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
      11: [-20, 0, "dB"],
      12: [0, 1, "switch"],
      13: [0, 1, "switch"],
      15: [0, 1, "switch"],
      17: [40, 16000, "Hz"],
      18: [0.5, 8, "Q"],
      19: [-12, 12, "dB"],
      24: [0, 100, "%"],
    },
    ChromaVerb: {
      0: [0, 100, "%"],
      1: [0, 100, "%"],
      3: [0, 200, "ms"],
      5: [0.1, 10, "s"],
      8: [0, 100, "%"],
      9: [0, 100, "%"],
      7: [0, 100, "%"],
      10: [0, 100, "%"],
      11: [0, 100, "%"],
      12: [0, 100, "%"],
      13: [0, 1, "switch"],
      14: [20, 300, "Hz"],
      18: [0, 100, "%"],
    },
    "St-Delay": {
      0: [0, 100, "%"],
      1: [0, 100, "%"],
      2: [1, 1500, "ms"],
      3: [1, 1500, "ms"],
      4: [0, 80, "%"],
      5: [0, 80, "%"],
      6: [0, 60, "%"],
      7: [0, 60, "%"],
      10: [0, 1, "switch"],
    },
    "Tape Delay": {
      3: [0, 80, "%"],
      4: [200, 20000, "Hz"],
      5: [20, 4000, "Hz"],
      19: [0, 100, "%"],
      20: [0, 100, "%"],
    },
    Limiter: { 0: [0, 6, "dB"], 4: [-6, 0, "dB"] },
    Gain: { 4: [-36, 6, "dB"] },
    AdLimit: { 1: [0, 6, "dB"], 2: [-6, 0, "dB"], 4: [20, 100, "ms"], 5: [0, 1, "switch"] },
    DirMix: { 1: [-90, 90, "degrees"], 2: [0, 2, "ratio"] },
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
  if (plugin === "AUSampler") {
    const { zones, paths } = await samplerProgram(r);
    const offset = Number(a.offset ?? 0),
      end = offset + Number(a.limit ?? 80);
    return {
      plugin,
      slot: a.slot,
      expectedPluginDigest: sha(r.p),
      files: paths.size,
      total: zones.length,
      offset,
      parameters: zones.slice(offset, end),
      more: end < zones.length,
      nextOffset: end < zones.length ? end : undefined,
      scope: "Stored Apple sampler zones only. Sample availability requires an asset audit.",
    };
  }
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
      more: offset + Number(a.limit ?? 80) < rows.length,
      nextOffset: offset + Number(a.limit ?? 80) < rows.length ? offset + Number(a.limit ?? 80) : undefined,
      scope:
        "Stored base settings, not modulated or live values. Use bounded named fields with exact raw expected values. Only Vital supports physical unit moves.",
    };
  }
  const { values } = fields(r);
  const dictionary = await native("dictionary", {
    action: "logic",
    plugin: stockNames[plugin] ?? plugin,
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
    more: start + Number(a.limit ?? 80) < filtered.length,
    nextOffset: start + Number(a.limit ?? 80) < filtered.length ? start + Number(a.limit ?? 80) : undefined,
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
      name +
        " index " +
        i +
        ": current raw " +
        values[i] +
        ", expected " +
        move.expected +
        (used.has(i)
          ? ", duplicate edit"
          : limits
            ? ", writable " + limits.join(" ")
            : ", no writable mapping"),
    );
    used.add(i);
    const value = Number(move.value);
    insist(
      Number.isFinite(value) &&
        value >= limits[0] &&
        value <= limits[1] &&
        (!["switch", "semitones"].includes(limits[2]) || Number.isInteger(value)),
      name + " index " + i + ": raw " + value + " outside " + limits.join(" ") + ".",
    );
    r.p.writeFloatLE(value, offset + 4 * i);
    insist(r.p.readFloatLE(offset + 4 * i) === Math.fround(value), "Parameter readback failed.");
  }
}
async function factory(name: string, input?: number): Promise<Buffer> {
  insist(allowedStock.includes(name), "No supported local factory channel for this plug-in.");
  if (name === "ChromaVerb")
    insist(
      input === 1 || input === 2,
      "Cannot establish mono or stereo input for ChromaVerb. Check the upstream channel.",
    );
  const state = await native("doctor", {});
  insist(typeof state.path === "string" && state.installed, "Locate Logic first.");
  const folder = join(state.path, "Contents/Resources/Project Templates/NewProject");
  if (name === "AdLimit" || name === "Multipr") {
    const label = stockNames[name];
    const preset = await readLocal(
      join(state.path, "Contents/Resources/Library.bundle/Plug-In Settings", label, "#default.pst"),
      [".pst"],
      1024 * 1024,
    );
    const component = name === "AdLimit" ? 193 : 194;
    insist(
      preset.length >= 44 &&
        preset.length === preset.readUInt32LE(0) &&
        preset.toString("ascii", 12, 20) === "GAMETSPP" &&
        preset.readUInt32LE(20) === component,
      "Unrecognized local processor preset.",
    );
    const donor = await factory("Limiter", input);
    const front = Buffer.from(donor.subarray(0, 172));
    front.fill(0, 120, 132);
    front.write(name, 120, "ascii");
    front.writeUInt32LE(component, 140);
    front.writeUInt16LE(component - 146, 146);
    front.writeUInt32LE(preset.length, 152);
    // Controller mappings live before the PST (12 bytes per entry). The
    // donor may have a mapping; neither its count nor ID belongs to the new
    // processor. A nonzero count would consume the preset as a mapping.
    front[112] = 0;
    front.writeUInt32LE(0, 114);
    return Buffer.concat([front, preset, Buffer.alloc(20)]);
  }
  for (const file of [
    "01 Hip Hop.logicx",
    "02 Electronic.logicx",
    "03 Songwriter.logicx",
    "06 Music For Picture.logicx",
  ]) {
    const bytes = await readLocal(
      join(folder, file, "Alternatives/000/ProjectData"),
      [""],
      128 * 1024 * 1024,
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!bytes) continue;
    const list = parseRecords(bytes).records.filter((x) => compatibleStock(x, name, input));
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
  throw Error(
    "No compatible factory " + name + " for the requested channel layout. Check the installed Logic templates.",
  );
}
async function pilot(name: string, op: Args, custom?: Buffer, run = native) {
  const rack = name === "Pilot Rack",
    bridge = name === "Pilot Bridge",
    vital = name === "Vital",
    sampler = name === "AUSampler",
    midi = name === "Pilot MIDI";
  insist(
    rack || bridge || vital || midi || (sampler && custom),
    "Require an indexed AUSampler preset or a known AU.",
  );
  const subtype = sampler ? "samp" : midi ? "Plm2" : rack ? "PlRk" : bridge ? "Plb2" : "Vita",
    type = midi ? "aumi" : bridge ? "aufx" : "aumu",
    maker = sampler ? "appl" : vital ? "Tyte" : "LPil";
  const installed = await run("dictionary", { action: "units", query: name, limit: 160 });
  insist(
    installed.status === "observed" &&
      Array.isArray(installed.units) &&
      installed.units.some(
        (u) => (sampler || u.name === name) && stable(u.id) === stable([type, subtype, maker]),
      ),
    "Required Audio Unit not registered.",
  );
  if (sampler && custom) return unitPayload(name, maker, type, subtype, custom);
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
    let program = custom;
    if (!program) {
      insist(
        !bridge && !!op.recipe && !!op.snapshot,
        "Render and supply the complete Vital recipe with snapshot.",
      );
      const generated = await run("vital", {
        ...(op.recipe as Args),
        action: "render",
        snapshot: op.snapshot,
        _package: true,
      });
      insist(
        typeof generated._preset === "string",
        "Preset failed isolated verification. " + String(generated.message ?? ""),
      );
      program = Buffer.from(generated._preset, "base64");
      insist(sha(program) === generated.presetSHA256, "Preset integrity failure.");
    }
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
  return unitPayload(name, maker, type, subtype, xml);
}
function unitPayload(name: string, maker: string, type: string, subtype: string, xml: Buffer) {
  const bridge = name === "Pilot Bridge",
    midi = name === "Pilot MIDI";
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
  insist(p.subarray(172, 172 + xml.length).equals(xml), "AU envelope readback failed.");
  return p;
}
// Only use the verified installed starter when this project has no usable
// send record. Transfer no routing identity from the starter to the song.
async function templateSend(m: Score, t: Track, target: Track, run: typeof native) {
  insist(
    t.strip.key === target.strip.key && insertInput(m, target, [], 0) === 2,
    "Require a verified stereo return for a template send.",
  );
  const { readTemplate } = await import("./template.ts");
  const { stereoFolder, projectCore } = await import("./direct-template.ts");
  const path = join(homedir(), "Music/Logic Pilot/Templates", stereoFolder);
  const { manifest, source } = await readTemplate(path, undefined, (name, args, signal) =>
    run(name, { ...args, requireSaved: true }, signal),
  );
  const data = await readLocal(join(source, projectCore), [""], 128 * 1024 * 1024);
  insist(
    manifest.kind === "template" && sha(data) === manifest.package.projectDataSHA256,
    "Check the saved stereo template.",
  );
  return selectTemplateSend(projectModel(data), t.strip.key);
}

function selectTemplateSend(m: Score, key: number) {
  insist(m.format.version === 2514, "Unsupported stereo template.");
  const aux = returns(m).filter(
    (t) =>
      t.strip.key === key &&
      t.strip.p.readUInt16LE(94) === 1 &&
      t.strip.p.readInt16LE(92) === 0 &&
      insertInput(m, t, [], 0) === 2,
  );
  const target = unique(aux, "stereo template return");
  const donor = m.tracks
    .flatMap((t) => t.plugins)
    .find(
      (x) =>
        x.key === key &&
        x.tag === "UCuA" &&
        x.header.readUInt16LE(4) === 5 &&
        x.p.length === 76 &&
        x.p.readUInt16LE(4) === 0 &&
        insertIndex(x) < 2 &&
        x.p.readUInt16LE(6) === insertIndex(x) &&
        x.p[16] === 1 &&
        x.p.readUInt16LE(20) === 2 &&
        x.p.subarray(60).equals(target.strip.p.subarray(-16)),
    );
  insist(donor, "No verified stereo template send.");
  return donor;
}

// Scope the cache to one preview or commit. Never reuse an edited UUID,
// parameter payload or mono donor for another slot in the same batch.
export function stockLoader(load = factory) {
  const states = new Map<string, Buffer>();
  return async (name: string, input?: number) => {
    const key = name + "/" + input;
    let state = states.get(key);
    if (!state) {
      state = await load(name, input);
      states.set(key, state);
    }
    return Buffer.from(state);
  };
}
export async function pluginEdit(m: Score, op: Args, previous?: Buffer, loadStock = factory, run = native) {
  const bank = op.bankPath !== undefined || op.bankDigest !== undefined;
  const loading = op.op === "insert" || op.op === "replacePlugin";
  insist(!bank || loading, "Use bank programs with insert or replacePlugin.");
  insist(
    !loading || bank || (op.preset === undefined && op.presetDigest === undefined),
    "Provide bankPath and bankDigest for a custom program.",
  );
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
    const payload = await pilot("Pilot MIDI", op, undefined, run);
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
  if (op.op === "send" || op.op === "removeSend") {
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
    const routed = unique(
      m.rs.filter(
        (r) =>
          r.tag === "OCuA" &&
          r.key === target.strip.key &&
          r.p[4] === 69 &&
          r.p.readUInt16LE(6) === bus - 1 &&
          r.p.subarray(-48, -32).equals(target.strip.p.subarray(-16)),
      ),
      "return bus identity",
    );
    if (op.op === "removeSend") {
      insist(
        !m.rs.some((x) => x.tag === "UCuA" && compressorKey(x)?.bus === bus),
        "Disable linked compressor sidechains before removing their trigger send.",
      );
      insist(
        slot &&
          slot.p.length === 76 &&
          slot.p[4] === 0 &&
          slot.p[20] === bus + 1 &&
          slot.p.subarray(60).equals(routed.p.subarray(-48, -32)) &&
          !lanes(m.automation(t).p).some((x) => x.address === "0/" + (28 + send)),
        "Match the exact unautomated send before removal.",
      );
      t.plugins.splice(t.plugins.indexOf(slot), 1);
      m.rs.splice(m.rs.indexOf(slot), 1);
      t.strip.p.writeUInt32LE(0, 132 + 4 * send);
      return;
    }
    const donor =
      slot ??
      m.rs.find(
        (x) =>
          x.tag === "UCuA" &&
          x.p.length === 76 &&
          x.p[4] === 0 &&
          x.p[20] === bus + 1 &&
          x.p.subarray(60).equals(target.strip.p.subarray(-16)),
      ) ??
      m.rs.find(
        (x) => x.key === t.strip.key && x.tag === "UCuA" && x.p[4] === 0 && x.p.length === 76 && x.p[16] === 1,
      ) ??
      (await templateSend(m, t, target, run));
    insist(
      donor &&
        donor.p.length === 76 &&
        donor.p[4] === 0 &&
        (!slot || (donor.p[20] === bus + 1 && donor.p.subarray(60).equals(target.strip.p.subarray(-16)))),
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
    if (typeof op.preFader === "boolean") r.p[16] = op.preFader ? 0 : 1;
    if (!slot) {
      r.header.writeUInt16LE(serial(t.strip), 14);
      r.header.writeUInt16LE(send, 18);
      r.p[6] = send;
      r.p.writeUInt16LE(bus + 1, 20);
      target.strip.p.subarray(-16).copy(r.p, 60);
      const uid = Buffer.from(sha(t.id + "send" + send + ":" + bus).slice(0, 32), "hex");
      uid[6] = 16 | (uid[6] & 15);
      uid[8] = 128 | (uid[8] & 63);
      uid.copy(r.p, 44);
      t.strip.p.writeUInt32LE(1, 132 + 4 * send);
      const at = t.plugins.filter((x) => insertIndex(x) < send).length;
      m.rs.splice(m.rs.indexOf(t.strip) + 1 + at, 0, r);
      t.plugins.splice(at, 0, r);
    }
    return;
  }
  const slot = integer(op.slot, 1, 15);
  const oldSlots = t.plugins.filter(audioFX).map(insertIndex);
  const chain = orderedChain(t);
  insist(
    m.format.version === 2514 &&
      (["audio", "instrument", "output", "aux"].includes(t.kind) ||
        (t.kind === "stack" && returns(m).filter((aux) => aux.strip === t.strip).length === 1)),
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
  if (op.op === "repairStereo") {
    insist(
      (op.plugin === undefined || op.plugin === "ChromaVerb") &&
        effectName(old) === "ChromaVerb" &&
        slot >= 2 &&
        insertInput(m, t, chain, at) === 2,
      "Only repair ChromaVerb on a confirmed stereo feed.",
    );
    repairChromaVerb(old, await loadStock("ChromaVerb", 2));
    return;
  }
  if (op.op === "sidechain") {
    const previous = compressorKey(old);
    insist(
      previous && previous.kind !== "other" && ["audio", "instrument"].includes(t.kind),
      "Use a recognized Compressor on an audio or instrument channel.",
    );
    if (op.enabled === false) {
      insist(
        !op.sourceTrack && op.bus === undefined && previous.kind !== "internal",
        "Disable an existing external key without selecting a source.",
      );
      old.p.writeUInt16LE(0, 144);
    } else {
      const key = selectTrack(m, op.sourceTrack);
      insist(
        op.enabled === true &&
          key.slot !== t.slot &&
          ["audio", "instrument"].includes(key.kind) &&
          m.tracks.filter((x) => x.slot === key.slot).length === 1 &&
          key.strip.key === t.strip.key,
        "Choose an independent, unique key track.",
      );
      const index = integer(op.bus, 1, 254);
      const destination = unique(
        returns(m).filter((x) => x.strip.p.readUInt16LE(94) === index),
        "sidechain bus return",
      );
      const send = unique(
        key.plugins.filter(
          (x) =>
            x.p.length === 76 &&
            x.p[4] === 0 &&
            x.p[20] === index + 1 &&
            x.p.subarray(60).equals(destination.strip.p.subarray(-16)),
        ),
        "source send to the sidechain bus",
      );
      insist(
        send.p.readUInt32LE(24) > 0 &&
          !t.plugins.some((x) => x.p[4] === 0 && x.p[20] === index + 1) &&
          !m.tracks.some(
            (x) => x.slot !== key.slot && x.plugins.some((y) => y.p[4] === 0 && y.p[20] === index + 1),
          ) &&
          !m.tracks.some((x) => x.strip.p.readInt16LE(92) === index),
        "Use a dedicated bus with a single enabled key source and no feedback.",
      );
      old.p[144] = 69;
      old.p[145] = index - 1;
    }
    return;
  }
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
    if (["Pilot Rack", "Vital"].includes(effectName(old)!)) adjustVital(old, op.moves);
    else {
      insist(
        (op.moves as Args[]).every((x) => !x.unit || x.unit === "raw"),
        "Use a raw value for this stored field.",
      );
      if (effectName(old) === "Alchemy") adjustAlchemy(old, op.moves);
      else adjust(old, op.moves);
    }
    return;
  }
  if (t.kind !== "output") {
    const automation = lanes(m.automation(t).p);
    insist(
      !automation.some((x) => Number(x.address.split("/")[0]) >= Math.min(slot, Number(op.toSlot ?? slot))),
      "The affected slot has automation. Relink it separately.",
    );
  }
  const name = Object.keys(stockNames).find((k) => stockNames[k] === op.plugin) ?? String(op.plugin);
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
        (slot === 1) === ["Pilot Rack", "Vital", "Retro Synth", "Alchemy", "AUSampler"].includes(name),
        "Wrong effect or instrument slot.",
      );
      const input = insertInput(m, t, chain, at);
      if (bank) {
        const program = await bankPreset(name, op, input, loadStock);
        payload = slot === 1 ? await pilot(name, op, program, run) : program;
      } else {
        payload = ["Pilot Rack", "Pilot Bridge", "Vital", "AUSampler"].includes(name)
          ? await pilot(name, op, undefined, run)
          : await loadStock(name, input);
      }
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
      !t.plugins.length && ["output", "aux", "stack"].includes(t.kind),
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
  // A summing stack and its aux reference the same strip. A replacement
  // changes the record objects, so refresh the arrangement view as well.
  for (const row of m.tracks) if (row.strip === t.strip) row.plugins = t.plugins;
}
