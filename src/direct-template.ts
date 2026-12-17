import { join } from "node:path";
import { lstat, rename, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  type RecordData,
  type Score,
  effectName,
  serial,
  insertIndex,
  projectModel,
  pack,
  presetBlock,
  unique,
} from "./score-format.ts";
import { insist, readLocal, sha, stable, saveNew } from "./local.ts";
import { bus, pluginEdit, returns, stereoConflicts, stockLoader } from "./score-plugins.ts";

const exec = promisify(execFile);
export const directFolder = "电子制作（直连）";
export const stereoFolder = "电子制作（立体声直连）";
export const projectCore = join("Alternatives", "000", "ProjectData");
export function pilotUnits(m: Score) {
  return m.rs.filter(
    (r) =>
      r.tag === "UCuA" &&
      r.p.length >= 172 &&
      (r.p.toString("ascii", 132, 136) === "liPL" ||
        ["Pilot Rack", "Pilot MIDI", "Pilot Bridge"].includes(effectName(r) ?? "")),
  );
}
export function directProfile<
  T extends { bridgeID?: number; midiID?: number; rackID?: number; inserts?: string[] },
>(rows: T[]) {
  return rows.map(({ bridgeID, midiID, rackID, inserts, ...profile }) => ({
    ...profile,
    ...(inserts
      ? { inserts: inserts.filter((n) => !["Pilot Bridge", "Pilot MIDI", "Pilot Rack"].includes(n)) }
      : {}),
  }));
}
function blob(xml: string, key: string) {
  const matches = [
    ...xml.matchAll(new RegExp("<key>" + key + "</key>\\s*<data>([a-zA-Z0-9+/=\\s]+)<\\/data>", "g")),
  ];
  insist(matches.length === 1, "Missing or ambiguous " + key + " state.");
  return matches[0][1];
}
function values(r: RecordData) {
  const raw = Buffer.from(blob(presetBlock(r).data.toString("utf8"), "data"), "base64");
  const n = raw.readUInt32BE(8);
  insist(n <= 8 && raw.length === 12 + 8 * n, "Unknown Pilot parameter block.");
  const values: number[] = [];
  for (let i = 0; i < n; i++) {
    insist(raw.readUInt32BE(12 + i * 8) === i, "Unrecognized Pilot parameter order.");
    values.push(raw.readFloatBE(16 + i * 8));
  }
  return values;
}
function program(r: RecordData, key: string) {
  const v = Buffer.from(blob(presetBlock(r).data.toString("utf8"), key), "base64");
  const bytes = v.at(-1) === 0 ? v.subarray(0, -1) : v;
  const data = JSON.parse(bytes.toString("utf8"));
  insist(
    typeof data.synth_version === "string" && data.settings && typeof data.settings === "object",
    "Invalid Vital state.",
  );
  return { bytes, version: data.synth_version as string };
}
function directVital(r: RecordData, donor: RecordData) {
  const old = program(r, "PilotPatch1"),
    base = program(donor, "jucePluginState");
  insist(old.version === base.version && old.version === "1.6.4", "Use matching supported Vital versions.");
  const { offset, tail, data } = presetBlock(donor);
  insist(
    offset === 172 && tail === 20 && donor.p[6] === 0 && r.p[6] === 0 && r.p[112] === 0 && donor.p[112] === 0,
    "Only an ordinary Vital instrument in slot 1 can supply its AU envelope.",
  );
  const xml = data.toString("utf8").replace(/\0+$/, "");
  const patch = Buffer.concat([old.bytes, Buffer.alloc(1)]).toString("base64");
  const encoded = Buffer.from(xml.replace(blob(xml, "jucePluginState"), patch));
  const size = 4 * Math.ceil((encoded.length + 1) / 4);
  r.p = Buffer.concat([
    donor.p.subarray(0, offset),
    encoded,
    Buffer.alloc(size - encoded.length),
    r.p.subarray(-tail),
  ]);
  r.p.writeUInt32LE(size, 152);
  insist(
    effectName(r) === "Vital" && program(r, "jucePluginState").bytes.equals(old.bytes),
    "Vital program did not transfer exactly.",
  );
  return sha(old.bytes);
}

