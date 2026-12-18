import {
  type Layout,
  layoutXML,
  baseLayout,
  validateLayout,
  editLayout,
  describeLayout,
  arrangeNotes,
} from "./layout.ts";
import { existsSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { writeMidi } from "midi-file";
import { parseStrict, summarize } from "./midi.ts";
import { type Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { digestFile, folderPath, insist, makeDir, nameOf, readLocal, saveNew, sha, stable } from "./local.ts";

export const roleLabels: Record<string, string> = {
  pad: "合成器铺底",
  bass: "合成贝斯",
  lead: "合成器主音",
  pluck: "合成器拨弦",
  keys: "合成键盘",
  piano: "钢琴",
  drums: "鼓组",
  strings: "弦乐",
  guitar: "吉他",
  vocals: "人声",
  audio: "音频",
};
const formats = [".wav", ".aif", ".aiff", ".caf", ".bwf", ".wave"];
const rates = [32000, 44100, 48000, 88200, 96000, 176400, 192000];
const maxFile = 1024 * 1024 * 1024;
const maxTotal = 4 * maxFile;
export type Stem = {
  name: string;
  role: string;
  file: string;
  size: number;
  sha256: string;
  frames: number;
  sampleRate: number;
  channels: number;
  gainDb: number;
};
export type Project = {
  layout?: Layout;
  format: 1;
  name: string;
  rate: number;
  tracks: Stem[];
  midi?: { sha256: string; file: string; notes: number };
};
const prefix = (i: number) => String(i + 1).padStart(2, "0");
function xml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
function trackFile(track: Stem, i: number) {
  return prefix(i) + " " + nameOf(track.name) + extname(track.file).toLowerCase();
}
function timeline(p: Project, dir: string) {
  const n = xml(p.name);
  const resources = p.tracks
    .map(
      (t, i) =>
        '<asset id="r' +
        (i + 2) +
        '" name="' +
        xml(t.name) +
        '" src="' +
        xml(pathToFileURL(join(dir, "Audio", t.file)).href) +
        '" start="0s" duration="' +
        t.frames +
        "/" +
        p.rate +
        's" hasAudio="1" audioSources="1" audioChannels="' +
        t.channels +
        '" audioRate="' +
        p.rate +
        '"/>',
    )
    .join("\n    ");
  const clips = p.layout
    ? layoutXML(p, p.layout, xml)
    : p.tracks
        .map(
          (t, i) =>
            '<asset-clip ref="r' +
            (i + 2) +
            '" name="' +
            xml(t.name) +
            '" lane="-' +
            (i + 1) +
            '" offset="0s" start="0s" duration="' +
            t.frames +
            "/" +
            p.rate +
            's" srcEnable="audio" audioRole="music.' +
            xml(t.name) +
            '"><adjust-volume amount="' +
            t.gainDb +
            'dB"/></asset-clip>',
        )
        .join("\n          ");
  const longest = p.layout
    ? Math.max(...p.layout.clips.map((c) => c.at + c.frames))
    : Math.max(...p.tracks.map((t) => t.frames));
  const duration = Math.ceil((longest * 25) / p.rate) + "/25s";
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.8">\n  <resources>\n    <format id="r1" name="FFVideoFormat1080p25" frameDuration="1/25s" width="1920" height="1080"/>\n    ' +
    resources +
    '\n  </resources>\n  <library><event name="' +
    n +
    '"><project name="' +
    n +
    '">\n    <sequence format="r1" duration="' +
    duration +
    '" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="' +
    p.rate / 1000 +
    'k">\n      <spine>\n        <gap name="Timeline" start="0s" offset="0s" duration="' +
    duration +
    '">\n          ' +
    clips +
    "\n        </gap>\n      </spine>\n    </sequence>\n  </project></event></library>\n</fcpxml>\n"
  );
}
export function validateTimeline(input: string, appPath = "/Applications/Logic Pro.app") {
  const dtd = join(appPath, "Contents/Frameworks/Logic.framework/Resources/FinalCutProX_DTD_v1.8.dtd");
  const result = spawnSync(
    "/usr/bin/xmllint",
    ["--nonet", "--noout", "--dtdvalid", pathToFileURL(dtd).href, "-"],
    { input, encoding: "utf8", timeout: 4500 },
  );
  if (result.status === 0) return "Logic DTD 1.8";
  if (!existsSync(dtd)) {
    const basic = spawnSync("/usr/bin/xmllint", ["--nonet", "--noout", "-"], {
      input,
      encoding: "utf8",
      timeout: 4500,
    });
    if (basic.status === 0) return "well-formed only";
  }
  throw Error("Timeline validation failed. " + (result.stderr ?? "").slice(0, 280));
}
function trackNames(rows: Args[]) {
  const labels = rows.map((t) => {
    const role = String(t.role ?? "audio");
    insist(Object.hasOwn(roleLabels, role), "Unknown instrument role.");
    const specific = t.name === undefined ? roleLabels[role] : nameOf(t.name);
    return nameOf(specific);
  });
  const seen = new Map<string, number>();
  return labels.map((name, i) => {
    const same = labels.filter((x) => x.toLowerCase() === name.toLowerCase()).length;
    const count = (seen.get(name.toLowerCase()) ?? 0) + 1;
    seen.set(name.toLowerCase(), count);
    return { name: nameOf(same > 1 ? name + " " + count : name), role: String(rows[i].role ?? "audio") };
  });
}
async function midiFile(path: string, tracks: Stem[], signal?: AbortSignal) {
  const data = parseStrict(await readLocal(path, [".mid", ".midi"], 16 * 1024 * 1024, signal));
  const parts = data.tracks.filter((t) => t.some((e) => e.type === "noteOn" && e.velocity > 0));
  insist(
    parts.length === tracks.length,
    "The optional MIDI must contain one note-bearing track per stem in the same order.",
  );
  for (const [i, events] of parts.entries()) {
    const value = Buffer.from(tracks[i].name, "utf8").toString("latin1");
    const names = events.filter((e) => e.type === "trackName");
    if (!names.length) events.unshift({ type: "trackName", text: value, deltaTime: 0 });
    for (const event of names) if (event.type === "trackName") event.text = value;
  }
  const result = Buffer.from(writeMidi(data, { running: false }));
  const meta = summarize(parseStrict(result), { limit: 1 });
  const titled = (meta.tracks as Args[]).filter((t) => Number(t.notes) > 0);
  insist(
    titled.every((t, i) => t.name === tracks[i].name),
    "MIDI track names failed round trip.",
  );
  return { bytes: result, notes: Number(meta.totalNotes) };
}
function validateProject(p: Project) {
  insist(
    p.format === 1 &&
      rates.includes(p.rate) &&
      nameOf(p.name) === p.name &&
      Array.isArray(p.tracks) &&
      p.tracks.length > 0 &&
      p.tracks.length <= 48,
    "Invalid project manifest.",
  );
  if (p.layout) validateLayout(p, p.layout);
  const unique = new Set<string>();
  for (const [i, t] of p.tracks.entries()) {
    insist(
      t.file === trackFile(t, i) &&
        formats.includes(extname(t.file)) &&
        nameOf(t.name) === t.name &&
        Object.hasOwn(roleLabels, t.role),
      "Invalid stem name or path.",
    );
    insist(!unique.has(t.name.toLowerCase()), "Use unique instrument names.");
    unique.add(t.name.toLowerCase());
    insist(
      Number.isSafeInteger(t.frames) &&
        t.frames > 0 &&
        t.frames < 1e10 &&
        [1, 2].includes(t.channels) &&
        t.sampleRate === p.rate &&
        Number.isFinite(t.gainDb) &&
        t.gainDb >= -60 &&
        t.gainDb <= 6 &&
        Number.isSafeInteger(t.size) &&
        t.size > 0 &&
        t.size <= maxFile &&
        /^[a-f0-9]{64}$/.test(t.sha256),
      "Invalid stem metadata.",
    );
  }
  insist(p.tracks.reduce((n, t) => n + t.size, 0) <= maxTotal, "Stage no more than 4 GiB per revision.");
  if (p.midi)
    insist(p.midi.file === "Parts.mid" && /^[a-f0-9]{64}$/.test(p.midi.sha256), "Invalid MIDI metadata.");
}
async function prepare(a: Args, dir: string, signal?: AbortSignal) {
  const names = trackNames(a.tracks as Args[]);
  const paths = (a.tracks as Args[]).map((t) => String(t.path));
  const tracks: Stem[] = [];
  for (const [i, path] of paths.entries()) {
    signal?.throwIfAborted();
    const digest = await digestFile(path, formats, maxFile, signal);
    const info = await native("audio", { action: "info", path }, signal);
    insist(
      info.status === "observed" && [1, 2].includes(Number(info.channels)),
      "Expected a readable mono/stereo lossless stem.",
    );
    const track = {
      ...names[i],
      file: prefix(i) + " " + names[i].name + extname(path).toLowerCase(),
      ...digest,
      frames: Number(info.frames),
      channels: Number(info.channels),
      sampleRate: Number(info.sampleRate),
      gainDb: Number((a.tracks as Args[])[i].gainDb ?? 0),
    };
    tracks.push(track);
  }
  const p: Project = { format: 1, name: nameOf(a.name), rate: tracks[0].sampleRate, tracks };
  const midi = a.midiPath ? await midiFile(String(a.midiPath), tracks, signal) : null;
  if (midi) p.midi = { file: "Parts.mid", notes: midi.notes, sha256: sha(midi.bytes) };
  validateProject(p);
  const xml = timeline(p, dir),
    validation = validateTimeline(xml);
  const plan = "sync_" + sha(stable({ dir, p, xml })).slice(0, 32);
  return { p, plan, paths, midi, xml, validation };
}
export async function load(dir: string, signal?: AbortSignal) {
  const file = await readLocal(join(dir, "Session.json"), [".json"], 192 * 1024, signal);
  const p = JSON.parse(file.toString("utf8")) as Project;
  validateProject(p);
  const assets = join(dir, "Audio");
  insist(
    (await lstat(assets)).isDirectory() && (await realpath(assets)) === assets,
    "Expected a real audio folder.",
  );
  for (const t of p.tracks) {
    const sum = await digestFile(join(assets, t.file), formats, maxFile, signal);
    insist(sum.sha256 === t.sha256 && sum.size === t.size, "Media changed: " + t.name);
  }
  if (p.midi)
    insist(
      sha(await readLocal(join(dir, p.midi.file), [".mid"], 16 * 1024 * 1024, signal)) === p.midi.sha256,
      "MIDI changed.",
    );
  if (p.layout?.sourceMidi)
    insist(
      sha(await readLocal(join(dir, "Source.mid"), [".mid"], 16 * 1024 * 1024, signal)) === p.layout.sourceMidi,
      "Original MIDI changed.",
    );
  const xml = timeline(p, dir);
  const observed = await readLocal(join(dir, "Timeline.fcpxml"), [".fcpxml"], 256 * 1024, signal);
  insist(observed.equals(Buffer.from(xml)), "This session was moved or edited. Re-stage it before import.");
  return {
    p,
    xml,
    validation: validateTimeline(xml),
    plan: "sync_" + sha(stable({ dir, p, xml })).slice(0, 32),
  };
}

// Seal PCM24 stems that were already rendered under the new Audio directory.
// Reuse the same filename, hash, Logic DTD and manifest validation as staging.
export async function finalizePrints(dir: string, name: string, tracks: Args[], signal?: AbortSignal) {
  const { p, plan, xml, paths, validation } = await prepare({ name, tracks }, dir, signal);
  for (const [index, t] of p.tracks.entries()) {
    insist(
      paths[index] === join(dir, "Audio", t.file) && tracks[index].sha256 === t.sha256,
      "Printed channel identity changed.",
    );
  }
  const timeline = join(dir, "Timeline.fcpxml");
  await saveNew(timeline, xml);
  await saveNew(join(dir, "Session.json"), JSON.stringify(p, null, 2) + "\n");
  const check = await load(dir, signal);
  insist(check.plan === plan, "Printed timeline verification failed.");
  return { directory: dir, timeline, plan, validation, tracks: p.tracks.length, inLogic: false };
}

export function correlate(tracks: Stem[], state: Outcome, layout?: Layout, rate?: number) {
  const headers = (state.tracks as Args[]) ?? [],
    regions = (state.regions as Args[]) ?? [];
  const complete =
    state.status === "observed" &&
    Array.isArray(state.tracks) &&
    Array.isArray(state.regions) &&
    state.omittedTrackCount === 0 &&
    state.omittedRegionCount === 0;
  const key = (v: unknown) =>
    String(v ?? "")
      .normalize("NFC")
      .trim();
  const results = tracks.map((t, i) => {
    const aliases = new Set([t.name, prefix(i) + " " + t.name]);
    const candidates = headers.filter((h) => aliases.has(key(h.name)));
    if (layout && rate) {
      const expected = layout.clips.filter((c) => c.track === i + 1);
      const transport = state.transport as Args | undefined;
      const positions = expected.map((c) => {
        const hits = regions.filter(
          (r) =>
            r.kind === "audio" && key(r.name).replace(/(?:，已静音|, muted)$/i, "") === t.name + " · " + c.id,
        );
        const hit = hits[0],
          start = hit?.start as Args | undefined;
        const beat = (c.at * layout.bpm) / (60 * rate);
        const whole = Math.abs(beat - Math.round(beat)) < 0.0001;
        const correct =
          !!start &&
          whole &&
          Number(start.bar) === Math.floor(Math.round(beat) / 4) + 1 &&
          Number(start.beat ?? 1) === (Math.round(beat) % 4) + 1 &&
          Number(start.division ?? 1) === 1 &&
          Number(start.tick ?? 1) === 1;
        const clock =
          c.at === 0 || (transport?.meter === "4/4" && Math.abs(Number(transport?.tempo) - layout.bpm) < 0.001);
        return {
          clip: c.id,
          hits: hits.length,
          atBeat: beat,
          start,
          matched:
            hits.length === 1 &&
            candidates.length === 1 &&
            hit?.track === candidates[0]?.track &&
            clock &&
            correct,
        };
      });
      const found = positions.reduce((n, x) => n + x.hits, 0);
      return {
        name: t.name,
        positions,
        trackMatches: candidates.length,
        clipMatches: found,
        state: !complete
          ? "incomplete"
          : positions.every((p) => p.matched)
            ? "present"
            : candidates.length === 0 && !found
              ? "missing"
              : "check_position",
      };
    }
    const clips = regions.filter(
      (r) =>
        r.kind === "audio" &&
        [...aliases].some((n) =>
          [n, n + extname(t.file)].includes(key(r.name).replace(/(?:，已静音|, muted)$/i, "")),
        ),
    );
    const match =
      complete && candidates.length === 1 && clips.length === 1 && candidates[0].track === clips[0].track;
    const start = clips[0]?.start as Args | undefined;
    const atHead =
      start?.bar === 1 &&
      Number(start.beat ?? 1) === 1 &&
      Number(start.division ?? 1) === 1 &&
      Number(start.tick ?? 1) === 1;
    return {
      name: t.name,
      trackMatches: candidates.length,
      clipMatches: clips.length,
      state: !complete
        ? "incomplete"
        : match
          ? atHead
            ? "present"
            : "check_position"
          : candidates.length === 0 && clips.length === 0
            ? "missing"
            : "ambiguous",
      ...(match ? { track: candidates[0].track, region: clips[0].region, start } : {}),
    };
  });
  return {
    complete,
    results,
    present: results.filter((t) => t.state === "present").length,
    matched: complete && results.every((t) => t.state === "present"),
  };
}
export async function sync(a: Args, signal?: AbortSignal): Promise<Outcome> {
  let dispatched = false;
  try {
    const action = String(a.action);
    const staging = ["preview", "stage"].includes(action);
    const dir = await folderPath(a.directory, !staging);
    const base = { directory: dir, timeline: join(dir, "Timeline.fcpxml"), audio: join(dir, "Audio") };
    if (staging) {
      const { p, paths, plan, midi, xml, validation } = await prepare(a, dir, signal);
      if (action === "preview")
        return { status: "observed", ...base, plan, manifest: p, validation, phase: "preview", inLogic: false };
      insist(a.confirm === true && a.plan === plan, "Review a fresh, identical sync preview before staging.");
      signal?.throwIfAborted();
      await makeDir(dir);
      dispatched = true;
      await makeDir(base.audio);
      for (const [i, t] of p.tracks.entries()) {
        const copied = await digestFile(paths[i], formats, maxFile, signal, join(base.audio, t.file));
        insist(copied.sha256 === t.sha256, "Source changed between preview and copy.");
      }
      if (midi) await saveNew(join(dir, "Parts.mid"), midi.bytes);
      await saveNew(base.timeline, xml);
      await saveNew(join(dir, "Session.json"), JSON.stringify(p, null, 2) + "\n");
      const check = await load(dir, signal);
      insist(check.plan === plan, "Staging verification failed.");
      return {
        status: "verified",
        ...base,
        plan,
        manifest: p,
        phase: "staged",
        validation,
        ...(midi ? { midi: join(dir, "Parts.mid") } : {}),
        inLogic: false,
        evidence:
          "Audio bytes, timeline and optional named MIDI checked. Logic was not opened. Use verify after an explicit import.",
      };
    }
    const { p, plan, xml, validation } = await load(dir, signal);
    if (action === "inspect")
      return {
        status: "observed",
        ...base,
        plan,
        manifest: p,
        phase: "staged",
        validation,
        logicChecked: false,
      };
    insist(typeof a.project === "string" && a.project, "Choose a current project token.");
    const scan = async () => {
      const state = await native(
        "snapshot",
        { project: a.project, regions: true, mixer: false, limit: 5000 },
        signal,
      );
      insist(
        state.status === "observed" && state.project === a.project,
        "The live target is unavailable or changed. No automatic retargeting.",
      );
      return correlate(p.tracks, state, p.layout, p.rate);
    };
    const before = await scan();
    if (action === "verify")
      return {
        status: "observed",
        ...base,
        plan,
        project: a.project,
        ...before,
        phase: before.matched ? "visible" : "pending",
        evidence:
          "Match by unique visible track and audio-region labels at expected whole-beat starts. Fractional starts need manual review. Does not prove media bytes, synth assignments or project persistence.",
      };
    insist(
      action === "import" && a.confirm === true && a.plan === plan && a.checkpoint,
      "Import requires an explicit project, checkpoint and unchanged plan.",
    );
    insist(
      before.complete && before.results.every((t) => t.state === "missing"),
      "Possible duplicate tracks, ambiguous names or incomplete view. Import refused.",
    );
    dispatched = true;
    const sent = await native(
      "sync",
      {
        action: "import",
        path: base.timeline,
        project: a.project,
        checkpoint: a.checkpoint,
        expectedSHA: sha(xml),
        confirm: true,
      },
      signal,
    );
    if (sent.status === "refused") return sent;
    if (sent.status === "uncertain" || sent.status === "partial")
      return { ...sent, phase: "inspect", retryWithoutInspection: false };
    const after = await scan();
    return {
      status: after.matched ? "verified" : "unverified",
      project: a.project,
      ...base,
      ...after,
      phase: after.matched ? "visible" : "inspect",
      retryWithoutInspection: false,
      evidence:
        "Check the staged names and region positions. Import never saves a project. Inspect any sample-rate or import prompt manually.",
    };
  } catch (e) {
    if (dispatched)
      return {
        status: "partial",
        code: "sync_interrupted",
        message: String(e).slice(0, 410),
        directory: a.directory,
        retryWithoutInspection: false,
      };
    return problem("sync_preflight", String(e).slice(0, 410));
  }
}

export async function arrange(a: Args, signal?: AbortSignal): Promise<Outcome> {
  let dispatched = false;
  try {
    const source = await folderPath(a.source, true);
    const previous = await load(source, signal);
    const p = structuredClone(previous.p);
    if (a.action === "inspect") {
      const current = p.layout ?? baseLayout(p, Number(a.bpm ?? 120));
      validateLayout(p, current);
      return {
        status: "observed",
        source,
        sourcePlan: previous.plan,
        ...describeLayout(current, p.rate),
        sampleRate: p.rate,
        sourceBpmKnown: !!p.layout,
        tracks: p.tracks.map((t, i) => ({ track: i + 1, name: t.name, gainDb: t.gainDb })),
      };
    }
    const dir = await folderPath(a.directory);
    insist(!dir.startsWith(source + "/"), "Keep new revisions outside the source folder.");
    const layout = editLayout(p, a);
    layout.previous = previous.plan;
    p.layout = layout;
    if (a.name !== undefined) p.name = nameOf(a.name);
    for (const [i, t] of p.tracks.entries()) t.file = trackFile(t, i);
    const sourceMidi = previous.p.layout ? previous.p.layout.sourceMidi : previous.p.midi?.sha256;
    let origin: Buffer | undefined;
    if (sourceMidi) {
      origin = await readLocal(
        join(source, previous.p.layout ? "Source.mid" : "Parts.mid"),
        [".mid"],
        16 * 1024 * 1024,
        signal,
      );
      insist(sha(origin) === sourceMidi, "MIDI changed since inspection.");
      layout.sourceMidi = sourceMidi;
    }
    const midi = arrangeNotes(p, layout, origin);
    if (midi) p.midi = { file: "Parts.mid", notes: midi.notes, sha256: sha(midi.bytes) };
    else delete p.midi;
    validateProject(p);
    const xml = timeline(p, dir),
      manifest = JSON.stringify(p, null, 2) + "\n";
    insist(
      Buffer.byteLength(xml) <= 256 * 1024 && Buffer.byteLength(manifest) <= 192 * 1024,
      "Split this arrangement into smaller revisions.",
    );
    const validation = validateTimeline(xml),
      plan = "sync_" + sha(stable({ dir, p, xml })).slice(0, 32);
    const info = {
      plan,
      previous: previous.plan,
      directory: dir,
      source,
      validation,
      phase: "preview",
      inLogic: false,
      sampleRate: p.rate,
      tracks: p.tracks.map((t, i) => ({ track: i + 1, name: t.name })),
      ...describeLayout(layout, p.rate),
      midiNotes: midi?.notes ?? 0,
      macroMessages: midi?.controllers ?? 0,
      scope:
        "New fixed-tempo audio edit. XML volume and pan envelopes are interchange data. Parts.mid rebuilds notes and requested CC curves. Original messages remain in Source.mid. No DAW edit or native automation readback.",
    };
    if (a.action === "preview") return { status: "observed", ...info };
    insist(
      a.action === "commit" && a.confirm === true && a.plan === plan,
      "The revision needs an exact preview and confirmation.",
    );
    signal?.throwIfAborted();
    await makeDir(dir);
    dispatched = true;
    await makeDir(join(dir, "Audio"));
    for (const [i, t] of p.tracks.entries()) {
      const copy = await digestFile(
        join(source, "Audio", previous.p.tracks[i].file),
        formats,
        maxFile,
        signal,
        join(dir, "Audio", t.file),
      );
      insist(copy.sha256 === t.sha256, "Source audio changed during copy.");
    }
    if (origin) await saveNew(join(dir, "Source.mid"), origin);
    if (midi) await saveNew(join(dir, "Parts.mid"), midi.bytes);
    await saveNew(join(dir, "Timeline.fcpxml"), xml);
    await saveNew(join(dir, "Session.json"), manifest);
    const checked = await load(dir, signal);
    insist(checked.plan === plan, "Output manifest verification failed.");
    return {
      ...info,
      status: "verified",
      phase: "staged",
      timeline: join(dir, "Timeline.fcpxml"),
      midiPath: midi ? join(dir, "Parts.mid") : undefined,
      evidence:
        "A new immutable revision was read back. The original files were not modified. The timeline is not yet imported.",
    };
  } catch (e) {
    if (dispatched)
      return {
        status: "partial",
        code: "arrange_interrupted",
        message: String(e).slice(0, 400),
        directory: a.directory,
        retryWithoutInspection: false,
      };
    return problem("arrange_preflight", String(e).slice(0, 400));
  }
}
