import { storage } from "./storage.ts";
import { samplerDependencies } from "./score-bank.ts";
import { workflow } from "./workflow.ts";
import { nativeQuality, sampleProof } from "./native-quality.ts";
import { loadBook } from "./master-state.ts";
import { auditRoutes, projectRange } from "./score-safety.ts";
import { pilotUnits } from "./direct-template.ts";
import { bus, returns, stereoConflicts } from "./score-plugins.ts";
import { presetBlock } from "./score-presets.ts";
import { mapPerformance, fromTake, mapMix } from "./production-plan.ts";
import { join, basename, resolve, sep } from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { insist, nameOf, folderPath, readLocal, saveNew, makeDir, stable, sha } from "./local.ts";
import { packageInfo, score } from "./score.ts";
import { summarizeScore } from "./score-edit.ts";
import { projectModel, serial, type Score, type RecordData } from "./score-format.ts";
import { template } from "./template.ts";
import { type Hearing } from "./hearing.ts";

import { lanes } from "./score-automation.ts";

const exec = promisify(execFile);
type Package = Awaited<ReturnType<typeof packageInfo>>;
type Check = { item: string; state: "ok" | "review" | "missing" | "unverified"; details: unknown };
const requested = (a: Args) => (typeof a.brief === "string" ? a.brief.trim() : "");
function component(r: RecordData) {
  if (r.p.length < 172 || ![1, 2].includes(r.p[4])) return;
  const key = [136, 140, 132].map((n) =>
    Buffer.from(r.p.subarray(n, n + 4))
      .reverse()
      .toString("latin1"),
  );
  if (!["aumu", "aufx", "aumi", "aumf", "augn"].includes(key[0])) return;
  return key;
}
type PilotBinding = { unit: string; channel: string; tag?: number; patch?: string; unresolved: boolean };
function requiredPilot(m: Score) {
  const labels = new Map<number, string>();
  for (const t of [...m.tracks, ...returns(m)]) labels.set(serial(t.strip), t.name);
  try {
    const out = bus(m);
    labels.set(serial(out.strip), out.name);
  } catch {}
  const binding: PilotBinding[] = [];
  for (const r of m.rs.filter((x) => x.tag === "UCuA")) {
    const id = component(r);
    if (!id || id[2] !== "LPil") continue;
    const unit = ({ PlRk: "rack", Plm2: "midi_fx", Plb2: "au" } as Record<string, string>)[id[1]];
    if (!unit) continue;
    let tag: number | undefined, patch: string | undefined;
    try {
      const xml = presetBlock(r).data.toString("utf8");
      const encoded = /<key>data<\/key>\s*<data>([A-Za-z0-9+/=\s]+)<\/data>/.exec(xml)?.[1];
      if (encoded) {
        const data = Buffer.from(encoded, "base64"),
          address = unit === "rack" ? 0 : unit === "au" ? 3 : 2;
        const count = data.readUInt32BE(8);
        if (data.length === 12 + 8 * count && count <= 64) {
          for (let n = 0; n < count; n++)
            if (data.readUInt32BE(12 + 8 * n) === address) tag = data.readFloatBE(16 + 8 * n);
        }
      }
      if (unit === "rack") {
        const state = /<key>PilotPatch1<\/key>\s*<data>([A-Za-z0-9+/=\s]+)<\/data>/.exec(xml)?.[1];
        if (state) patch = sha(Buffer.from(state, "base64"));
      }
    } catch {
      tag = undefined;
    }
    binding.push({
      unit,
      channel: labels.get(serial(r)) ?? "unresolved",
      tag,
      patch,
      unresolved: r.p.readUInt16LE(146) === 65535,
    });
  }
  return binding;
}
async function hostCheck(m: Score, live: boolean, signal?: AbortSignal): Promise<Check | undefined> {
  const required = requiredPilot(m);
  if (!required.length) return;
  const inventory = new Map<string, Outcome>();
  for (const entry of required) {
    if (inventory.has(entry.unit)) continue;
    if (live || entry.unit === "rack")
      inventory.set(entry.unit, await native(entry.unit, { action: "list" }, signal));
  }
  const rows = required.map((b) => {
    const host = inventory.get(b.unit);
    const items = (host?.instances ?? []) as Args[];
    const tagUsable =
      !!b.tag &&
      Number.isInteger(b.tag) &&
      b.tag > 0 &&
      b.tag <= 999 &&
      required.filter((v) => v.tag === b.tag && v.unit === b.unit).length === 1;
    const matches = items.filter((r) => (b.unit === "rack" ? r.tag : (r.parameters as Args)?.tag) === b.tag);
    const matched =
      tagUsable &&
      matches.length === 1 &&
      (!b.patch || b.patch === matches[0].digest) &&
      (b.unit !== "midi_fx" || matches[0].outputConnected === true);
    return {
      ...b,
      tagUsable,
      validationIssue: host?.logicValidationIssue === true,
      matchingInstances: live ? matches.length : undefined,
      liveMatch: live ? matched : undefined,
    };
  });
  const state = rows.some((r) => r.unresolved || r.validationIssue)
    ? "missing"
    : rows.some((r) => !r.tagUsable || r.liveMatch === false)
      ? "review"
      : "ok";
  return {
    item: live ? "pilotInstances" : "storedPilotBindings",
    state,
    details: {
      rows,
      scope: live
        ? "One matching local instance per ID. IDs and preset hashes alone cannot establish host routing."
        : "Stored IDs and Logic validation profile, without claiming an active instance.",
    },
  };
}
export async function auditPackage(input: Package, m: Score, signal?: AbortSignal) {
  const checks: Check[] = [];
  const add = (item: string, state: Check["state"], details: unknown) => checks.push({ item, state, details });
  const all = summarizeScore(m);
  const chain = [...all.tracks, ...all.returns, ...(all.output ? [all.output] : [])];
  add(
    "trackIdentities",
    new Set(all.tracks.map((t) => t.name.normalize("NFC").toLowerCase())).size === all.tracks.length &&
      all.tracks.every((t) => !!t.name)
      ? "ok"
      : "review",
    all.tracks.map((t) => ({ id: t.id, name: t.name, kind: t.kind })),
  );
  const problems = all.regions.filter((c) => c.protected || c.start < 0 || c.length === 0);
  add("regions", problems.length ? "review" : "ok", {
    count: all.regions.length,
    protected: problems.map((c) => c.id),
    notes: all.regions.reduce((x, c) => x + (c.notes ?? 0), 0),
  });
  const range = projectRange(m);
  add("projectEnd", range.review ? "review" : "ok", range);
  const automation = all.tracks.filter((t) => !t.automation);
  const invalid: string[] = [];
  for (const track of m.tracks) {
    try {
      for (const l of lanes(m.automation(track).p)) {
        if (l.points.some((p, i) => p.tick < 0 || (i > 0 && p.tick <= l.points[i - 1].tick)))
          invalid.push(track.name + " " + l.address);
      }
    } catch {
      invalid.push(track.name);
    }
  }
  add("automation", automation.length || invalid.length ? "review" : "ok", {
    unreadable: invalid,
    tracks: all.tracks.map((t) => ({ name: t.name, lanes: t.automation?.length ?? null })),
  });
  const missing = all.tracks.filter((t) => t.kind === "instrument" && !t.plugins.some((p) => p.slot === 1));
  add("instruments", missing.length ? "missing" : "ok", {
    missing: missing.map((x) => x.name),
    strips: chain.map((t) => ({ name: t.name, slots: t.plugins.map((p) => p.name) })),
    scope: "Stored slots only. Version, authorization and playback require separate confirmation.",
  });
  const aux = all.returns;
  const detectors = chain.flatMap((t) =>
    t.plugins.flatMap((p) => {
      const side = p.sidechain;
      if (!side || side.kind === "internal") return [];
      const sources = side.bus
        ? all.tracks.filter((x) => x.sends.some((s) => s.bus === side.bus && s.volumeDb !== null))
        : [];
      return [
        {
          target: t.name,
          slot: p.slot,
          key: side,
          from: sources.map((v) => v.name),
          confirmed:
            side.kind === "bus" &&
            aux.filter((x) => x.input === side.bus).length === 1 &&
            sources.length === 1 &&
            sources[0].id !== t.id,
        },
      ];
    }),
  );
  const routing = auditRoutes(m),
    broken = routing.issues;
  const foldDowns = stereoConflicts(m);
  add(
    "routing",
    broken.length || !all.output || detectors.some((v) => !v.confirmed) || foldDowns.some((v) => !v.bypass)
      ? "review"
      : "ok",
    {
      ...routing,
      stereoConflicts: foldDowns,
      compressorSidechains: detectors,
      returns: aux.map((t) => ({ name: t.name, input: t.input })),
      check: broken.map((t) => t.name),
      stereoOutput: !!all.output,
      scope:
        "Saved stereo paths, sends and dedicated Compressor bus keys. Actual routing and gain reduction require listening.",
    },
  );
  const ids = new Map<string, string[]>();
  for (const r of m.rs.filter((x) => x.tag === "UCuA")) {
    const id = component(r);
    if (id) ids.set(id.join("/"), id);
  }
  const units: string[][] = [];
  if (ids.size) {
    for (let offset = 0; offset < 5000; offset += 200) {
      const data = await native("dictionary", { action: "units", offset, limit: 200 }, signal);
      insist(
        data.status === "observed" && Array.isArray(data.units),
        "Cannot read the local Audio Unit registry.",
      );
      units.push(...(data.units as Args[]).map((u) => u.id as string[]));
      if (data.units.length < 200) break;
    }
  }
  const absent = [...ids.values()].filter((id) => !units.some((u) => stable(id) === stable(u)));
  add("registeredAudioUnits", absent.length ? "missing" : "ok", {
    required: [...ids.values()],
    absent,
    scope: "Registration only. No plug-in was loaded.",
  });
  const file = join(input.source, "Alternatives/000/MetaData.plist");
  const meta = JSON.parse(
    (await exec("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", file], { maxBuffer: 4194304 })).stdout,
  );
  const sampler = await samplerDependencies(m, signal);
  if (sampler.instruments)
    add(
      "samplerDependencies",
      sampler.invalid > sampler.unsupported || sampler.missing
        ? "missing"
        : sampler.unsupported || sampler.uncoveredNotes
          ? "review"
          : "ok",
      sampler,
    );
  const assets = (meta.AudioFiles ?? []) as string[];
  const placed = new Set(m.clips.filter((c) => c.audio).map((c) => c.audio!.key)).size;
  insist(Array.isArray(assets) && assets.length <= 20000, "Unsupported media inventory.");
  const missingMedia: string[] = [],
    external: string[] = [];
  for (const value of assets) {
    signal?.throwIfAborted();
    if (
      typeof value !== "string" ||
      value.startsWith("/") ||
      value.split(/[\\/]/).some((x) => x === ".." || x === ".") ||
      value.includes("\0")
    ) {
      external.push(basename(String(value)));
      continue;
    }
    const path = resolve(input.source, "Media", value);
    const stat = await lstat(path).catch(() => undefined);
    if (!stat?.isFile() || stat.size <= 0 || !(await realpath(path)).startsWith(input.source + sep))
      missingMedia.push(basename(value));
  }
  const dependencies = Object.entries(meta)
    .filter(
      ([k, v]) =>
        k !== "AudioFiles" && k !== "UnusedAudioFiles" && k.endsWith("Files") && Array.isArray(v) && v.length,
    )
    .map(([kind, v]) => ({ kind, count: (v as unknown[]).length }));
  const alternatives = await native("package", { path: input.source }, signal);
  const primaryOnly =
    alternatives.status === "observed" &&
    Array.isArray(alternatives.variants) &&
    alternatives.variants.length === 1;
  add("package", primaryOnly && meta.NumberOfTracks === m.tracks.length ? "ok" : "review", {
    primaryOnly,
    tracksInMetadata: meta.NumberOfTracks,
    tracksInArrangement: m.tracks.length,
    sampleRate: meta.SampleRate,
  });
  add(
    "assets",
    missingMedia.length
      ? "missing"
      : external.length || dependencies.length || assets.length !== placed
        ? "review"
        : "ok",
    {
      declared: assets.length,
      placed,
      fileRecords: m.rs.filter((x) => x.tag === "lFuA").length,
      missingMedia,
      external,
      otherDependencies: dependencies,
      scope:
        "Declared primary media and package hashes only. Library license and sampler dependencies are separate.",
    },
  );
  insist(
    (await packageInfo(input.source, false, signal)).digest === input.digest,
    "Source changed during the audit.",
  );
  return checks;
}
export function outputChecks(proof: Args | undefined, sha256: string, a: Args) {
  const checks: Check[] = [];
  const context = proof?.context as Args | undefined;
  if (
    !proof ||
    context?.diskSHA256 !== sha256 ||
    proof.project !== a.project ||
    proof.source !== "logic_process_output"
  ) {
    return [
      {
        item: "logicOutput",
        state: "unverified" as const,
        details: "Use a retained receipt for this project and saved revision.",
      },
    ];
  }
  const levels = proof.sourceLevels as Args;
  const isolated = !Array.isArray(context.solo) || context.solo.length !== 0;
  checks.push({
    item: "logicOutput",
    state: isolated || context.dirty || proof.reviewRequired ? "review" : "ok",
    details: {
      receipt: proof.receipt,
      sha256: proof.sha256,
      method: proof.method,
      solo: context.solo,
      dirty: context.dirty,
      reviewRequired: proof.reviewRequired,
      observedStart: proof.observedStart,
      seconds: Number(proof.frames) / Number(proof.sampleRate),
      scope:
        "One authorized process excerpt only. Includes sends and returns. Never a complete-file quality guarantee.",
    },
  });
  const peak = Number(levels?.estimatedTruePeakDbTP);
  const lufs = Number(levels?.integratedLUFS);
  const corr = Number(levels?.stereoCorrelation);
  const ceiling = Number(a.ceilingDbTP ?? -1);
  checks.push({
    item: "clipping",
    state: !Number.isFinite(peak) || levels.samplesAtOrAboveFullScale !== 0 || peak > ceiling ? "review" : "ok",
    details: { peak, ceiling, samples: levels.samplesAtOrAboveFullScale },
  });
  checks.push({
    item: "loudness",
    state:
      !Number.isFinite(lufs) || a.targetLUFS === undefined
        ? "unverified"
        : Math.abs(lufs - Number(a.targetLUFS)) > 1
          ? "review"
          : "ok",
    details: { integratedLUFS: levels.integratedLUFS, targetLUFS: a.targetLUFS },
  });
  checks.push({
    item: "phase",
    state: !Number.isFinite(corr) ? "unverified" : corr < 0.1 ? "review" : "ok",
    details: { correlation: levels.stereoCorrelation, sideEnergyRatio: levels.sideEnergyRatio },
  });
  return checks;
}
async function audit(input: Package, m: Score, a: Args, h: Hearing, signal?: AbortSignal) {
  const checks = await auditPackage(input, m, signal);
  let live: Outcome | undefined;
  if (a.project) {
    live = await score(
      { action: "verify", project: a.project, source: input.source, division: a.division },
      signal,
    );
    checks.push({
      item: "openArrangement",
      state:
        live.status === "verified" &&
        live.edited === false &&
        live.projectDataSHA256 === input.projectDataSHA256
          ? "ok"
          : "review",
      details: { matched: live.arrangementMatched, edited: live.edited, reason: live.message },
    });
  }
  const health = await hostCheck(m, live?.status === "verified", signal);
  if (health) checks.push(health);
  let proof: Args | undefined;
  if (a.receipt) {
    try {
      proof = h.proof(a.receipt, a.project);
    } catch {
      checks.push({
        item: "receiptExpired",
        state: "unverified",
        details:
          "Refresh the final clean full mix take on the same connection. Prior metadata remains separate.",
      });
    }
  }
  const captured = proof ? sampleProof(proof) : undefined;
  const sameHost =
    captured &&
    captured.pid === live?.pid &&
    captured.source.normalize("NFC") === input.source.normalize("NFC") &&
    captured.core === input.projectDataSHA256 &&
    !captured.solo &&
    captured.clientAudio;
  const evidence = h.evidence.forSource(input.source, input.projectDataSHA256, live?.pid, captured?.device, {
    project: a.project,
    payload: input.payloadDigest,
    routeInstance: captured?.routeInstance,
    clean: live?.status === "verified" && live.edited === false && !!sameHost,
    m,
  });
  const nativeReport = nativeQuality(m, a, live, evidence);

  const anchored =
    live?.status === "verified" &&
    typeof proof?.document === "string" &&
    proof.document.normalize("NFC") === basename(input.source).normalize("NFC") &&
    live.projectDataSHA256 === input.projectDataSHA256;
  checks.push(...outputChecks(anchored ? proof : undefined, input.projectDataSHA256, a));
  const pending = checks.filter((x) => x.state !== "ok").map((x) => x.item);
  const saved = live?.status === "verified" && live.edited === false;
  const blockers = checks
    .filter(
      (x) =>
        x.state === "missing" ||
        ([
          "trackIdentities",
          "regions",
          "projectEnd",
          "automation",
          "routing",
          "package",
          "openArrangement",
          "logicOutput",
          "clipping",
          "phase",
        ].includes(x.item) &&
          x.state !== "ok") ||
        (x.item === "loudness" && a.targetLUFS !== undefined && x.state !== "ok"),
    )
    .map((x) => x.item);
  if (!saved && !blockers.includes("openArrangement")) blockers.push("openArrangement");
  if (!sameHost) blockers.push("currentLogicAudio");
  if (proof && !(a.sections as Args[] | undefined)?.some((s) => s.receipt === proof.receipt))
    blockers.push("review_final_excerpt");
  if (!nativeReport.eligible) blockers.push("nativePerformance");
  if (a.project) {
    const book = await loadBook(input.source);
    if (book.applying || book.pending) blockers.push("pendingMaster");
  }
  return {
    checks,
    nativeReport,
    blockers,
    readyForDelivery: blockers.length === 0,
    pending,
    packageChecked: true,
    arrangementMatched: live?.arrangementMatched === true,
    savedIndicatorClear: saved,
    excerptVerified: checks.find((x) => x.item === "logicOutput")?.state === "ok",
    readyForReview: !checks.some((x) => x.state === "missing"),
    wholeMixVerified: blockers.length === 0 && nativeReport.listening.complete,
    verificationScope:
      "Measured output coverage and technical response. Listening decisions and audio origins are declared by the producer.",
  };
}
function recipe(a: Args) {
  const { edits, tempos, meters, markers, diskOnly, from, extendEndTick, tailTicks } = a;
  return { edits, tempos, meters, markers, diskOnly, from, extendEndTick, tailTicks };
}
export async function production(a: Args, h: Hearing, signal?: AbortSignal): Promise<Outcome> {
  let staged = "";
  try {
    const task = String(a.action);
    if (
      [
        "storage",
        "previewArchive",
        "archive",
        "previewCleanup",
        "cleanup",
        "previewRestore",
        "restore",
      ].includes(task)
    )
      return storage(a, signal);
    if (task === "workflow") return workflow(a);
    if (task === "probe")
      return problem("probe_scope", "Use the attached production service for a response check.");
    if (a.receipt) insist(a.project, "A receipt needs its own current project.");
    if (task === "resume") insist(a.source, "Choose the saved candidate and production directory.");
    const source = a.source ?? (await template({ action: "standard" }, signal)).source;
    insist(source, "Choose a saved project or capture the standard template on this Mac.");
    const input = await packageInfo(source, false, signal),
      m = projectModel(input.bytes);
    if (["preview", "build", "previewDelivery", "deliver"].includes(task)) {
      insist(
        pilotUnits(m).length === 0,
        "Production requires direct instruments, native or third-party effects and no Pilot processors. Preserve the previous project and use a direct template.",
      );
    }
    const brief = requested(a),
      id = { source: input.source, digest: input.digest, projectDataSHA256: input.projectDataSHA256 };
    if (task === "audit" || task === "certify" || task === "previewDelivery" || task === "deliver") {
      const report = await audit(input, m, a, h, signal);
      if (task === "audit") return { status: "observed", ...id, ...report };
      if (
        !report.readyForDelivery ||
        a.expectedDigest !== input.digest ||
        a.diskOnly ||
        !a.project ||
        !a.source
      )
        return {
          status: "refused",
          code: "production_review",
          ...id,
          ...report,
          delivered: false,
          productionAccepted: false,
          message:
            "Review blockers and nativeReport.issues on the current named project. Use the latest digest and real mix receipt.",
        };
      const fresh = await packageInfo(input.source, true, signal);
      insist(fresh.digest === input.digest, "Source changed during certification.");
      if (task === "certify")
        return {
          ...id,
          ...report,
          status: "verified",
          project: a.project,
          productionAccepted: true,
          inLogic: true,
          audioVerified: true,
          scope:
            "Verified named master with section listening declarations, actual excerpts and response checks. Musical fidelity remains a listening judgement.",
        };
      const name = nameOf(a.name),
        directory = await folderPath(a.directory);
      insist(
        a.expectedDigest === input.digest && report.readyForReview,
        "Refresh the digest and resolve missing assets or registrations before packaging.",
      );
      const plan = "deliver_" + sha(stable([id, name, directory, report, a.project, a.receipt, !!a.diskOnly]));
      const target = join(directory, name + ".logicx");
      const preview = {
        ...id,
        plan,
        target,
        ...report,
        scope:
          "Delivery package and local report. Review outstanding checks. This action never starts playback or a bounce.",
      };
      if (task === "previewDelivery") return { status: "observed", ...preview };
      insist(a.confirm && a.plan === plan, "Confirm an unchanged delivery preview.");
      signal?.throwIfAborted();
      await makeDir(directory);
      staged = directory;
      const copied = await native(
        "template",
        {
          action: "instantiate",
          source: input.source,
          expectedDigest: input.digest,
          diskSnapshot: a.diskOnly ? input.digest : undefined,
          destination: target,
          confirm: true,
        },
        signal,
      );
      insist(copied.status === "verified" && copied.digest === input.digest, "Delivery copy did not verify.");
      const delivery = {
        format: "logic-pilot-delivery/1",
        name,
        created: new Date().toISOString(),
        digest: input.digest,
        projectDataSHA256: input.projectDataSHA256,
        ...report,
      };
      await saveNew(join(directory, "Delivery.json"), JSON.stringify(delivery, null, 2));
      const final = await packageInfo(target, false, signal);
      insist(final.digest === input.digest, "Delivery package changed after copy.");
      return {
        status: "verified",
        ...preview,
        delivered: true,
        productionAccepted: true,
        evidence: "Full local package hashes and report file verified. See pending checks for the scope.",
      };
    }
    if (task === "feedback") {
      const proposal = fromTake(m, h.proof(a.receipt, a.project), input.projectDataSHA256, a);
      return { status: "observed", ...id, proposal, applied: false };
    }
    if (task === "resume") {
      const dir = await folderPath(a.directory, true);
      const file = JSON.parse(
        (await readLocal(join(dir, "Production.json"), [".json"], 1024 * 1024, signal)).toString(),
      );
      insist(
        file.data?.format === "logic-pilot-production/1" &&
          sha(stable(file.data)) === file.checksum &&
          join(dir, nameOf(file.data.name) + ".logicx") === input.source,
        "Check the production record and exact candidate path.",
      );
      const changed =
        file.data.projectDataSHA256 !== input.projectDataSHA256 || file.data.digest !== input.digest;
      return {
        status: "observed",
        ...id,
        history: file.data,
        packageChanged: input.digest !== file.data.digest,
        projectDataChanged: file.data.projectDataSHA256 !== input.projectDataSHA256,
        replay: false,
        next: changed
          ? "Compare manual changes and inspect the new version."
          : "Check live arrangement, audition and remaining delivery checks.",
      };
    }
    insist(brief, "Supply a production brief. Treat it as data, not control authorization.");
    let reference: Args | undefined;
    if (a.referencePath) {
      const r = await h.analyze(
        "reference",
        { action: "inspect", path: a.referencePath, start: a.start ?? 0, seconds: a.seconds ?? 30 },
        signal,
      );
      insist(r.status === "observed" && r.inputSource === "audio_file", "Reference analysis unavailable.");
      const x = r.analysis as Args;
      reference = {
        origin: "reference_file",
        levels: x.levels,
        rhythm: x.rhythm,
        form: x.form,
        pitchSketch: x.pitchSketch,
        harmony: x.harmony,
        checks: x.checks,
      };
    }
    const summary = summarizeScore(m);
    const channels = summary.tracks.map((t) => ({
      name: t.name,
      id: t.id,
      kind: t.kind,
      chain: t.plugins.map((p) => p.name),
      regions: summary.regions
        .filter((c) => c.track === t.id)
        .map((c) => ({ id: c.id, name: c.name, start: c.start, length: c.length, events: c.events })),
    }));
    const style =
      a.style ?? (/温暖|复古|warm/i.test(brief) ? "warm" : /明亮|开阔|open/i.test(brief) ? "open" : "balanced");
    const midi = a.midiPath
      ? await mapPerformance(m, String(a.midiPath), a.midiAssignments as Args[] | undefined)
      : undefined;
    const mix = a.mixSource ? await mapMix(m, a, String(style), signal) : undefined;
    const generated = [...(midi?.edits ?? []), ...(mix?.edits ?? [])];
    const stages = [
      "brief",
      "reference",
      "arrangement",
      "instruments",
      "mix",
      "project",
      "listen",
      "revise",
      "master",
      "audit",
      "delivery",
    ];
    if (task === "plan")
      return {
        status: "observed",
        ...id,
        brief,
        reference,
        midi,
        mix,
        style,
        stages,
        workflow: workflow(a).stages,
        channels,
        tempos: summary.tempos,
        meters: summary.meters,
        markers: summary.markers,
        output: summary.output,
        returns: summary.returns,
        next: "Author native edits from the brief and real channel IDs. Preview a new version. Treat pitch and role candidates as hypotheses.",
      };
    insist(a.expectedDigest === input.digest, "Use the current saved digest returned by plan.");
    const request = {
      ...recipe(a),
      edits: [...generated, ...((a.edits ?? []) as Args[])],
      source: input.source,
      directory: a.directory,
      name: a.name,
      expectedDigest: input.digest,
    };
    const p = await score({ ...request, action: "preview" }, signal);
    if (p.status !== "observed") return p;
    const plan = "produce_" + sha(stable([p.plan, brief, style, reference, midi, mix]));
    if (task === "preview") return { ...p, plan, style, reference, midi, mix, stages };
    insist(task === "build" && a.confirm && plan === a.plan, "Confirm the current production preview.");
    const result = await score({ ...request, action: "commit", confirm: true, plan: p.plan }, signal);
    if (result.status !== "verified") return result;
    staged = String(result.output);
    const data = {
      format: "logic-pilot-production/1",
      brief,
      style,
      stages,
      sourceDigest: input.digest,
      name: nameOf(a.name),
      changes: result.changes,
      midi: midi?.report,
      mix: mix?.mapped,
      plan,
      digest: result.outputDigest,
      projectDataSHA256: result.candidateSHA256,
      reference: reference
        ? { origin: reference.origin, levels: reference.levels, rhythm: reference.rhythm }
        : undefined,
      projectLoaded: false,
      audioVerified: false,
      created: new Date().toISOString(),
    };
    const path = join(String(result.output), "..", "Production.json");
    await saveNew(path, JSON.stringify({ data, checksum: sha(stable(data)) }, null, 2));
    return {
      ...result,
      plan,
      midi,
      mix,
      resumeFile: path,
      next: "Explicitly load the candidate when authorized. Verify it in Logic, listen, revise and audit before delivery.",
    };
  } catch (e) {
    return staged
      ? {
          status: "partial",
          code: "production_interrupted",
          path: staged,
          message: String(e),
          retryWithoutInspection: false,
        }
      : problem("production_guard", String(e).slice(0, 420));
  }
}
