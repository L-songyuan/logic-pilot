import { type Args } from "./catalog.ts";
import { insist, stable } from "./local.ts";
import { effectName, type RecordData, presetBlock } from "./score-format.ts";

type Range = [number, number, string];
function range(key: string): Range | undefined {
  if (/^osc_[123]_transpose$/.test(key)) return [-48, 48, "semitones"];
  if (/^osc_[123]_wave_frame$/.test(key)) return [0, 255, "frame"];
  if (/^osc_[123]_unison_voices$/.test(key)) return [1, 16, "voices"];
  if (/^osc_[123]_unison_detune$/.test(key)) return [0, 8, "detune"];
  if (/^(osc_[1-3]|filter_[12]|reverb|delay|chorus)_on$/.test(key)) return [0, 1, "switch"];
  if (/^filter_[12]_cutoff$/.test(key)) return [10, 134, "pitch"];
  if (/^filter_[12]_drive$/.test(key)) return [0, 18, "dB"];
  if (/^env_[1-6]_(attack|decay|release|hold|delay)$/.test(key)) return [0, 2, "time"];
  if (/^(osc_[1-3]_(tune|pan)|modulation_([1-9]|[12][0-9]|3[0-2])_amount)$/.test(key))
    return [-1, 1, "bipolar"];
  if (
    /^(osc_[1-3]_(level|phase|stereo_spread|random_phase|unison_blend)|filter_[12]_(resonance|mix)|macro_control_[1-4]|env_[1-6]_sustain|lfo_[1-8]_phase|(reverb|delay|chorus)_dry_wet|reverb_size)$/.test(
      key,
    )
  )
    return [0, 1, "normalized"];
  if (key === "delay_feedback") return [0, 0.85, "normalized"];
}
function state(r: RecordData) {
  const name = effectName(r);
  insist(name === "Pilot Rack" || name === "Vital", "Choose a saved Vital instrument.");
  const { data, offset, tail } = presetBlock(r);
  const xml = new TextDecoder("utf8", { fatal: true }).decode(data).replace(/\0+$/, "");
  const key = name === "Vital" ? "jucePluginState" : "PilotPatch1";
  const hits = [
    ...xml.matchAll(new RegExp("<key>" + key + "</key>\\s*<data>([a-zA-Z0-9+/=\\s]+)</data>", "g")),
  ];
  insist(hits.length === 1 && hits[0][1].length < 12000000, "Require one known embedded Vital program.");
  const b = Buffer.from(hits[0][1], "base64");
  const json = new TextDecoder("utf8", { fatal: true }).decode(b).replace(/\0+$/, "");
  const preset = JSON.parse(json);
  insist(
    preset?.settings && typeof preset.settings === "object" && !Array.isArray(preset.settings),
    "Unknown Vital preset shape.",
  );
  const settings: Args = preset.settings;
  return { xml, body: hits[0][1], offset, tail, nul: b.at(-1) === 0, preset, settings };
}
export function vitalProgram(r: RecordData) {
  const { preset, settings } = state(r);
  return Object.entries(settings).flatMap(([field, raw]) => {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return [];
    const bounds = range(field);
    const writable = preset.synth_version === "1.6.4" && !!bounds;
    const value =
      bounds?.[2] === "time"
        ? { ms: 1000 * raw ** 4 }
        : bounds?.[2] === "pitch"
          ? { Hz: 440 * 2 ** ((raw - 69) / 12) }
          : bounds?.[2] === "detune"
            ? { percent: raw ** 2 }
            : undefined;
    const i = /^modulation_(\d+)_amount$/.exec(field);
    const link = i && (settings.modulations as Args[] | undefined)?.[Number(i[1]) - 1];
    const route =
      link && link.source && link.destination
        ? { source: link.source, destination: link.destination }
        : undefined;
    return [
      {
        field,
        raw,
        writable,
        ...(bounds ? { min: bounds[0], max: bounds[1], unit: bounds[2] } : {}),
        physical: value,
        route,
      },
    ];
  });
}
export function adjustVital(r: RecordData, moves: Args[]) {
  const s = state(r);
  insist(
    s.preset.synth_version === "1.6.4" && s.offset >= 172 && s.tail === 20,
    "Unsupported Vital state version.",
  );
  const seen = new Set<string>();
  for (const move of moves) {
    const field = String(move.field),
      rule = range(field),
      old = s.settings[field];
    insist(
      rule && !seen.has(field) && typeof old === "number" && old === move.expected,
      "Verify each named Vital field and its exact current raw value.",
    );
    seen.add(field);
    const value = Number(move.value);
    let raw = value;
    if (move.unit && move.unit !== "raw") {
      if (rule[2] === "time" && move.unit === "ms") raw = (value / 1000) ** 0.25;
      else if (rule[2] === "pitch" && move.unit === "Hz") raw = 69 + 12 * Math.log2(value / 440);
      else if (rule[2] === "detune" && move.unit === "percent") raw = Math.sqrt(value);
      else throw Error("Wrong physical unit for Vital parameter.");
    }
    insist(
      Number.isFinite(raw) &&
        raw >= rule[0] &&
        raw <= rule[1] &&
        (!["semitones", "voices", "switch"].includes(rule[2]) || Number.isInteger(raw)),
      "Vital value outside the supported range.",
    );
    s.settings[field] = Math.fround(raw);
  }
  // Preserve the existing AU class info, all modulation routes, wavetables,
  // sample data and opaque state. Never instantiate a program from client JSON.
  const text = JSON.stringify(s.preset) + (s.nul ? "\0" : "");
  const blob = Buffer.from(text).toString("base64");
  insist(blob.length < 12000000, "Vital state too large.");
  const xml = Buffer.from(s.xml.replace(s.body, blob));
  const n = Math.ceil((xml.length + 1) / 4) * 4;
  const result = Buffer.concat([
    r.p.subarray(0, s.offset),
    xml,
    Buffer.alloc(n - xml.length),
    r.p.subarray(-s.tail),
  ]);
  result.writeUInt32LE(n, 152);
  r.p = result;
  insist(stable(state(r).preset) === stable(s.preset), "Embedded Vital program did not round-trip.");
}
