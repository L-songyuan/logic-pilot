import { realpath, lstat } from "node:fs/promises";
import { join } from "node:path";
import type { Args } from "./catalog.ts";
import { native, type Outcome, problem } from "./bridge.ts";
import { baseLayout } from "./layout.ts";
import { load, finalizePrints, type Project } from "./sync.ts";
import { digestFile, folderPath, insist, makeDir, nameOf, saveNew, sha, stable } from "./local.ts";
import { audioBuffers, saveRoom } from "./listening.ts";

type Print = { track: number; name: string; role: string; path: string };
type DiskFile = {
  path: string;
  sha256: string;
  size: number;
  frames: number;
  sampleRate: number;
  gainDb: number;
  track: number;
};
const mixFormat = "studio-v1";
function renderInputs(a: Args, source: string, p: Project, dir?: string) {
  const changes = (a.tracks ?? []) as Args[];
  const byID = new Map(changes.map((t) => [Number(t.track), t]));
  insist(
    changes.length === byID.size && changes.every((t) => Number(t.track) <= p.tracks.length),
    "Use a single strip per existing track.",
  );
  for (const t of [...changes, (a.master ?? {}) as Args]) {
    if (t.sidechainTrack !== undefined)
      insist(
        t.compressor && t.sidechainTrack !== t.track && Number(t.sidechainTrack) <= p.tracks.length && !t.mute,
        "Choose another detector track and enable compression on the destination.",
      );
    if (t.driveDb !== undefined) insist(Number(t.saturation) > 0, "Set saturation above 0 to use drive.");
  }
  const stems = a.includeStems === true;
  const stemDir = dir && stems ? join(dir, "Stems") : undefined;
  const prints: Print[] = [];
  const register = (track: number, name: string, role: string) => {
    if (!stems) return undefined;
    const original = name;
    let count = 2;
    while (prints.some((x) => x.name.toLowerCase() === name.toLowerCase()))
      name = nameOf(original + " " + count++);
    const path = stemDir
      ? join(stemDir, "Audio", String(prints.length + 1).padStart(2, "0") + " " + name + ".wav")
      : "";
    prints.push({ track, name, role, path });
    return path;
  };
  const bpm = p.layout?.bpm ?? a.bpm;
  insist(!p.layout || a.bpm === undefined || a.bpm === bpm, "The arrangement has a fixed tempo.");
  const layout = p.layout ?? baseLayout(p, Number(bpm ?? 120));
  const length = Math.max(...layout.clips.map((c) => c.at + c.frames));
  const startFrame = Math.round(Number(a.start ?? 0) * p.rate);
  const frames = Math.min(
    length - startFrame,
    a.seconds === undefined ? length : Math.round(Number(a.seconds) * p.rate),
  );
  const sent = (key: string) => changes.some((t) => t[key] !== undefined && !t.mute);
  const echo = sent("delaySendDb"),
    room = sent("reverbSendDb");
  const space = (a.space ?? {}) as Args;
  const tailFrames = Math.round(Number(a.tailSeconds ?? (echo || room ? 2 : 0)) * p.rate);
  insist(
    frames >= p.rate * 0.4 &&
      frames + tailFrames <= 24_000_000 &&
      (frames + tailFrames) * p.tracks.length <= 240_000_000,
    "Choose a shorter range inside the timeline (0.4 s minimum, 24M frames and 240M track-frames maximum including tails).",
  );
  const listenStart = Math.round(Number(a.listenAt ?? 0) * p.rate);
  const listenFrames = Math.min(
    frames + tailFrames - listenStart,
    Math.round(Number(a.listenSeconds ?? Math.min(8, 864000 / p.rate)) * p.rate),
  );
  insist(
    listenFrames >= p.rate * 0.4 && listenFrames <= 864000,
    "Choose a shorter A/B excerpt inside the render with at least 400 ms remaining.",
  );
  if (space.delayBeats !== undefined)
    insist(
      bpm !== undefined && space.delayMs === undefined,
      "Give bpm or an arrangement tempo for beat-synced delay. Use just one time unit.",
    );
  for (const key of Object.keys(space)) {
    const isDelay = key.startsWith("delay") || key === "feedback";
    insist(isDelay ? echo : room, "Space settings need an active matching send: " + key);
  }
  insist(changes.filter((t) => t.mute).length < p.tracks.length, "At least one channel must remain audible.");
  const inputs = p.tracks.map((t, i) => {
    const track = i + 1,
      settings: Args = byID.get(track) ?? {};
    const points = (kind: string) =>
      layout.lanes.find((l) => l.track === track && l.parameter === kind)?.points;
    return {
      track,
      name: t.name,
      sourceFrames: t.frames,
      channels: t.channels,
      path: join(source, "Audio", t.file),
      gainDb: t.gainDb,
      clips: layout.clips.filter((c) => c.track === track),
      volume: points("volume"),
      pan: points("pan"),
      settings,
      printPath: settings.mute ? undefined : register(track, t.name, t.role),
    };
  });
  const reverbPath = room ? register(-1, "混响返回", "audio") : undefined;
  const delayPath = echo ? register(-2, "延迟返回", "audio") : undefined;
  insist(prints.length <= 48, "Up to 48 printed stems including effects returns.");
  insist(prints.length * (44 + (frames + tailFrames) * 6) <= 4 * 1024 ** 3, "Printed timeline exceeds 4 GiB.");
  return {
    prints,
    stemDir,
    ignoredMacros: layout.lanes.filter((l) => l.parameter === "macro").length,
    spec: {
      action: a.action,
      inputs,
      startFrame,
      frames,
      tailFrames,
      sampleRate: p.rate,
      fadeMs: a.fadeMs,
      bpm,
      master: a.master,
      space,
      listenAt: a.listenAt,
      listenSeconds: a.listenSeconds,
      includeAudio: a.includeAudio,
      includeStems: stems,
      reverbPath,
      delayPath,
      output: dir ? join(dir, "Mix.wav") : undefined,
      confirm: a.confirm,
    },
  };
}
async function diskFile(row: DiskFile, expected: string, frames: number, rate: number, signal?: AbortSignal) {
  // Foundation may spell the physical /private/var directory as /var.
  // Compare the resolved files while forbidding a symlink at either leaf.
  const [actualPath, expectedPath, actualInfo, expectedInfo] = await Promise.all([
    realpath(row.path),
    realpath(expected),
    lstat(row.path),
    lstat(expected),
  ]);
  insist(
    actualPath === expectedPath &&
      actualInfo.isFile() &&
      expectedInfo.isFile() &&
      actualInfo.ino === expectedInfo.ino &&
      actualInfo.dev === expectedInfo.dev,
    "The renderer wrote to a different location.",
  );
  insist(
    row.frames === frames && row.sampleRate === rate && row.size === 44 + 6 * frames,
    "Unexpected sample count or rate.",
  );
  const actual = await digestFile(expected, [".wav"], 24_000_000 * 6 + 44, signal);
  insist(
    actual.size === row.size && actual.sha256 === row.sha256,
    "Print readback did not match the renderer.",
  );
}
export async function mix(a: Args, signal?: AbortSignal): Promise<Outcome> {
  let created = false;
  try {
    const source = await folderPath(a.source, true);
    const snapshot = await load(source, signal);
    const render = a.action === "render";
    const name = nameOf(a.name ?? snapshot.p.name);
    const { action, includeAudio, confirm, plan: asked, directory, ...settings } = a;
    const recipe = { ...settings, source, name };
    const plan = "mix_" + sha(stable({ mixFormat, recipe, sourcePlan: snapshot.plan })).slice(0, 32);
    if (render)
      insist(asked === plan && confirm === true, "Preview this exact revision and processing chain first.");
    const dir = render ? await folderPath(directory) : undefined;
    insist(
      !dir || !dir.startsWith(source + "/"),
      "Choose a separate output folder outside the source session.",
    );
    const { spec, prints, stemDir, ignoredMacros } = renderInputs(a, source, snapshot.p, dir);
    signal?.throwIfAborted();
    if (dir) {
      await makeDir(dir);
      created = true;
      if (stemDir) {
        await makeDir(stemDir);
        await makeDir(join(stemDir, "Audio"));
      }
    }
    const out = await native("mix", spec, signal);
    if (!created && out.status !== "observed") return out;
    insist(
      out.status === (render ? "verified" : "observed"),
      String(out.code ?? "Mix") + ": " + String(out.message ?? "Unexpected render response."),
    );
    const { _clips, ...measurements } = out;
    const audition = { ...(out.audition as Outcome), _clips };
    if (render || includeAudio) audioBuffers(audition);
    const base = { ...measurements, plan, sourcePlan: snapshot.plan, recipe, ignoredMacros, inLogic: false };
    const current = await load(source, signal);
    insist(current.plan === snapshot.plan, "Session or audio changed during render.");
    if (!dir) return { ...base, _clips };
    const file = out.file as DiskFile;
    const frames = spec.frames + spec.tailFrames;
    const rate = spec.sampleRate;
    await diskFile(file, spec.output!, frames, rate, signal);
    const meter = await native("audio", { action: "analyze", path: file.path }, signal);
    const final = out.output as Args;
    const master = out.master as Args;
    insist(
      meter.status === "observed" &&
        meter.frames === frames &&
        meter.channels === 2 &&
        meter.sampleRate === rate &&
        meter.completeWindow &&
        meter.samplesAtOrAboveFullScale === 0,
      "WAV length, channels or peak check failed.",
    );
    insist(
      meter.estimatedTruePeakDbTP === undefined ||
        Number(meter.estimatedTruePeakDbTP) <= Number(master.ceilingDbTP),
      "Printed master peak exceeds the ceiling.",
    );
    if (meter.integratedLUFS !== undefined || final.integratedLUFS !== undefined)
      insist(
        Math.abs(Number(meter.integratedLUFS) - Number(final.integratedLUFS)) <= 0.05,
        "Printed loudness differs from preview.",
      );
    let stems;
    if (stemDir) {
      const results = out.prints as DiskFile[];
      insist(results.length === prints.length, "Unexpected number of printed stems.");
      const tracks: Args[] = [];
      for (const [i, row] of prints.entries()) {
        const v = results[i];
        insist(v.track === row.track, "Printed channels changed order.");
        await diskFile(v, row.path, frames, rate, signal);
        tracks.push({ name: row.name, path: row.path, role: row.role, sha256: v.sha256, gainDb: v.gainDb });
      }
      stems = await finalizePrints(stemDir, name, tracks, signal);
    }
    const room = join(dir, "Listening");
    await makeDir(room);
    const playback = await saveRoom(room, audition, name);
    const mixFile = join(dir, "Mix.json");
    const result = {
      ...base,
      status: "verified",
      audition: { ...(out.audition as Args), audioCount: 0, ...playback },
      directory: dir,
      path: file.path,
      mixFile,
      stems,
      readback: meter,
      evidence:
        "New 24-bit stereo master, decoded duration and levels, A/B room and requested pre-master stems checked from disk. This is not a Logic import or save.",
    };
    await saveNew(mixFile, JSON.stringify(result, null, 2) + "\n");
    return result;
  } catch (e) {
    if (created)
      return {
        status: "partial",
        code: "mix_interrupted",
        message: String(e).slice(0, 440),
        directory: a.directory,
        retryWithoutInspection: false,
      };
    return problem("mix_preflight", String(e).slice(0, 440));
  }
}
