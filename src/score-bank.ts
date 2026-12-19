// Offline, digest-pinned local programs. No AU is loaded here. An index's
// readback/peak fields are declarations from its author, not live evidence.
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, sep } from "node:path";
import type { Args } from "./catalog.ts";
import { insist, outsideBundles, readLocal, sha, stable } from "./local.ts";
import { integer } from "./score-events.ts";
import { effectName, presetBlock, type RecordData, type Score } from "./score-format.ts";
import { compatibleStock } from "./score-io.ts";

const programLimit = 8 * 1024 * 1024;
export const four = (s: string) => Buffer.from(s, "ascii").readUInt32BE();
const sampleTypes = [".wav", ".aif", ".aiff"];
const decode = (b: Buffer) => new TextDecoder("utf8", { fatal: true }).decode(b);

function object(value: unknown): Args {
  insist(value && typeof value === "object" && !Array.isArray(value), "Expected a program dictionary.");
  return value as Args;
}

function json(b: Buffer) {
  try {
    return object(JSON.parse(decode(b)));
  } catch {
    throw Error("Invalid program or bank JSON.");
  }
}

// Use the system plist reader, through stdin, without temporary files. The
// opaque AU parameter blob is not JSON. Omit it only from the analysis copy.
async function samplerPlist(bytes: Buffer, signal?: AbortSignal) {
  insist(bytes.length <= programLimit + 4, "Oversized sampler state.");
  const xml = decode(bytes).replace(/\0{1,4}$/, "");
  insist(
    /^\s*(?:<\?xml[^>]*>\s*)?(?:<!DOCTYPE plist PUBLIC "[^"]+" "http:\/\/www.apple.com\/DTDs\/PropertyList-1.0.dtd">\s*)?<plist\b/.test(
      xml,
    ) &&
      !/<!ENTITY|\x00/i.test(xml) &&
      /<\/plist>\s*$/.test(xml),
    "Require an XML Apple sampler preset.",
  );
  const copy = xml.replace(/<key>data<\/key>\s*<data>[\sa-zA-Z0-9+/=]*<\/data>/g, "<key>data</key><string/>");
  const text = await new Promise<string>((resolve, reject) => {
    const fail = () => reject(Error("Cannot decode the sampler property list."));
    const child = execFile(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", "-"],
      { maxBuffer: programLimit, timeout: 5000, signal },
      (error, stdout) => (error ? fail() : resolve(stdout)),
    );
    child.stdin!.on("error", fail).end(copy);
  });
  const plist = object(JSON.parse(text));
  insist(
    plist.type === four("aumu") &&
      plist.subtype === four("samp") &&
      plist.manufacturer === four("appl") &&
      plist.version === 0,
    "Incompatible Apple sampler identity.",
  );
  const refs = object(plist["file-references"]);
  const paths = new Set<string>();
  for (const [key, file] of Object.entries(refs)) {
    insist(
      /^Sample:\d+$/.test(key) &&
        typeof file === "string" &&
        isAbsolute(file) &&
        !file.startsWith("//") &&
        !/[\x00-\x1f]/.test(file) &&
        !file
          .split(sep)
          .some((v) => v === ".." || v === "." || /\.(logicx|logic|app|component|band)$/i.test(v)) &&
        sampleTypes.includes(extname(file).toLowerCase()),
      "Require local WAV or AIFF sample references outside projects.",
    );
    paths.add(file);
  }
  const layers = object(plist.Instrument).Layers;
  insist(Array.isArray(layers) && layers.length && layers.length <= 128, "Invalid sampler layers.");
  const zones = layers.flatMap((v, layer) => {
    const group = object(v).Zones;
    insist(Array.isArray(group) && group.length, "Missing sample zones.");
    return group.map((item) => {
      const z = object(item);
      const waveform = integer(z.waveform, 1, 0xffffffff, "Invalid waveform ID.");
      insist(
        z.enabled === true && Object.hasOwn(refs, "Sample:" + waveform),
        "Disabled or unresolved sample zone.",
      );
      const key = integer(z["min key"], 0, 127);
      const velocity = integer(z["min vel"] ?? 0, 0, 127);
      return {
        layer,
        waveform,
        root: integer(z["root key"], 0, 127),
        minKey: key,
        maxKey: integer(z["max key"], key, 127),
        minVelocity: velocity,
        maxVelocity: integer(z["max vel"] ?? 127, Math.max(velocity, 1), 127),
        writable: false,
      };
    });
  });
  insist(zones.length <= 8192 && paths.size <= 8192, "Too many sampler zones or files.");
  return { paths, zones };
}

