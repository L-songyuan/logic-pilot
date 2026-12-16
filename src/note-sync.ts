import { timingNotes } from "./note-timing.ts";
import { readLocal, sha, stable, insist } from "./local.ts";
import type { Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { parseStrict, summarize } from "./midi.ts";
import { convertEvents, type Context, type EventData, type LiveNote } from "./notes.ts";

type Note = LiveNote & { row?: number };
type Step = { row: number; field: "pitch" | "velocity"; expected: number; value: number };
const ticks = (n: number) => Math.round(960 * n);
// SMF summaries round quarter-note beats to eight decimal places. Compare
// the actual Logic grid, otherwise e.g. 247/960 is falsely reported as partial.
export function sameGrid(left: Note[], right: Note[]) {
  const canonical = (rows: Note[]) =>
    stable(rows.map((n) => ({ ...n, start: ticks(n.start), duration: ticks(n.duration) })));
  return canonical(left) === canonical(right);
}
function groups(notes: Note[]) {
  const blocks = new Map<string, Note[]>();
  for (const n of notes) {
    const key = [ticks(n.start), ticks(n.duration), n.channel].join("-");
    const row = blocks.get(key) ?? [];
    insist(!row.some((x) => x.pitch === n.pitch), "Ambiguous repeated simultaneous pitches.");
    row.push(n);
    blocks.set(key, row);
  }
  return blocks;
}
function collision(notes: Note[]) {
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    for (let j = i + 1; j < notes.length; j++) {
      const m = notes[j];
      if (n.channel !== m.channel || n.pitch !== m.pitch) continue;
      if (
        ticks(n.start) + ticks(n.duration) > ticks(m.start) &&
        ticks(m.start) + ticks(m.duration) > ticks(n.start)
      )
        return true;
    }
  }
  return false;
}
export function diffNotes(base: Note[], target: Note[], current: Note[], keep: boolean) {
  insist(
    base.length > 0 && target.length === base.length && current.length === base.length,
    "Inserted, removed or filtered notes need manual review.",
  );
  insist(
    !collision(base) && !collision(current) && !collision(target),
    "Overlapping notes at the same pitch cannot be mapped safely.",
  );
  const source = groups(base),
    next = groups(target),
    live = groups(current);
  const moves: Step[] = [],
    conflicts: Args[] = [];
  const final = current.map((n) => ({ ...n }));
  for (const [key, original] of source) {
    const desired = next.get(key),
      now = live.get(key);
    insist(
      desired?.length === original.length && now?.length === original.length,
      "Time, length, channel or displayed population changed.",
    );
    for (const old of original) {
      const b = original.length === 1 ? desired[0] : desired.find((n) => n.pitch === old.pitch);
      const c = original.length === 1 ? now[0] : now.find((n) => n.pitch === old.pitch);
      insist(
        b && c && c.row !== undefined,
        "Cannot unambiguously pair the chord. Split the revision into uniquely timed edits.",
      );
      const fields = (["velocity", "pitch"] as const).filter((f) => old[f] !== b[f] && c[f] !== b[f]);
      if (!fields.length) continue;
      if ((c.pitch !== old.pitch && c.pitch !== b.pitch) || fields.some((f) => c[f] !== old[f])) {
        conflicts.push({ row: c.row, old, current: c, target: b });
        continue;
      }
      for (const field of fields) {
        if (field === "pitch")
          insist(
            current.filter((n) => ticks(n.start) === ticks(old.start)).length === 1,
            "Do not change pitches inside simultaneous note groups.",
          );
        moves.push({ row: c.row, field, expected: c[field], value: b[field] });
        final.find((n) => n.row === c.row)![field] = b[field];
        insist(
          !collision(final),
          "This order would temporarily overlap notes. Use separate non-overlapping edits.",
        );
      }
    }
  }
  insist(moves.length <= 12, "Limit each update to 12 changed note fields.");
  return { moves, conflicts, allowed: !conflicts.length || keep, final };
}

