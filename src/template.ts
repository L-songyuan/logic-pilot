import { homedir } from "node:os";
import { stereoConflicts } from "./score-plugins.ts";
import { join, dirname, basename, isAbsolute, resolve, extname } from "node:path";
import { lstat, realpath } from "node:fs/promises";
import {
  directProfile,
  directFolder,
  stereoFolder,
  pilotUnits,
  prepareDirect,
  installDirectCopy,
  projectCore,
} from "./direct-template.ts";
import { projectModel } from "./score-format.ts";
import { fileURLToPath } from "node:url";
import type { Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import {
  folderPath,
  nameOf,
  insist,
  makeDir,
  readLocal,
  saveNew,
  sha,
  stable,
  outsideBundles,
} from "./local.ts";

export type SlotProfile = {
  id: string;
  name: string;
  instrument?: "alchemy" | "retro" | "vital";
  inserts?: string[];
  sends?: string[];
  output?: string;
  bridgeID?: number;
  midiID?: number;
  rackID?: number;
  volumeDb?: number;
  pan?: number;
};
const instruments = { alchemy: "Alchemy", retro: "Retro Synth", vital: "Vital" } as const;
const studio: SlotProfile[] = [
  {
    id: "drums",
    name: "电子鼓组",
    volumeDb: -8,
    pan: 0,
    inserts: ["Channel EQ", "Compressor"],
    sends: ["Bus 1"],
    output: "Stereo Out",
  },
  {
    id: "bass",
    name: "模拟合成贝斯",
    instrument: "retro",
    volumeDb: -11,
    pan: 0,
    inserts: ["Channel EQ", "Compressor"],
    output: "Stereo Out",
  },
  {
    id: "pad",
    name: "合成弦乐铺底",
    instrument: "alchemy",
    volumeDb: -15,
    pan: -10,
    inserts: ["Channel EQ"],
    sends: ["Bus 1"],
    output: "Stereo Out",
  },
  {
    id: "lead",
    name: "波表主奏合成器",
    instrument: "vital",
    volumeDb: -12,
    pan: 0,
    inserts: ["Channel EQ", "Compressor"],
    sends: ["Bus 1", "Bus 2"],
    output: "Stereo Out",
  },
  {
    id: "keys",
    name: "复古电钢琴",
    instrument: "alchemy",
    volumeDb: -14,
    pan: 10,
    inserts: ["Channel EQ"],
    sends: ["Bus 1"],
    output: "Stereo Out",
  },
  {
    id: "pluck",
    name: "拨弦合成器",
    instrument: "vital",
    volumeDb: -16,
    pan: 12,
    inserts: ["Channel EQ"],
    sends: ["Bus 2"],
    output: "Stereo Out",
  },
];
const trio: SlotProfile[] = [
  {
    id: "pad",
    name: "合成弦乐铺底",
    instrument: "alchemy",
    inserts: ["Channel EQ"],
    sends: ["Bus 1"],
  },
  {
    id: "lead",
    name: "波表合成器主音",
    instrument: "vital",
    inserts: ["Channel EQ"],
    sends: ["Bus 1", "Bus 2"],
  },
  {
    id: "bass",
    name: "模拟合成贝斯",
    instrument: "retro",
    inserts: ["Channel EQ", "Compressor"],
  },
];
type Fingerprint = { digest: string; projectDataSHA256: string; files: number; bytes: number };
type Template = {
  format: "logic-pilot-template/1";
  kind: "template" | "instance";
  name: string;
  file: string;
  profile: SlotProfile[];
  package: Fingerprint;
  parent?: string;
};
type Driver = typeof native;
const title = (item: unknown) => {
  insist(
    typeof item === "string" && item.trim().length > 0 && item.length <= 160 && !/[\x00-\x1f\x7f]/.test(item),
    "Use a short nonempty label.",
  );
  return item.trim().normalize("NFC");
};
export const fold = (v: string) => v.trim().normalize("NFC").toLowerCase();
export function profiles(raw: unknown): SlotProfile[] {
  insist(Array.isArray(raw) && raw.length <= 48, "Provide up to 48 profile channels.");
  const used = new Set<string>();
  function unique(k: string) {
    insist(!used.has(k), "Repeated channel ID, name or plug-in tag.");
    used.add(k);
  }
  return raw.map((t: SlotProfile) => {
    const name = title(t.name);
    insist(
      typeof t.id === "string" && /^[A-Za-z][\w-]{0,31}$/.test(t.id),
      "Use a short stable ASCII channel id.",
    );
    unique("id/" + t.id);
    unique("name/" + fold(name));
    const profile: SlotProfile = { id: t.id, name };
    if (t.instrument !== undefined) {
      insist(Object.hasOwn(instruments, t.instrument), "Choose alchemy, retro or vital.");
      profile.instrument = t.instrument;
    }
    for (const slot of ["inserts", "sends"] as const) {
      if (t[slot] !== undefined) {
        insist(Array.isArray(t[slot]) && t[slot]!.length <= 32, "Choose at most 32 slots.");
        profile[slot] = t[slot]!.map(title);
      }
    }
    if (t.output !== undefined) profile.output = title(t.output);
    for (const key of ["bridgeID", "midiID", "rackID", "volumeDb", "pan"] as const) {
      const v = t[key];
      if (v === undefined) continue;
      if (key === "bridgeID" || key === "midiID" || key === "rackID") {
        if (key === "rackID") insist(t.instrument === "vital", "Use Pilot Rack only on a Vital channel.");
        insist(Number.isInteger(v) && v >= 1 && v <= 999, "Use a nonzero plug-in tag.");
        unique(key + "/" + v);
      } else if (key === "pan") insist(Number.isInteger(v) && v >= -64 && v <= 63, "Pan must be −64 to +63.");
      else insist(Number.isFinite(v) && v >= -96 && v <= 6, "Expected a fader level in dB.");
      profile[key] = v;
    }
    return profile;
  });
}
export async function projectPath(raw: unknown) {
  insist(
    typeof raw === "string" && isAbsolute(raw) && !/[\x00-\x1f]/.test(raw),
    "Use a local absolute project path.",
  );
  const folder = resolve(raw),
    base = await realpath(dirname(folder));
  const path = join(base, basename(folder));
  const st = await lstat(path);
  insist(
    st.isDirectory() &&
      !st.isSymbolicLink() &&
      outsideBundles(base) &&
      extname(path).toLowerCase() === ".logicx",
    "Use a real .logicx package outside other bundles.",
  );
  return path;
}
export async function livePath(s: Outcome) {
  const windows = s.windows as Args[];
  insist(
    Array.isArray(windows) &&
      windows.filter((w) => w.arrange === true).length === 1 &&
      s.temporaryProject === false,
    "Use one named project.",
  );
  const doc = windows.find((w) => w.arrange === true && w.window === s.arrangeWindow);
  insist(
    typeof doc?.document === "string" && doc.document.startsWith("file:"),
    "The active project does not have a local path.",
  );
  const p = await projectPath(fileURLToPath(doc.document));
  for (const w of windows) {
    if (typeof w.document !== "string" || !w.document.startsWith("file:")) continue;
    const f = resolve(fileURLToPath(w.document));
    if (extname(f).toLowerCase() === ".logicx")
      insist((await projectPath(f)) === p, "Several projects are open.");
  }
  return p;
}
async function packageProof(source: string, saved: boolean, signal?: AbortSignal, run: Driver = native) {
  const r = await run("template", { action: "inspect", source, requireSaved: saved }, signal);
  insist(r.status === "observed", String(r.code) + " " + String(r.message));
  return {
    digest: r.digest as string,
    projectDataSHA256: r.projectDataSHA256 as string,
    files: Number(r.files),
    bytes: Number(r.bytes),
  };
}
function checkManifest(t: Template) {
  insist(
    t.format === "logic-pilot-template/1" &&
      ["template", "instance"].includes(t.kind) &&
      t.name === nameOf(t.name) &&
      t.file === (t.kind === "template" ? "Base" : t.name) + ".logicx",
    "Unexpected template manifest.",
  );
  insist(stable(t.profile) === stable(profiles(t.profile)), "Invalid template profile.");
}
export async function readTemplate(location: unknown, signal?: AbortSignal, run: Driver = native) {
  const root = await folderPath(location, true);
  const input = await readLocal(join(root, "Template.json"), [".json"], 512 * 1024, signal);
  const { manifest, checksum } = JSON.parse(input.toString("utf8")) as { manifest: Template; checksum: string };
  checkManifest(manifest);
  insist(checksum === sha(stable(manifest)), "The template metadata changed.");
  const source = await projectPath(join(root, manifest.file));
  const proof = await packageProof(source, false, signal, run);
  insist(stable(proof) === stable(manifest.package), "The template project has changed since capture.");
  return { root, manifest, checksum, source };
}
export function compareProfile(
  list: SlotProfile[],
  s: Outcome,
  units: Args[] = [],
  midi: Args[] = [],
  racks: Args[] = [],
) {
  const tracks = (s.tracks as Args[]) ?? [],
    strips = (s.mixer as Args[]) ?? [];
  const rows = list.map((channel) => {
    const match = tracks.filter((t) => fold(String(t.name)) === fold(channel.name));
    const mix = strips.filter((t) => fold(String(t.name)) === fold(channel.name));
    const slots = (mix.length === 1 ? mix[0].activeSlots : []) as Args[];
    const missing: string[] = [],
      unknown: string[] = [],
      checked: string[] = [];
    const lookup = (kind: string, wants: string[]) => {
      const group = slots.filter((t) => t.kind === kind);
      const known = group
        .filter(
          (t) =>
            !t.identityMissing &&
            typeof t.label === "string" &&
            !["instrument", "input", "乐器", "输入"].includes(fold(String(t.label))),
        )
        .map((t) => fold(String(t.label)));
      const available = [...known];
      for (const label of wants) {
        const i = available.indexOf(fold(label));
        if (i >= 0) {
          checked.push(label);
          available.splice(i, 1);
        } else if (
          mix.length !== 1 ||
          known.length !== group.length ||
          kind === "instrument" ||
          kind === "output"
        )
          unknown.push(label);
        else missing.push(label);
      }
    };
    if (channel.instrument)
      lookup("instrument", [channel.rackID ? "Pilot Rack" : instruments[channel.instrument]]);
    lookup("insert", channel.inserts ?? []);
    lookup("send", channel.sends ?? []);
    if (channel.output) lookup("output", [channel.output]);
    const matches = (rows: Args[], tag: number | undefined) =>
      tag === undefined
        ? undefined
        : rows.filter((r) => (r.parameters as Args | undefined)?.tag === tag).length;
    const state =
      match.length > 1
        ? "ambiguous"
        : match.length === 0
          ? "missing"
          : missing.length
            ? "incomplete"
            : unknown.length
              ? "unconfirmed"
              : "matched";
    return {
      id: channel.id,
      name: channel.name,
      state,
      track: match.length === 1 ? match[0].track : undefined,
      checked,
      missing,
      unknown,
      bridgeTagMatches: matches(units, channel.bridgeID),
      midiTagMatches: matches(midi, channel.midiID),
      rackTagMatches: channel.rackID ? racks.filter((t) => t.tag === channel.rackID).length : undefined,
    };
  });
  return {
    channels: rows,
    allTrackNamesUnique: rows.length > 0 && rows.every((r) => r.track !== undefined),
    mixerExposed: strips.length > 0,
    scope:
      "Only exposed labels are compared. Tags can belong to other hosts. A tag or track name does not prove the plug-in routing, preset or processing.",
  };
}

export async function template(a: Args, signal?: AbortSignal, run: Driver = native): Promise<Outcome> {
  let created = false;
  try {
    const action = String(a.action);
    const templates = join(homedir(), "Music", "Logic Pilot", "Templates");
    if (action === "previewDirect" || action === "createDirect") {
      const parent = await readTemplate(a.source, signal, run);
      insist(parent.manifest.kind === "template", "Only a sealed starter template can be migrated.");
      const root = await folderPath(a.directory);
      insist(!root.startsWith(parent.root + "/"), "Choose a fresh directory outside the original template.");
      const next = await prepareDirect(parent.source, parent.manifest.package.projectDataSHA256, signal);
      const profile = profiles(directProfile(parent.manifest.profile));
      const name = nameOf(a.name);
      const plan =
        "direct_" + sha(stable([root, parent.root, parent.checksum, name, profile, next.projectDataSHA256]));
      const target = join(root, "Base.logicx");
      const preview = {
        plan,
        profile,
        directory: root,
        projectPath: target,
        removed: next.removed,
        stereoRepairs: next.stereoRepairs,
        vitalProgramSHA256: next.replacements,
        projectDataSHA256: next.projectDataSHA256,
        opened: false,
        display: "task_window",
      };
      if (action === "previewDirect") return { status: "observed", ...preview };
      insist(
        a.confirm === true && a.plan === plan,
        "Review the unchanged direct-instrument template before creating a copy.",
      );
      signal?.throwIfAborted();
      await makeDir(root);
      created = true;
      const d = parent.manifest.package.digest;
      const copy = await run(
        "template",
        {
          action: "instantiate",
          source: parent.source,
          destination: target,
          expectedDigest: d,
          diskSnapshot: d,
          confirm: true,
        },
        signal,
      );
      insist(copy.status === "verified" && copy.digest === d, "Source clone verification failed.");
      await installDirectCopy(target, next);
      const verified = await packageProof(target, false, signal, run);
      insist(
        verified.projectDataSHA256 === next.projectDataSHA256 &&
          (await readTemplate(parent.root, signal, run)).checksum === parent.checksum,
        "Template readback or original seal changed.",
      );
      const manifest: Template = {
        format: "logic-pilot-template/1",
        kind: "template",
        name,
        file: "Base.logicx",
        profile,
        package: verified,
        parent: parent.checksum,
      };
      const checksum = sha(stable(manifest));
      await saveNew(join(root, "Template.json"), JSON.stringify({ manifest, checksum }, null, 2) + "\n");
      insist((await readTemplate(root, signal, run)).checksum === checksum, "Verify copied template manifest.");
      return { status: "verified", ...preview, checksum, package: verified, originalPreserved: true };
    }
    if (action === "standard") {
      let location = join(templates, "电子制作");
      for (const name of [stereoFolder, directFolder]) {
        const candidate = join(templates, name);
        const present = await lstat(candidate).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") throw e;
          return null;
        });
        if (present) {
          location = candidate;
          break;
        }
      }
      const loaded = await readTemplate(location, signal, run);
      insist(loaded.manifest.kind === "template", "Select a captured template.");
      const bytes = await readLocal(join(loaded.source, projectCore), [""], 128 * 1024 * 1024, signal);
      insist(sha(bytes) === loaded.manifest.package.projectDataSHA256, "Template contents changed.");
      const model = projectModel(bytes);
      insist(
        !pilotUnits(model).length,
        "This template contains legacy Pilot devices. Use previewDirect and createDirect for an empty template first.",
      );
      insist(
        stable(loaded.manifest.profile) === stable(directProfile(loaded.manifest.profile)),
        "Select a direct-instrument template profile.",
      );
      return {
        status: "observed",
        ...loaded,
        opened: false,
        scope:
          "Direct instruments and effects only. Collaboration uses the task window, no Pilot audio or MIDI insert.",
        pilotDevices: 0,
        stereoConflicts: stereoConflicts(model),
        display: "task_window",
      };
    }
    if (action === "blueprint") {
      const result = await run("synth", { action: "list" }, signal);
      const installed = ((result.instruments as Args[]) ?? []).map((x) => ({
        instrument: x.instrument,
        detected: x.detected,
        presets: x.presetFiles,
      }));
      return {
        status: "observed",
        profile: profiles(a.layout === "studio" ? studio : trio),
        ...(a.layout === "studio"
          ? {
              returns: [
                {
                  input: "Bus 1",
                  name: "空间混响",
                  inserts: ["ChromaVerb"],
                  wetPct: 100,
                  output: "Stereo Out",
                },
                {
                  input: "Bus 2",
                  name: "节拍延迟",
                  inserts: ["Stereo Delay"],
                  wetPct: 100,
                  output: "Stereo Out",
                },
              ],
              sidechain: { source: "drums", target: "bass", processor: "Compressor", optional: true },
              collaboration: { display: "task_window", audioInsert: false },
            }
          : {}),
        buses: [
          { bus: "Bus 1", role: "混响返回" },
          { bus: "Bus 2", role: "延迟返回" },
        ],
        installed,
        scope:
          "Suggested requirements only. Start from a saved project with these instruments and routings. No inserts, mappings, sessions or media are created.",
      };
    }
    const copying = action === "previewInstance" || action === "instantiate";
    const recording = action === "preview" || action === "capture";
    const parent = !recording ? await readTemplate(a.source, signal, run) : undefined;
    if (parent && action === "inspect") return { status: "observed", ...parent };
    if (parent && action === "compare") {
      const s = await run("snapshot", { project: a.project, regions: false, mixer: true, limit: 5000 }, signal);
      insist(
        s.status === "observed" && s.project === a.project && s.omittedTrackCount === 0,
        "Choose one readable project with a complete track list.",
      );
      const path = await livePath(s);
      const audio = await run("au", { action: "list" }, signal),
        midi = await run("midi_fx", { action: "list" }, signal),
        racks = parent.manifest.profile.some((t) => t.rackID)
          ? await run("rack", { action: "list" }, signal)
          : undefined;
      return {
        status: "observed",
        project: a.project,
        path,
        checksum: parent.checksum,
        ...compareProfile(
          parent.manifest.profile,
          s,
          (audio.instances as Args[]) ?? [],
          (midi.instances as Args[]) ?? [],
          (racks?.instances as Args[]) ?? [],
        ),
      };
    }
    insist(recording || copying, "Unknown template action.");
    const root = await folderPath(a.directory);
    const source = parent?.source ?? (await projectPath(a.source));
    insist(!parent || !root.startsWith(parent.root + "/"), "Keep instances outside the template.");
    insist(
      !parent || parent.manifest.kind === "template",
      "Capture an instance as a new template before reusing it.",
    );
    const name = nameOf(a.name);
    const meta: Template = {
      format: "logic-pilot-template/1",
      kind: copying ? "instance" : "template",
      name,
      file: (copying ? name : "Base") + ".logicx",
      package: await packageProof(source, !a.diskSnapshot, signal, run),
      profile: parent?.manifest.profile ?? profiles(a.profile ?? []),
      ...(parent ? { parent: parent.checksum } : {}),
    };
    if (parent) insist(meta.package.digest === parent.manifest.package.digest, "Source template changed.");
    if (a.diskSnapshot)
      insist(
        a.diskSnapshot === meta.package.digest,
        "Check the exact disk digest. The active document is excluded.",
      );
    const dest = join(root, meta.file);
    const checksum = sha(stable(meta)),
      plan = "tpl_" + sha(stable({ root, source, checksum, diskSnapshot: a.diskSnapshot })).slice(0, 32);
    const content = JSON.stringify({ manifest: meta, checksum }, null, 2) + "\n";
    insist(Buffer.byteLength(content) <= 512 * 1024, "Use a smaller template description.");
    const report = {
      directory: root,
      projectPath: dest,
      profile: meta.profile,
      checksum,
      package: meta.package,
      plan,
      opened: false,
      diskOnly: !!a.diskSnapshot,
      scope:
        "Copies the saved package and its preconfigured setup. Profile labels are requirements only. No plug-in installation, external-media collection, open or save.",
    };
    if (action === "preview" || action === "previewInstance") return { status: "observed", ...report };
    insist(
      a.confirm === true && a.plan === plan,
      "Preview the exact source, template requirements and unused directory first.",
    );
    signal?.throwIfAborted();
    await makeDir(root);
    created = true;
    const r = await run(
      "template",
      {
        action: copying ? "instantiate" : "capture",
        source,
        destination: dest,
        expectedDigest: meta.package.digest,
        diskSnapshot: a.diskSnapshot,
        confirm: true,
      },
      signal,
    );
    insist(
      r.status === "verified" && r.digest === meta.package.digest,
      String(r.message ?? "Template package copy not verified."),
    );
    await saveNew(join(root, "Template.json"), content);
    const check = await readTemplate(root, signal, run);
    insist(check.checksum === checksum, "Template seal mismatch.");
    return {
      status: "verified",
      ...report,
      evidence:
        "Every package file and the profile checksum matched after copying. No Logic project was opened or edited.",
    };
  } catch (e) {
    if (created)
      return {
        status: "partial",
        code: "template_interrupted",
        message: String(e).slice(0, 480),
        directory: a.directory,
        retryWithoutInspection: false,
      };
    return problem("template_preflight", String(e).slice(0, 480));
  }
}
