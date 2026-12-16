import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { homedir } from "node:os";
import { native } from "./bridge.ts";
import { sha, readLocal, insist } from "./local.ts";
import { effectName, type RecordData, unique } from "./score-format.ts";
import type { Args } from "./catalog.ts";

export function presetBlock(r: RecordData) {
  const p = r.p,
    tail = r.header.readUInt16LE(4) === 5 ? 20 : 16,
    bytes = p.readUInt32LE(152),
    offset = p.length - tail - bytes;
  insist(bytes > 0 && offset >= 172, "Unknown plug-in payload.");
  return { tail, bytes, offset, data: p.subarray(offset, -tail) };
}
const keys = new Set([
  "F1Cut",
  "F1Res",
  "F1Drive",
  "F1FxMix",
  "F2Cut",
  "F2Res",
  "F2Drive",
  "F2FxMix",
  "FSerMix",
  "Volume",
  "Pan",
  "Amp",
  "Porto",
  "SVAVol",
  "SF1Cut",
  "SF2Cut",
  "SF3Cut",
  "AhdAttck",
  "AhdDecay",
  "AhdSustn",
  "AhdRelse",
  "AhdHold",
  "LfoRate",
  "LfoAttck",
  "LfoDelay",
  "LfoPhase",
]);
function alchemy(text: Buffer) {
  const s = new TextDecoder("utf8", { fatal: true }).decode(text);
  insist(
    s.startsWith("\r\n<alchemypreset>\r\nVersion = 166") && !s.includes("\0"),
    "Unsupported Alchemy preset revision.",
  );
  let block = "",
    offset = 0;
  const occurrences = new Map<string, number>(),
    rows: { field: string; raw: number; offset: number; size: number; writable: boolean }[] = [];
  for (const line of s.split("\n")) {
    const name = /^<([A-Za-z0-9_-]+)>\r?$/.exec(line)?.[1];
    if (name) {
      const n = (occurrences.get(name) ?? 0) + 1;
      occurrences.set(name, n);
      block = name + "." + n;
    }
    const m = /^([A-Za-z0-9-]+)(\s*=\s*)([-+]?[0-9]+(?:\.[0-9]+)?)(?:\s|$)/.exec(line);
    if (m && block) {
      const raw = Number(m[3]);
      if (Number.isFinite(raw))
        rows.push({
          field: block + "." + m[1],
          raw,
          offset: offset + m[1].length + m[2].length,
          size: m[3].length,
          writable: keys.has(m[1]) && /^[01]\.\d{4}$/.test(m[3]) && raw >= 0 && raw <= 1,
        });
    }
    offset += Buffer.byteLength(line) + 1;
  }
  const seen = new Set<string>(),
    duplicates = new Set<string>();
  for (const x of rows) {
    if (seen.has(x.field)) duplicates.add(x.field);
    seen.add(x.field);
  }
  return rows.filter((x) => !duplicates.has(x.field));
}
export function storedProgram(r: RecordData) {
  const { data } = presetBlock(r);
  const name = effectName(r);
  if (name === "Alchemy")
    return alchemy(data).map(({ field, raw, writable }) => ({
      field,
      raw,
      writable,
      ...(writable ? { min: 0, max: 1 } : {}),
    }));
  const key = name === "Vital" ? "jucePluginState" : name === "Pilot Rack" ? "PilotPatch1" : "";
  insist(key, "Choose an embedded synthesizer program.");
  const xml = data.toString("utf8");
  const base64 = new RegExp("<key>" + key + "</key>\\s*<data>([a-zA-Z0-9+/=\\s]+)</data>").exec(xml)?.[1];
  insist(base64 && base64.length < 12000000, "Missing embedded Vital state.");
  const program = JSON.parse(Buffer.from(base64, "base64").toString("utf8").replace(/\0+$/, ""));
  insist(program.settings && typeof program.settings === "object", "Unsupported Vital program.");
  return Object.entries(program.settings)
    .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
    .map(([field, raw]) => ({ field, raw, writable: false }));
}
export function adjustAlchemy(r: RecordData, moves: Args[]) {
  const { data } = presetBlock(r);
  const fields = alchemy(data);
  const seen = new Set<string>();
  for (const move of moves) {
    const x = unique(
      fields.filter((v) => v.field === move.field),
      "named Alchemy value",
    );
    const value = Number(move.value);
    insist(
      !seen.has(x.field) &&
        x.writable &&
        x.raw === move.expected &&
        value >= 0 &&
        value <= 1 &&
        Number(value.toFixed(4)) === value,
      "Use a distinct writable normalized field, exact prior value and up to four decimals.",
    );
    seen.add(x.field);
    data.write(value.toFixed(4), x.offset, x.size, "ascii");
  }
  const after = alchemy(data);
  for (const move of moves)
    insist(
      after.find((x) => x.field === move.field)?.raw === move.value,
      "Embedded Alchemy value not confirmed.",
    );
}
export async function loadPreset(r: RecordData, op: Args) {
  const plugin = effectName(r),
    instrument = plugin === "Alchemy" ? "alchemy" : "retro";
  insist(plugin === "Retro Synth" || plugin === "Alchemy", "Use a local Logic synth preset.");
  const d = await native("synth", { action: "presets", instrument, query: op.presetName, limit: 160 });
  const row = unique(
    (d.presets as Args[]).filter(
      (t) =>
        t.preset === op.preset && t.name === op.presetName && ["logic", "library"].includes(String(t.source)),
    ),
    "local installed factory preset",
  );
  const path = await realpath(String(row.path)),
    app = await native("doctor", {});
  const base =
    row.source === "logic"
      ? join(String(app.path), "Contents/Resources/Plug-In Settings", plugin)
      : join(homedir(), "Music/Logic Pro Library.bundle/Plug-In Settings", plugin);
  insist(path.startsWith((await realpath(base)) + sep), "Untrusted preset location.");
  let data = await readLocal(path, [instrument === "alchemy" ? ".acp" : ".pst"], 8 * 1024 * 1024);
  insist(sha(data) === op.presetDigest, "Check preset digest with logic_synth inspectPreset.");
  const old = presetBlock(r);
  if (instrument === "alchemy") {
    insist(
      old.offset === 172 && r.p[157] === 2 && alchemy(old.data).length > 0 && alchemy(data).length > 0,
      "Require a self-contained text Alchemy instance.",
    );
    data = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4, 32)]);
  } else {
    insist(
      data.readUInt32LE(0) === data.length &&
        [3644, 3648].includes(data.length) &&
        data.subarray(12, 24).equals(old.data.subarray(12, 24)) &&
        data.toString("ascii", 12, 20) === "GAMETSPP",
      "Unsupported or sample-based Retro Synth preset.",
    );
  }
  r.p = Buffer.concat([r.p.subarray(0, old.offset), data, r.p.subarray(-old.tail)]);
  r.p.writeUInt32LE(data.length, 152);
  r.p.fill(0, 14, 78);
  r.p.write("#Custom#", 14);
  insist(presetBlock(r).data.equals(data), "Stored preset verification failed.");
}
