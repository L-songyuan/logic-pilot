import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { native, problem, type Outcome } from "./bridge.ts";
import type { Args } from "./catalog.ts";
import { folderPath, insist, makeDir, nameOf, saveNew, sha, stable } from "./local.ts";

declare const __LISTENING_ROOM__: string;
export type AudioTake = {
  project?: string;
  path?: string;
  receipt?: string;
  label?: string;
  start?: number;
  origin?: string;
  sourceStart?: number;
  sourceSHA256?: string;
};
export type ClipReport = {
  id: string;
  label: string;
  sha256: string;
  seconds: number;
  start: number;
  sampleRate: number;
  frames: number;
  preview: Args;
  gainDb: number;
  input: Args;
};
type Trial = {
  until: number;
  key: string;
  refs: { id: string; source: number; label: string; start: number; sha256: string }[];
  seconds: number;
};

function comparePage(report: Outcome, bytes: Buffer[], title: string) {
  const template =
    typeof __LISTENING_ROOM__ === "string"
      ? __LISTENING_ROOM__
      : readFileSync(new URL("../scripts/listening.html", import.meta.url), "utf8");
  const source = {
    title,
    seconds: report.seconds,
    matched: report.matched,
    spread: report.spreadLU,
    clips: (report.clips as ClipReport[]).map((t, i) => ({
      id: t.id,
      label: t.label,
      gain: t.gainDb,
      start: t.start,
      rate: t.sampleRate,
      integrated: t.preview.integratedLUFS,
      peak: t.preview.estimatedTruePeakDbTP,
      correlation: t.preview.stereoCorrelation,
      waveform: waveform(bytes[i], 1000),
      audio: bytes[i].toString("base64"),
    })),
  };
  const safe = JSON.stringify(source).replace(
    /[<>&\u2028\u2029]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  insist(template.includes("/*STUDIO_DATA*/ null"), "Rebuild the offline listening room.");
  return template.replace("/*STUDIO_DATA*/ null", () => safe);
}
function waveform(data: Buffer, bins: number) {
  const frames = (data.length - 44) / 4;
  const pixels: number[][] = [];
  for (let i = 0; i < bins; i++) {
    let lo = 0,
      hi = 0;
    for (let j = Math.floor((i * frames) / bins); j < Math.floor(((i + 1) * frames) / bins); j++) {
      const left = data.readInt16LE(44 + j * 4),
        right = data.readInt16LE(46 + j * 4);
      lo = Math.min(lo, left, right);
      hi = Math.max(hi, left, right);
    }
    pixels.push([lo, hi]);
  }
  return pixels;
}

export function audioBuffers(response: Outcome) {
  const rows = response.clips as ClipReport[];
  const encoded = response._clips;
  insist(
    Array.isArray(rows) && rows.length > 0 && Array.isArray(encoded) && encoded.length === rows.length,
    "Missing WAV excerpts.",
  );
  return rows.map((row, i) => {
    const buf = Buffer.from(encoded[i], "base64");
    insist(
      buf.length === 44 + 4 * row.frames &&
        buf.toString("ascii", 0, 4) === "RIFF" &&
        buf.toString("ascii", 8, 12) === "WAVE" &&
        buf.readUInt16LE(22) === 2 &&
        buf.readUInt32LE(24) === row.sampleRate &&
        sha(buf) === row.sha256,
      "Audio content does not match the measurement.",
    );
    return buf;
  });
}
export async function saveRoom(dir: string, report: Outcome, title: string) {
  const data = audioBuffers(report);
  const root = join(dir, "试听对比.html");
  const paths: string[] = [];
  for (const [i, bytes] of data.entries()) {
    const file = join(dir, ["A.wav", "B.wav", "C.wav"][i]);
    await saveNew(file, bytes);
    paths.push(file);
  }
  const html = comparePage(report, data, title);
  const digest = await saveNew(root, html);
  const { _clips, ...meta } = report;
  await saveNew(
    join(dir, "Comparison.json"),
    JSON.stringify({ ...meta, audioCount: 0, title, htmlSHA256: digest }, null, 2) + "\n",
  );
  return { page: root, files: paths, htmlSHA256: digest };
}

export class ListeningRoom {
  // Per connection. Never retain raw audio, absolute paths or a key on disk.
  private trials = new Map<string, Trial>();
  private votes = new Map<
    string,
    { preference: string; chosenSource?: number; listener: string; at: string }[]
  >();
  prune() {
    for (const [ticket, value] of this.trials) if (value.until <= Date.now()) this.trials.delete(ticket);
  }
  private reveal(a: Args): Outcome {
    const ticket = String(a.ticket);
    const trial = this.trials.get(ticket);
    insist(trial, "Use a fresh blind ticket on the same MCP connection.");
    const allowed = trial.refs.map((r) => r.id);
    const notes = a.observations as Args[];
    const preference = String(a.preference);
    insist(
      [...allowed, "tie", "inconclusive"].includes(preference),
      "Select a version you heard, tie or inconclusive.",
    );
    insist(Array.isArray(notes) && notes.length > 0, "Include the observations that support this assessment.");
    for (const note of notes) {
      insist(
        allowed.includes(String(note.id)) &&
          Number(note.at) >= 0 &&
          Number(note.at) < trial.seconds &&
          String(note.comment).trim().length > 0,
        "Check the clip, relative listening time and observation.",
      );
      if (note.end !== undefined)
        insist(
          Number(note.end) > Number(note.at) && Number(note.end) <= trial.seconds + 1e-5,
          "Invalid observation end time.",
        );
    }
    const selected = trial.refs.find((r) => r.id === preference);
    this.trials.delete(ticket);
    const identical = new Set(trial.refs.map((t) => t.sha256)).size === 1;
    const voteKey = sha(stable([trial.key, a.listener]));
    const record = this.votes.get(voteKey) ?? [];
    record.push({
      preference,
      chosenSource: selected?.source,
      listener: String(a.listener),
      at: new Date().toISOString(),
    });
    if (record.length > 12) record.shift();
    if (this.votes.size >= 32 && !this.votes.has(voteKey)) this.votes.delete(this.votes.keys().next().value!);
    this.votes.set(voteKey, record);
    const consistent = !!selected && record.length > 1 && record.at(-2)?.chosenSource === selected.source;
    const verdict = identical
      ? "indistinguishable_pcm"
      : !selected
        ? "keep_both"
        : a.listener === "human"
          ? "user_preference"
          : consistent
            ? "repeat_preference"
            : "single_impression";
    return {
      status: "observed",
      comparison: trial.key,
      review: {
        verdict,
        identical,
        rounds: record.length,
        consistent,
        applied: false,
        suggestedSource:
          !identical && selected && (consistent || a.listener === "human") ? selected.source : undefined,
        history: record.slice(),
        scope:
          "Listener preferences only. A tie or a single model vote keeps both alternatives. Review the actual project and preview a restore before changing it.",
      },
      listener: a.listener,
      preference,
      ...(selected ? { chosenSource: selected.source } : {}),
      mapping: trial.refs,
      observations: notes.map((row) => ({
        ...row,
        sourceTime: +(trial.refs.find((r) => r.id === row.id)!.start + Number(row.at)).toFixed(5),
      })),
      scope:
        "User or model supplied impressions, not verified facts. Source numbers follow the original input order. No change applied.",
    };
  }
  async call(a: Args, signal?: AbortSignal): Promise<Outcome> {
    let created = false;
    try {
      this.prune();
      if (a.action === "reveal") return this.reveal(a);
      const input = a.clips as AudioTake[];
      const title = nameOf(a.title ?? "试听对比", 120);
      const blind = a.action === "blind";
      const files = a.action === "export";
      const clips = input.map((t, i) => ({
        ...t,
        label: nameOf(t.label ?? "版本 " + ["A", "B", "C"][i], 120),
      }));
      const includeAudio = files || a.includeAudio === true;
      const result = await native(
        "listen",
        {
          clips,
          action: "preview",
          seconds: a.seconds,
          matchLoudness: a.matchLoudness,
          targetLUFS: a.targetLUFS,
          includeAudio,
        },
        signal,
      );
      if (result.status !== "observed") return result;
      const rows = result.clips as ClipReport[];
      const plan =
        "audition_" +
        sha(
          stable({
            title,
            clips,
            rows,
            seconds: a.seconds,
            targetLUFS: a.targetLUFS,
            matchLoudness: a.matchLoudness,
          }),
        ).slice(0, 32);
      if (includeAudio) audioBuffers(result);
      if (blind) {
        insist(
          rows.length >= 2 && result.matched === true && new Set(rows.map((r) => r.sampleRate)).size === 1,
          "For blind trials, use level-matched, same-rate non-silent excerpts.",
        );
        const order = rows.map((_, i) => i);
        for (let i = order.length - 1; i > 0; i--) {
          const j = randomInt(i + 1);
          [order[i], order[j]] = [order[j], order[i]];
        }
        const ticket = randomUUID();
        const refs = order.map((source, i) => ({
          id: rows[i].id,
          source: source + 1,
          label: rows[source].label,
          start: rows[source].start,
          sha256: rows[source].sha256,
          ...(input[source].receipt
            ? { receipt: input[source].receipt, project: input[source].project ?? a.project }
            : {}),
        }));
        if (this.trials.size >= 16) this.trials.delete(this.trials.keys().next().value!);
        this.trials.set(ticket, {
          until: Date.now() + 900000,
          refs,
          seconds: Number(result.seconds),
          key: plan,
        });
        return {
          status: "observed",
          ticket,
          expiresInSeconds: 900,
          seconds: result.seconds,
          audioOrigin: input[0].receipt ? "retained_logic_output" : "audio_file",
          matched: true,
          clips: refs.map((t) => ({ id: t.id })),
          audioCount: rows.length,
          _clips: order.map((i) => (result._clips as string[])[i]),
          scope:
            "Randomized PCM16 excerpts in A/B/C order. Only reveal after listening. Supply listener, preference and timestamped observations. If audio is unavailable, do not guess.",
        };
      }
      if (!files) {
        const sources = input.map((t, i) => ({
          id: rows[i].id,
          origin: t.receipt ? "retained_logic_output" : (t.origin ?? "audio_file"),
          provenance: t.receipt ? "verified_receipt" : "file",
          project: t.project,
          receipt: t.receipt,
          takeSHA256: t.sourceSHA256,
          start: t.sourceStart ?? t.start ?? 0,
          previewSHA256: rows[i].sha256,
        }));
        const mixed = new Set(sources.map((s) => s.origin)).size > 1;
        return {
          ...result,
          plan,
          audioOrigin: mixed ? "mixed_sources" : sources[0].origin,
          sources,
          ...(input[0].receipt && !mixed ? { receipts: input.map((x) => x.receipt) } : {}),
        };
      }
      insist(a.confirm === true && a.plan === plan, "Preview the same excerpts before exporting.");
      const dir = await folderPath(a.directory);
      signal?.throwIfAborted();
      await makeDir(dir);
      created = true;
      const saved = await saveRoom(dir, result, title);
      const { _clips, ...meta } = result;
      return {
        ...meta,
        ...saved,
        status: "verified",
        audioCount: 0,
        directory: dir,
        plan,
        evidence: "WAV, local listening page and measurement hashes checked. Page was not opened.",
      };
    } catch (e) {
      if (created)
        return {
          status: "partial",
          code: "listening_export",
          message: String(e).slice(0, 340),
          directory: a.directory,
          retryWithoutInspection: false,
        };
      return problem("listening_input", String(e).slice(0, 340));
    }
  }
}