async function sampleFile(path: string, signal?: AbortSignal) {
  const parent = await realpath(dirname(path));
  insist(
    !parent.split(sep).some((v) => /\.(logicx|logic|app|component|band)$/i.test(v)),
    "Keep sampler files outside project and app bundles.",
  );
  const b = await readLocal(path, sampleTypes, 128 * 1024 * 1024, signal);
  const wav = extname(path).toLowerCase() === ".wav";
  insist(
    b.length >= 44 &&
      (wav
        ? b.toString("latin1", 0, 4) === "RIFF" &&
          b.toString("latin1", 8, 12) === "WAVE" &&
          b.readUInt32LE(4) + 8 === b.length
        : b.toString("latin1", 0, 4) === "FORM" &&
          ["AIFF", "AIFC"].includes(b.toString("latin1", 8, 12)) &&
          b.readUInt32BE(4) + 8 === b.length),
    "Invalid sample container.",
  );
  let format = false,
    audio = false;
  for (let at = 12; at < b.length; ) {
    insist(at + 8 <= b.length, "Incomplete sample chunk.");
    const n = wav ? b.readUInt32LE(at + 4) : b.readUInt32BE(at + 4);
    const tag = b.toString("latin1", at, at + 4);
    insist(at + 8 + n <= b.length, "Incomplete sample data.");
    if (tag === (wav ? "fmt " : "COMM")) format = n >= (wav ? 16 : 18);
    if (tag === (wav ? "data" : "SSND")) audio = n > (wav ? 0 : 8);
    at += 8 + n + (n % 2);
  }
  insist(format && audio, "Missing sample format or data.");
  return { sha256: sha(b), bytes: b.length };
}

function samplerID(p: Buffer) {
  return (
    p.length >= 144 &&
    p.readUInt32LE(132) === four("appl") &&
    p.readUInt32LE(136) === four("aumu") &&
    p.readUInt32LE(140) === four("samp")
  );
}
function isSampler(r: RecordData) {
  return r.tag === "UCuA" && (effectName(r) === "AUSampler" || samplerID(r.p));
}
export async function samplerProgram(r: RecordData, signal?: AbortSignal) {
  insist(
    r.p[4] === 1 && samplerID(r.p) && [4, 5].includes(r.header.readUInt16LE(4)),
    "Unexpected sampler record.",
  );
  return samplerPlist(presetBlock(r).data, signal);
}