async function score(path: string, index: number, signal?: AbortSignal) {
  const bytes = await readLocal(path, [".mid", ".midi"], 16 * 1024 * 1024, signal);
  const s = summarize(parseStrict(bytes), { trackIndex: index, limit: 4096 });
  const track = (s.tracks as Args[])[index - 1];
  insist(
    track &&
      Number(track.notes) > 0 &&
      Number(track.notes) <= 192 &&
      !track.unpaired &&
      !track.overlaps &&
      !track.zeroLength,
    "Use an unambiguous nonempty MIDI track with at most 192 notes.",
  );
  insist(
    Number(s.metadataCount) <= 4096 && Number(s.channelEventCount) <= 4096,
    "MIDI metadata budget exceeded.",
  );
  const notes = (s.notes as Args[]).map((n) => ({
    start: Number(n.start),
    duration: Number(n.duration),
    channel: Number(n.channel),
    pitch: Number(n.pitch),
    velocity: Number(n.velocity),
  }));
  insist(
    notes.every(
      (n) =>
        Math.abs(n.start * 960 - ticks(n.start)) < 0.0001 &&
        Math.abs(n.duration * 960 - ticks(n.duration)) < 0.0001,
    ),
    "Use note times representable at 960 ticks per quarter.",
  );
  const map = (s.metadata as Args[]).filter((m) => m.type === "setTempo" || m.type === "timeSignature");
  return { notes, sha: sha(bytes), map, controllers: s.channelEvents };
}
function liveNotes(out: Outcome, ctx: Context) {
  const events = out.events as EventData[];
  insist(Array.isArray(events) && events.length > 0 && events.length <= 192, "No complete visible list.");
  const list = events.filter((e) => /^(音符|Note)$/i.test(e.Status));
  const data = convertEvents(list, ctx);
  return data.notes.map((n, i) => ({ ...n, row: list[i].row }));
}
export async function syncNotes(a: Args, signal?: AbortSignal, run: typeof native = native): Promise<Outcome> {
  let sent = false;
  try {
    const { project, window, region, regionName, track, originBar, meter, division, bpm } = a;
    const identity = {
      project,
      window,
      region,
      regionName,
      track,
      originBar,
      meter,
      division,
      bpm,
      allowTiming: a.allowTiming === true,
    };
    const ctx = { originBar, meter, division, bpm } as Context;
    const base = await score(String(a.path), Number(a.trackIndex), signal),
      target = await score(String(a.targetPath), Number(a.trackIndex), signal);
    insist(
      stable(base.map) === stable(target.map) && stable(base.controllers) === stable(target.controllers),
      "Tempo, time signature or controller changes are outside this note operation.",
    );
    for (const meta of base.map) {
      if (meta.type === "setTempo")
        insist(Math.abs(Number(meta.bpm) - ctx.bpm) < 0.002, "The source tempo does not match.");
      if (meta.type === "timeSignature")
        insist(meta.numerator + "/" + meta.denominator === ctx.meter, "The source meter does not match.");
    }
    const snapshot = await run("notes", { ...identity, action: "previewSync" }, signal, true);
    if (snapshot.status !== "observed") return snapshot;
    const visible = liveNotes(snapshot, ctx);
    const { moves, conflicts, allowed, final } = a.allowTiming
      ? timingNotes(
          base.notes,
          target.notes,
          visible,
          snapshot.events as EventData[],
          ctx,
          Number(snapshot.endBar),
          a.keepManual === true,
        )
      : diffNotes(base.notes, target.notes, visible, a.keepManual === true);
    const plan = allowed
      ? "notes_" +
        sha(
          stable([
            identity,
            a.trackIndex,
            a.keepManual === true,
            snapshot.state,
            snapshot.endBar ?? null,
            base.sha,
            target.sha,
            moves,
          ]),
        ).slice(0, 40)
      : undefined;
    const info = {
      plan,
      allowed,
      moves,
      conflicts,
      total: visible.length,
      scope: a.allowTiming
        ? "Explicit single-line timing changes, preserving pitch, order and manual velocity edits. No note insertion or deletion."
        : "Pitch and velocity of the identified displayed rows only. Fixed meter/grid. No insertion, deletion, retiming, audition or transport change.",
    };
    if (a.action === "previewSync") return { status: "observed", ...info };
    insist(
      allowed && a.confirm === true && plan === a.plan,
      "Review the exact current note changes before accepting.",
    );
    if (!moves.length)
      return {
        status: "verified",
        ...info,
        completed: 0,
        evidence: "No applicable note changes. No writes sent.",
      };
    sent = true;
    const changed = await run(
      "notes",
      {
        action: "applySync",
        ...identity,
        ...(a.allowTiming ? { endBar: snapshot.endBar } : {}),
        state: snapshot.state,
        changes: moves,
        confirm: true,
      },
      signal,
      true,
    );
    if (changed.status !== "verified") return changed;
    insist(
      sameGrid(liveNotes(changed, ctx), final),
      "The final visible notes differ. Review the current list.",
    );
    return {
      status: "verified",
      ...info,
      completed: changed.completed,
      interaction: changed.interaction,
      evidence: "Read back all visible notes, including channel, timing and untouched notes. No project save.",
    };
  } catch (e) {
    if (sent)
      return {
        status: "partial",
        code: "note_revision",
        message: String(e).slice(0, 360),
        retryWithoutInspection: false,
      };
    return problem("note_preflight", String(e).slice(0, 360));
  }
}