// This is deliberately a migration of an empty, sealed starter only. Never
// strip units from a song, change a non-neutral channel, or guess a mapping.
export async function prepareDirect(source: string, digest: string, signal?: AbortSignal) {
  const raw = await readLocal(join(source, projectCore), [""], 128 * 1024 * 1024, signal);
  insist(sha(raw) === digest, "Template contents changed.");
  const m = projectModel(raw);
  const all = [...m.tracks, ...returns(m), bus(m)];
  insist(
    m.format.version === 2514 &&
      m.clips.every((c) => c.kind !== "midi" || c.words?.length === 0) &&
      all.every((t) => m.automation(t).p.length === 16),
    "Use an empty Logic 13.0.1 starter without MIDI or automation.",
  );
  const own = pilotUnits(m);
  const donors = all.flatMap((t) => t.plugins).filter((r) => effectName(r) === "Vital");
  const replacements: string[] = [],
    removed: string[] = [];
  const musical = m.tracks.map((t) => ({ id: t.id, name: t.name, pan: t.strip.p[89], volume: t.strip.p[85] }));
  for (const r of own) {
    const t = unique(
      all.filter((t) => t.strip.key === r.key && serial(t.strip) === serial(r)),
      "source channel",
    );
    const n = effectName(r),
      p = values(r),
      index = insertIndex(r);
    insist(
      r.p.toString("ascii", 132, 136) === "liPL" && r.header.readUInt16LE(4) === 5,
      "Require an intact Pilot AU.",
    );
    if (n === "Pilot Rack") {
      insist(
        r.p.toString("ascii", 140, 144) === "kRlP" && p.length === 5 && p.slice(1).every((v) => v === 0),
        "Existing Rack macros are active. Original preserved.",
      );
      replacements.push(directVital(r, unique(donors, "ordinary Vital template instance")));
      continue;
    }
    const neutral =
      n === "Pilot Bridge"
        ? r.p.toString("ascii", 140, 144) === "2blP" &&
          p.length === 4 &&
          p[0] === 0 &&
          p[1] === 0 &&
          p[2] === 100 &&
          !t.plugins.some((x) => x.p[4] === 1 && insertIndex(x) > index)
        : n === "Pilot MIDI" &&
          r.p.toString("ascii", 140, 144) === "2mlP" &&
          p.length === 3 &&
          p[0] === 0 &&
          p[1] === 100;
    const count = t.strip.p.readUInt16LE(26);
    insist(
      neutral &&
        index < count &&
        t.strip.p.length === 201 + 4 * count &&
        t.strip.p.readUInt32LE(132 + index * 4) === 1,
      "Unsupported or non-neutral legacy insert. Original preserved.",
    );
    t.strip.p.writeUInt32LE(0, 132 + 4 * index);
    m.rs.splice(m.rs.indexOf(r), 1);
    removed.push(String(n));
  }
  let media: { old: string; file: string; sha256: string } | undefined;
  const links = m.rs.filter((x) => x.tag === "lFuA");
  if (links.length) {
    const link = unique(links, "silent audio starter");
    const n = link.p.readUInt16LE(8),
      old = link.p.toString("utf16le", 10, 10 + 2 * n);
    insist(
      (old === "Pilot Bell.wav" || old === "音频占位.wav") &&
        link.p.toString("ascii", 10 + 2 * n, 14 + 2 * n) === "LFUA",
      "Unexpected template media.",
    );
    const sound = await readLocal(join(source, "Media", "Audio Files", old), [".wav"], 1024 * 1024, signal);
    insist(
      sound.toString("ascii", 0, 4) === "RIFF" &&
        sound.toString("ascii", 36, 40) === "data" &&
        sound.readUInt32LE(40) === 576000 &&
        sound.length >= 576044 &&
        !sound.subarray(44, 576044).some((v) => v !== 0),
      "Only the silent placeholder can be renamed.",
    );
    const file = "音频占位.wav";
    link.p = Buffer.concat([link.p.subarray(0, 10), Buffer.from(file, "utf16le"), link.p.subarray(10 + 2 * n)]);
    link.p.writeUInt16LE(file.length, 8);
    if (old !== file) media = { old, file, sha256: sha(sound) };
  }
  // Rebuild the channel lists after removing legacy devices. Only migrate
  // recognized conflicts in an explicitly requested empty starter copy.
  const direct = projectModel(pack(m.format));
  const stereoRepairs = stereoConflicts(direct);
  const loadStock = stockLoader();
  insist(own.length || stereoRepairs.length, "No legacy devices or stereo conflicts to migrate.");
  for (const target of stereoRepairs) {
    signal?.throwIfAborted();
    await pluginEdit(direct, { ...target, op: "repairStereo" }, undefined, loadStock);
  }
  const bytes = pack(direct.format),
    check = projectModel(bytes);
  insist(
    !pilotUnits(check).length &&
      !stereoConflicts(check).length &&
      stable(musical) ===
        stable(
          check.tracks.map((t) => ({ id: t.id, name: t.name, pan: t.strip.p[89], volume: t.strip.p[85] })),
        ),
    "Residual Pilot unit or unexpected mixer change.",
  );
  return { bytes, removed, replacements, stereoRepairs, media, projectDataSHA256: sha(bytes) };
}
export async function installDirectCopy(copy: string, plan: Awaited<ReturnType<typeof prepareDirect>>) {
  const folder = join(copy, "Alternatives/000");
  for (const item of ["Autosave", "Undo Data.nosync", "Project File Backups"])
    await rm(join(folder, item), { recursive: true, force: true });
  if (plan.media) {
    const { old, file, sha256 } = plan.media;
    const metadata = join(folder, "MetaData.plist");
    const base = join(copy, "Media", "Audio Files");
    const input = join(base, old),
      output = join(base, file);
    const known = await exec("/usr/bin/plutil", ["-extract", "AudioFiles", "json", "-o", "-", "--", metadata]);
    insist(
      stable(JSON.parse(known.stdout)) === stable(["Audio Files/" + old]) &&
        (await lstat(input)).isFile() &&
        sha(await readLocal(input, [".wav"], 1024 * 1024)) === sha256,
      "Changed source media list.",
    );
    await saveNew(output, await readLocal(input, [".wav"], 1024 * 1024));
    await rm(input);
    await exec("/usr/bin/plutil", [
      "-replace",
      "AudioFiles",
      "-json",
      JSON.stringify(["Audio Files/" + file]),
      "--",
      metadata,
    ]);
  }
  const dest = join(copy, projectCore);
  await saveNew(dest + ".direct", plan.bytes);
  await rename(dest + ".direct", dest);
}