// Count physical records only. A shared lane may point at the same AU.
// Paths stay internal unless a caller explicitly collects the inventory.
export async function samplerDependencies(
  m: Score,
  signal?: AbortSignal,
  onSample?: (path: string, sha256: string, bytes: number) => void,
) {
  const instruments = m.rs.filter(isSampler);
  const paths = new Set<string>(),
    fingerprints: string[] = [],
    issues: string[] = [];
  let zones = 0,
    unsupported = 0,
    invalid = 0,
    missing = 0,
    checkedNotes = 0,
    uncoveredNotes = 0;
  for (const [i, r] of instruments.entries()) {
    signal?.throwIfAborted();
    fingerprints.push(sha(r.p));
    try {
      const state = await samplerProgram(r, signal);
      zones += state.zones.length;
      for (const p of state.paths) paths.add(p);
      // Compare stored note events once, before any MIDI FX or transposition.
      // Overlapping layers are valid. Only report gaps in the combined map.
      const covered = new Uint8Array(128 * 128);
      for (const z of state.zones)
        for (let pitch = z.minKey; pitch <= z.maxKey; pitch++)
          covered.fill(1, 128 * pitch + z.minVelocity, 128 * pitch + z.maxVelocity + 1);
      for (const c of m.clips) {
        if (!c.words || !c.track.plugins.includes(r)) continue;
        for (const { event } of c.words) {
          if (event.type !== "note") continue;
          checkedNotes++;
          if (!covered[128 * event.pitch! + event.velocity!]) uncoveredNotes++;
        }
      }
    } catch {
      signal?.throwIfAborted();
      invalid++;
      unsupported++;
      if (issues.length < 24) issues.push("Unsupported or invalid AUSampler state " + (i + 1));
    }
  }
  for (const [i, p] of [...paths].sort().entries()) {
    signal?.throwIfAborted();
    let sample;
    try {
      sample = await sampleFile(p, signal);
    } catch (e) {
      signal?.throwIfAborted();
      const absent = (e as NodeJS.ErrnoException).code === "ENOENT";
      if (absent) missing++;
      else invalid++;
      const reason = absent ? "Missing" : "Invalid or unreadable";
      if (issues.length < 24) issues.push(reason + " sample " + (i + 1));
      fingerprints.push(reason);
      continue;
    }
    fingerprints.push(sample.sha256);
    onSample?.(p, sample.sha256, sample.bytes);
  }
  return {
    instruments: instruments.length,
    unsupported,
    zones,
    files: paths.size,
    checkedNotes,
    uncoveredNotes,
    missing,
    invalid,
    digest: sha(stable({ fingerprints, zones, invalid, missing })),
    issues,
  };
}

// Some stock processors are only present in installed stereo channel strips.
// Neither the index nor a user-selected .cst alone is a trusted source.
async function stripDonor(row: Args, name: string) {
  const d = object(row.donor);
  insist(typeof d.path === "string" && isAbsolute(d.path), "Expected a stock strip path.");
  const base = await realpath(join(homedir(), "Music/Logic Pro Library.bundle/Patches"));
  const file = await realpath(d.path);
  insist(file.startsWith(base + sep), "Require an installed Logic patch.");
  const bytes = await readLocal(file, [".cst"], 16 * 1024 * 1024);
  const i = integer(d.offset, 0, bytes.length - 208, "Invalid strip offset.");
  const header = bytes.subarray(i, i + 36);
  const size = header.readUInt32LE(28);
  insist(
    sha(bytes) === d.sha &&
      header.toString("latin1", 0, 4) === "UCuA" &&
      header.readUInt16LE(4) === 4 &&
      header.readUInt16LE(6) === 14 &&
      header.readUInt32LE(32) === 0 &&
      size >= 188 &&
      i + 36 + size <= bytes.length,
    "Changed or incompatible stock strip.",
  );
  const p = bytes.subarray(i + 36, i + 36 + size);
  const record = { tag: "UCuA", header, p, role: 14, key: header.readUInt16LE(10) };
  insist(compatibleStock(record, name, 2), "Require the matching stereo Logic effect.");
  return Buffer.concat([p, Buffer.alloc(4)]);
}

