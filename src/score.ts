import { samplerDependencies } from "./score-bank.ts";
import { batchRead } from "./score-batch.ts";
import { capacity, projectRange } from "./score-safety.ts";
import { basename, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { rename, rm, rmdir, realpath, lstat, readdir, mkdtemp } from "node:fs/promises";
import type { Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { insist, readLocal, sha, stable, folderPath, nameOf, saveNew, makeDir } from "./local.ts";
import { projectModel, describeClip, tickFromBar, unique } from "./score-format.ts";
import { clip, editScore, summarizeScore } from "./score-edit.ts";
import { eventKey, integer, smf } from "./score-events.ts";
import { pluginFields, selectTrack, stereoConflicts } from "./score-plugins.ts";
import { lanes } from "./score-automation.ts";
import { readMaps } from "./score-maps.ts";
import { compareSaved } from "./score-check.ts";
import { fileURLToPath } from "node:url";
import { positionTicks } from "./notes.ts";
const exec = promisify(execFile);
const core = "Alternatives/000/ProjectData";
const diskFacts = { source: "logic_package", inLogic: false, audioVerified: false, savedByLogic: false };
export async function packageInfo(
  path: unknown,
  requireSaved: boolean,
  signal?: AbortSignal,
  diskSnapshot?: string,
) {
  insist(
    typeof path === "string" && path.startsWith("/") && path.endsWith(".logicx"),
    "Use an absolute saved .logicx path.",
  );
  const check = await native(
    "template",
    { action: "inspect", source: path, requireSaved, diskSnapshot },
    signal,
  );
  insist(
    check.status === "observed" && typeof check.digest === "string",
    String(check.message ?? "Package digest unavailable."),
  );
  const source = await realpath(path);
  const bytes = await readLocal(join(source, core), [""], 128 * 1024 * 1024, signal);
  insist(sha(bytes) === check.projectDataSHA256, "ProjectData changed. Inspect again.");
  return {
    source,
    bytes,
    digest: check.digest,
    projectDataSHA256: check.projectDataSHA256,
    payloadDigest: check.payloadDigest as string | undefined,
    autosaveState: check.autosaveState as string | undefined,
  };
}
async function header(source: string) {
  const path = join(source, "Alternatives/000/MetaData.plist");
  const { stdout } = await exec("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", path], {
    maxBuffer: 4194304,
  });
  const {
    SampleRate,
    AudioFiles,
    NumberOfTracks,
    BeatsPerMinute,
    SongSignatureNumerator,
    SongSignatureDenominator,
  } = JSON.parse(stdout);
  return {
    SampleRate,
    AudioFiles,
    NumberOfTracks,
    BeatsPerMinute,
    SongSignatureNumerator,
    SongSignatureDenominator,
  };
}
async function metadata(base: string, after: ReturnType<typeof summarizeScore>, a: Args, additions: string[]) {
  const path = join(base, "Alternatives/000/MetaData.plist"),
    first = after.meters[0];
  const values: Record<string, number> = {};
  if (
    (a.edits as Args[] | undefined)?.some((e) =>
      [
        "shareChannel",
        "removeTrack",
        "restoreTrack",
        "removeLane",
        "cloneTrack",
        "summingStack",
        "unstack",
      ].includes(String(e.op)),
    )
  )
    values.NumberOfTracks = after.tracks.length;
  if (a.tempos) values.BeatsPerMinute = after.tempos[0].bpm;
  if (a.meters) {
    values.SongSignatureNumerator = first.numerator;
    values.SongSignatureDenominator = first.denominator;
  }
  for (const [k, v] of Object.entries(values))
    await exec("/usr/bin/plutil", [
      "-replace",
      k,
      Number.isInteger(v) ? "-integer" : "-float",
      String(v),
      "--",
      path,
    ]);
  if (additions.length) {
    const before = (await header(base)).AudioFiles;
    insist(
      Array.isArray(before) && before.every((x) => typeof x === "string"),
      "No supported local audio file manifest.",
    );
    const all = [...before, ...additions.map((file) => "Audio Files/" + file)];
    insist(new Set(all).size === all.length, "Duplicate audio file manifest entry.");
    await exec("/usr/bin/plutil", ["-replace", "AudioFiles", "-json", JSON.stringify(all), "--", path]);
    insist(stable((await header(base)).AudioFiles) === stable(all), "New media registry did not read back.");
  }
  const actual = await header(base);
  for (const [k, v] of Object.entries(values)) insist((actual as Args)[k] === v, "Metadata readback failed.");
}
function diff(before: ReturnType<typeof summarizeScore>, after: ReturnType<typeof summarizeScore>) {
  function changes<T extends { id: string }>(x: T[], y: T[]) {
    const previous = new Map(x.map((t) => [t.id, t])),
      next = new Map(y.map((t) => [t.id, t]));
    return [...new Set([...previous.keys(), ...next.keys()])]
      .filter((k) => stable(previous.get(k)) !== stable(next.get(k)))
      .map((id) => ({ id, before: previous.get(id) ?? null, after: next.get(id) ?? null }));
  }
  const maps = ["tempos", "meters", "markers"] as const;
  return {
    returns: changes(before.returns, after.returns),
    output:
      stable(before.output) === stable(after.output)
        ? undefined
        : { before: before.output, after: after.output },
    tracks: changes(before.tracks, after.tracks),
    regions: changes(before.regions, after.regions),
    maps: maps
      .filter((k) => stable(before[k]) !== stable(after[k]))
      .map((k) => ({ kind: k, before: before[k], after: after[k] })),
  };
}
async function verifyLive(input: Awaited<ReturnType<typeof packageInfo>>, a: Args, signal?: AbortSignal) {
  const m = projectModel(input.bytes);
  insist(!a.division || 3840 % Number(a.division) === 0, "Choose a supported display division.");
  const get = async () => {
    const s = await native("snapshot", { project: a.project, regions: true, limit: 5000 }, signal);
    insist(
      !s.omittedTrackCount && !s.omittedRegionCount && Array.isArray(s.regions) && Array.isArray(s.tracks),
      "Incomplete visible arrangement: " +
        String(s.renderedTracks ?? "?") +
        " tracks, " +
        String(s.renderedRegions ?? "?") +
        " regions. " +
        String(s.warnings ?? s.message ?? "Read all regions by nextOffset or by track before verification."),
    );
    const windows = s.windows as Args[],
      w = windows?.find((v) => v.arrange);
    insist(
      s.status === "observed" &&
        s.project === a.project &&
        a.project &&
        w?.document &&
        windows.filter((v) => v.arrange).length === 1 &&
        !s.temporaryProject &&
        !s.blockingWindow &&
        !w.sheets &&
        !s.omittedTrackCount &&
        !s.omittedRegionCount &&
        (await realpath(fileURLToPath(String(w.document)))) === input.source,
      "Refresh the exact sole Logic document and complete arrangement.",
    );
    return { s, w };
  };
  const { s, w } = await get(),
    tracks = s.tracks as Args[],
    regions = s.regions as Args[];
  const trackMatches = m.tracks.map((t, i) => ({
    row: t.row,
    name: t.name,
    matched: t.name === tracks[i]?.name && t.row === tracks[i]?.index,
    mute: tracks[i]?.mute,
    solo: tracks[i]?.solo,
    power: tracks[i]?.power,
    freeze: tracks[i]?.freeze,
  }));
  const maps = readMaps(m);
  const missingDivision = !a.division && regions.some((r) => !!(r.start as Args)?.division);
  const byLane = new Map<unknown, Args[]>();
  for (const r of regions) {
    const lane = byLane.get(r.track) ?? [];
    lane.push(r);
    byLane.set(r.track, lane);
  }
  const matches = m.clips.map((c) => {
    const hits = (byLane.get(tracks[c.track.row - 1]?.track) ?? []).filter((x) => {
      if (
        x.track !== tracks[c.track.row - 1]?.track ||
        x.kind !== c.kind ||
        String(x.name).replace(/(，已静音|, Muted)$/i, "") !== c.name
      )
        return false;
      const start = x.start as Args;
      if (!start?.bar || !c.name || (start.division && !a.division)) return false;
      return (
        tickFromBar(
          Number(start.bar),
          Number(start.beat ?? 1),
          ((Number(start.division ?? 1) - 1) * 3840) / Number(a.division ?? 16) + Number(start.tick ?? 1) - 1,
          maps.meters,
        ) === c.start
      );
    });
    return { id: c.id, matched: hits.length === 1, ref: hits.length === 1 ? hits[0].region : undefined };
  });
  const arrangementMatched =
    trackMatches.length === tracks.length &&
    matches.length === regions.length &&
    trackMatches.every((x) => x.matched) &&
    matches.every((x) => x.matched) &&
    new Set(matches.map((x) => x.ref)).size === matches.length;
  let eventCheck;
  if (a.region) {
    const c = clip(m, a.region);
    insist(
      c.words && c.trim === 0 && m.clips.filter((x) => x.name === c.name).length === 1,
      "Use a uniquely named untrimmed MIDI region.",
    );
    const matching = unique(
      matches.filter((r) => r.id === c.id && r.matched),
      "matched region",
    );
    const l = await native("events", { action: "capture", window: w.window, project: a.project }, signal);
    insist(
      l.status === "observed" && l.path === c.name && Array.isArray(l.events),
      "Show the exact region in the Event List first.",
    );
    const ctx = {
      originBar: 1,
      meter: String((s.transport as Args).meter),
      division: integer(a.division, 1, 128),
      bpm: maps.tempos[0].bpm,
    };
    insist(
      !maps.meters.some((e) => e.tick > c.start && e.tick < c.start + c.length!) && 3840 % ctx.division === 0,
      "Choose a region inside one meter segment.",
    );
    const rows = l.events as Args[];
    const checked = rows.map((x, i) => {
      const e = c.words![i]?.event;
      if (
        !e ||
        !Array.isArray(x.Position) ||
        Number(x.ChRaw) !== e.channel ||
        tickFromBar(
          x.Position[0],
          x.Position[1],
          ((x.Position[2] - 1) * 3840) / ctx.division + x.Position[3] - 1,
          maps.meters,
        ) !==
          c.start + e.tick
      )
        return false;
      const status = String(x.Status);
      switch (e.type) {
        case "note":
          return (
            x.pitch === e.pitch &&
            x.velocity === e.velocity &&
            Array.isArray(x.Length) &&
            positionTicks(x.Length, ctx, true) === e.duration
          );
        case "cc":
          return (
            /^(控制|Control|Controller|Control Change)$/i.test(status) &&
            Number(x.Num) === e.controller &&
            Number(x.Val) === e.value
          );
        case "program":
          return /^(音色|Program|Program Change)$/i.test(status) && Number(x.Val) === e.value;
        case "bend":
          return /^(PitchBd|Pitch Bend|弯音)$/i.test(status) && Number(x.Val) === (e.value! + 8192) >> 7;
        default:
          return false;
      }
    });
    eventCheck = {
      ref: matching.ref,
      matched: checked.length === c.words.length && checked.every(Boolean),
      total: c.words.length,
      matchedRows: checked.filter(Boolean).length,
      displayed: rows.length,
      bendPrecision: "displayed MSB only",
    };
  }
  const next = await get();
  insist(
    stable(next.s.tracks) === stable(tracks) &&
      stable(next.s.regions) === stable(regions) &&
      next.w.edited === w.edited,
    "Live arrangement changed during verification.",
  );
  return {
    status: arrangementMatched && eventCheck?.matched !== false ? "verified" : "unverified",
    inLogic: true,
    source: "logic_visible_arrangement",
    pid: s.pid,
    project: a.project,
    projectDataSHA256: input.projectDataSHA256,
    edited: w.edited,
    arrangementMatched,
    verificationIssues: [
      ...(tracks.length !== m.tracks.length
        ? [
            {
              code: "track_visibility",
              saved: m.tracks.length,
              visible: tracks.length,
              check: "Check folded stacks or hidden tracks before assuming missing content.",
            },
          ]
        : []),
      ...(regions.length !== m.clips.length
        ? [{ code: "region_visibility", saved: m.clips.length, visible: regions.length }]
        : []),
      ...(missingDivision
        ? [
            {
              code: "missing_division",
              check: "Pass the actual display division, for example 16 for /16. No sub-beat grid was guessed.",
            },
          ]
        : []),
      ...(!arrangementMatched &&
      tracks.length === m.tracks.length &&
      regions.length === m.clips.length &&
      !missingDivision
        ? [{ code: "name_order_or_start_mismatch" }]
        : []),
    ],
    trackMatches,
    matches,
    eventCheck,
    audioVerified: false,
    evidence:
      "Visible track order/names and region names, kinds and starts. Event List checked only when requested. No plugin, automation, duration or sound inference.",
  };
}
export async function score(a: Args, signal?: AbortSignal): Promise<Outcome> {
  let partial = "";
  try {
    const write = ["preview", "commit"].includes(String(a.action));
    const input = await packageInfo(
      a.source,
      write && !a.diskOnly,
      signal,
      write && a.diskOnly && typeof a.expectedDigest === "string" ? a.expectedDigest : undefined,
    );
    const { source, bytes, digest, projectDataSHA256 } = input;
    const identity = { ...diskFacts, path: source, digest, projectDataSHA256 };
    if (a.action === "verify") {
      const checked = await verifyLive(input, a, signal);
      insist(
        (await packageInfo(source, false, signal)).projectDataSHA256 === input.projectDataSHA256,
        "Saved version changed during verification.",
      );
      return checked;
    }
    const m = projectModel(bytes);
    if (a.action === "readBatch") {
      insist(a.expectedDigest === digest, "Pin the latest full package digest before batch reads.");
      const result = batchRead(m, a);
      const final = await native("template", { action: "inspect", source, requireSaved: false }, signal);
      insist(
        final.status === "observed" && final.digest === digest,
        "Package changed during batch verification.",
      );
      return { status: "observed", ...identity, ...result };
    }
    if (a.action === "verifyVersion")
      return await compareSaved(source, digest, m, Number(a.offset ?? 0), Number(a.limit ?? 24));
    if (a.action === "inspect") {
      const maps = readMaps(m);
      const links = new Map<number, string[]>();
      for (const c of m.clips)
        if (c.seq) {
          const key = c.placement.readUInt32LE(8);
          if (key !== c.seq.key) links.set(key, [...(links.get(key) ?? []), c.id]);
        }
      return {
        status: "observed",
        sharedReferences: m.clips.flatMap((c) =>
          c.seq && links.has(c.seq.key) ? [{ source: c.id, linked: links.get(c.seq.key) }] : [],
        ),
        ...identity,
        ...summarizeScore(m),
        stereoConflicts: stereoConflicts(m),
        range: projectRange(m, Number(a.tailTicks ?? 0)),
        sequences: capacity(m),
        metadata: await header(source),
        tick: a.bar
          ? tickFromBar(Number(a.bar), Number(a.beat ?? 1), Number(a.subTick ?? 0), maps.meters)
          : undefined,
        scope:
          "Saved primary alternative only. Refresh region IDs after each save. No live state or dependency inference.",
      };
    }
    if (a.action === "events" || a.action === "exportMidi") {
      const c = clip(m, a.region);
      insist(c.words, "Choose a readable MIDI source.");
      const offset = Number(a.offset ?? 0),
        limit = Number(a.limit ?? 80);
      if (a.action === "events")
        return {
          status: "observed",
          ...identity,
          region: describeClip(c),
          events: c.words.slice(offset, offset + limit).map((w, i) => ({
            ...w.event,
            subTick: w.raw ? w.raw.readUInt16LE(2) / 65536 : 0,
            key: eventKey(w, i + offset),
          })),
          offset,
          total: c.words.length,
          more: offset + limit < c.words.length,
          nextOffset: offset + limit < c.words.length ? offset + limit : undefined,
          units: "Source-relative ticks, 960 PPQ. Raw performance, before trim/loop and effects.",
        };
      insist(a.confirm, "Confirm export to a new directory.");
      const dir = await folderPath(a.directory),
        out = join(dir, "Region.mid"),
        data = smf(c.words, c.name);
      await makeDir(dir);
      partial = dir;
      return {
        status: "verified",
        ...identity,
        output: out,
        sha256: await saveNew(out, data),
        events: c.words.length,
        evidence: "Region performance SMF, no tempo track, mix or Logic-only attributes.",
      };
    }
    if (a.action === "parameters") return { status: "observed", ...identity, ...(await pluginFields(m, a)) };
    if (a.action === "automation") {
      const t = selectTrack(m, a.track);
      const data = lanes(m.automation(t).p),
        offset = Number(a.offset ?? 0),
        limit = Number(a.limit ?? 80);
      return {
        status: "observed",
        ...identity,
        track: t.id,
        offset,
        lanes: data.map((l) => ({
          ...l,
          count: l.points.length,
          points: l.points.slice(offset, offset + limit),
        })),
        scope:
          "Saved nodes only. Slot 0 mixer, 1 instrument, 2+ audio FX. Curvature and interpolated samples are not nodes.",
      };
    }
    const restore = a.from ? await packageInfo(a.from, write && !a.diskOnly, signal) : undefined;
    if (a.action === "compare") {
      insist(restore, "Provide from and source.");
      return {
        status: "observed",
        ...identity,
        from: restore.source,
        fromDigest: restore.digest,
        diff: diff(summarizeScore(projectModel(restore.bytes)), summarizeScore(m)),
      };
    }
    insist(
      write && a.expectedDigest === digest,
      "Inspect this saved source again. Its complete package digest is required.",
    );
    const dir = await folderPath(a.directory),
      name = nameOf(a.name);
    insist(
      !name.toLowerCase().endsWith(".logicx") && !dir.startsWith(source + "/"),
      "Use a fresh folder and project name without extension.",
    );
    const result = await editScore(bytes, a, restore?.bytes);
    const output = join(dir, name + ".logicx"),
      hash = sha(result.bytes);
    const usesBank =
      Array.isArray(a.edits) && a.edits.some((e) => e.bankPath !== undefined || e.bankDigest !== undefined);
    const sampler = usesBank ? await samplerDependencies(projectModel(result.bytes), signal) : undefined;
    insist(
      !sampler || (sampler.invalid === sampler.unsupported && !sampler.missing),
      "Review the sampler bank and external dependencies before staging.",
    );
    const media = result.media.map(({ data, ...rest }) => rest);
    const plan =
      "score_" +
      sha(
        stable([
          source,
          digest,
          restore?.digest,
          hash,
          output,
          result.changes,
          media,
          result.range,
          sampler?.digest,
          !!a.diskOnly,
        ]),
      );
    const summary = {
      ...identity,
      diskOnly: !!a.diskOnly,
      plan,
      output,
      media,
      changes: result.changes,
      diff: diff(result.before, result.after),
      candidateSHA256: hash,
      sampler,
      range: result.range,
      warnings: result.warnings,
      sequences: result.sequences,
    };
    if (a.action === "preview") return { status: "observed", ...summary };
    insist(!result.range.overflow, result.warnings[0] ?? "Project end is too early.");
    insist(a.confirm === true && plan === a.plan, "Confirm the matching preview. No automatic replay.");
    signal?.throwIfAborted();
    await makeDir(dir);
    partial = dir;
    const stage = await mkdtemp(join(dir, ".work-")),
      candidate = join(stage, "Candidate.logicx");
    const copy = await native(
      "template",
      {
        action: "instantiate",
        source,
        expectedDigest: digest,
        diskSnapshot: a.diskOnly ? digest : undefined,
        destination: candidate,
        confirm: true,
      },
      signal,
    );
    insist(copy.status === "verified", String(copy.message ?? "Incomplete package copy."));
    insist(
      (await readdir(join(candidate, "Alternatives"))).filter((n) => /^\d+$/.test(n)).length === 1,
      "Multiple alternatives are protected.",
    );
    const primary = join(candidate, "Alternatives/000");
    // Discard only the new clone's obsolete autosave/undo history. Never mutate the source.
    for (const item of ["Autosave", "Undo Data.nosync", "Project File Backups"])
      await rm(join(primary, item), { force: true, recursive: true });
    const target = join(candidate, core);
    insist((await lstat(target)).isFile(), "Invalid primary file.");
    await saveNew(target + ".new", result.bytes);
    await rename(target + ".new", target);
    for (const change of result.media) {
      const path = join(candidate, "Media", "Audio Files", change.file);
      if (change.added) {
        insist(
          (await realpath(join(candidate, "Media", "Audio Files"))) === join(candidate, "Media", "Audio Files"),
          "New media must remain local to this package.",
        );
        await saveNew(path, change.data);
        continue;
      }
      insist(
        (await lstat(path)).isFile() && (await realpath(path)).startsWith((await realpath(candidate)) + "/"),
        "Expected existing project-local WAV.",
      );
      const temp = path + ".new";
      await saveNew(temp, change.data);
      await rename(temp, path);
      insist(sha(await readLocal(path, [".wav"], 151000000)) === change.sha256, "Audio readback mismatch.");
    }
    await metadata(
      candidate,
      result.after,
      a,
      result.media.filter((m) => m.added).map((m) => m.file),
    );
    const check = await packageInfo(candidate, false, signal);
    insist(
      check.projectDataSHA256 === hash &&
        stable(summarizeScore(projectModel(check.bytes))) === stable(result.after),
      "Readback failed.",
    );
    insist(
      (await packageInfo(source, !a.diskOnly, signal)).digest === digest,
      "Source changed while staging. Inspect before continuing.",
    );
    if (restore)
      insist(
        (await packageInfo(restore.source, !a.diskOnly, signal)).digest === restore.digest,
        "Restore source changed.",
      );
    signal?.throwIfAborted();
    insist((await readdir(dir)).length === 1, "Destination changed during staging.");
    await rename(candidate, output);
    await rmdir(stage);
    const committed = await packageInfo(output, false, signal);
    insist(committed.digest === check.digest, "Final candidate changed. Review the new directory.");
    if (sampler)
      insist(
        (await samplerDependencies(projectModel(committed.bytes), signal)).digest === sampler.digest,
        "Sampler assets changed while committing.",
      );
    const receipt = {
      sampler,
      format: "logic-pilot-score/1",
      source,
      parentDigest: digest,
      projectDataSHA256: hash,
      digest: check.digest,
      verification: result.verification,
      name,
      plan,
      media,
      changes: result.changes,
      created: new Date().toISOString(),
    };
    await saveNew(join(dir, "Version.json"), JSON.stringify(receipt, null, 2));
    return {
      status: "verified",
      ...summary,
      outputDigest: check.digest,
      packageWritten: true,
      evidence:
        "New Logic package, primary event/track readback and source hashes verified. Explicitly load and verify it in Logic. No playback, save by Logic or automatic switch.",
    };
  } catch (error) {
    if (partial)
      return {
        status: "partial",
        code: "score_partial",
        directory: partial,
        message: String(error),
        retryWithoutInspection: false,
      };
    return problem("score_guard", String(error).slice(0, 450));
  }
}