function stereoPreset(name: string, p: Buffer, data: Buffer) {
  const header = Buffer.alloc(36);
  header.writeUInt16LE(5, 4);
  const record = { tag: "UCuA", header, p, role: 14, key: 0 };
  const { offset, data: old } = presetBlock(record);
  const component = p.readUInt32LE(140);
  insist(
    effectName(record) === name &&
      p.readUInt16LE(4) === 1 &&
      p[118] === 2 &&
      p[119] === 2 &&
      p.toString("latin1", 132, 136) === "GAME" &&
      p.readUInt16LE(144) === 0 &&
      offset === 172 + 12 * p.readUInt16LE(114) &&
      [old, data].every(
        (b) =>
          b.length >= 32 &&
          b.length % 4 === 0 &&
          b.readUInt32LE(0) === b.length &&
          b.toString("latin1", 12, 20) === "GAMETSPP" &&
          b.readUInt32LE(20) === component &&
          b.readUInt32LE(8) > 0 &&
          b.readUInt32LE(8) <= (b.length - 24) / 4,
      ),
    "Require matching stereo Logic effect and PST component.",
  );
  const result = Buffer.concat([p.subarray(0, offset), data, Buffer.alloc(20)]);
  result[112] = 0;
  result.writeUInt32LE(data.length, 152);
  insist(presetBlock({ ...record, p: result }).data.equals(data), "Logic effect readback failed.");
  return result;
}

export async function bankPreset(
  name: string,
  op: Args,
  input: number | undefined,
  loadStock: (name: string, input?: number) => Promise<Buffer>,
) {
  const key = op.preset,
    index = op.bankPath;
  insist(
    typeof key === "string" &&
      /^[A-Za-z0-9_-]{1,64}$/.test(key) &&
      typeof index === "string" &&
      isAbsolute(index) &&
      outsideBundles(index) &&
      typeof op.bankDigest === "string" &&
      typeof op.presetDigest === "string" &&
      !op.recipe &&
      !op.snapshot,
    "Supply a local bankPath, bankDigest, preset key and presetDigest without a recipe.",
  );
  const directory = await realpath(dirname(index));
  insist(outsideBundles(directory), "Keep the program bank outside bundles.");
  const raw = await readLocal(index, [".json"], 4 * 1024 * 1024);
  insist(sha(raw) === op.bankDigest, "Bank digest changed.");
  const rows = json(raw);
  insist(Object.hasOwn(rows, key), "Unknown program key.");
  const row = object(rows[key]);
  const sampler = name === "AUSampler",
    vital = name === "Vital";
  const extension = sampler ? ".aupreset" : vital ? ".vital" : ".pst";
  insist(
    name === row.name &&
      row.sha === op.presetDigest &&
      typeof row.file === "string" &&
      /^[a-zA-Z0-9_-][a-zA-Z0-9_ .-]{0,159}$/.test(row.file) &&
      extname(row.file).toLowerCase() === extension,
    "Check the selected program name, file type and digest.",
  );
  const data = await readLocal(join(directory, row.file), [extension], programLimit);
  insist(sha(data) === row.sha, "Preset digest changed.");
  if (sampler || vital) {
    insist(
      input === 0 &&
        !row.donor &&
        row.readback === true &&
        typeof row.peak === "number" &&
        row.peak > 0 &&
        row.peak < 10,
      "Require an instrument with isolated readback and a nonzero measured peak.",
    );
    if (sampler) {
      const { paths, zones } = await samplerPlist(data);
      insist(row.zones === zones.length, "Sampler zone count differs from the bank.");
      for (const file of paths)
        await sampleFile(file).catch(() => {
          throw Error("Missing or invalid sampler file.");
        });
    } else {
      const program = json(data),
        settings = object(program.settings);
      insist(
        program.synth_version === "1.6.4" &&
          Array.isArray(settings.wavetables) &&
          settings.wavetables.length === 3 &&
          settings.wavetables.every((v) => Array.isArray(object(v).groups)) &&
          typeof settings.volume === "number" &&
          Number.isFinite(settings.volume),
        "Require a supported Vital 1.6.4 program.",
      );
    }
    return data;
  }
  insist(input === 2, "Require a confirmed stereo input for a Logic effect preset.");
  return stereoPreset(name, row.donor ? await stripDonor(row, name) : await loadStock(name, input), data);
}
