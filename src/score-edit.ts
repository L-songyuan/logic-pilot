import { auditRoutes, allocateSequence, estimateSequences, extendEnd, projectRange } from "./score-safety.ts";
import { pilotUnits } from "./direct-template.ts";
import { reconcile } from "./score-merge.ts";
import { cloneChannel, adjustTableSize } from "./score-channels.ts";
import { stackEdit } from "./score-stacks.ts";
import { expectation, type Control } from "./score-check.ts";
import {
  type MediaChange,
  audioInfo,
  trimAudio,
  cloneAudio,
  fixedAudioTick,
  replaceMedia,
  addMedia,
  recoverAudio,
} from "./score-media.ts";
import { bus, returns, pluginEdit, selectTrack, slotOf, stockLoader } from "./score-plugins.ts";
import { type Args } from "./catalog.ts";
import { insist, stable, sha, nameOf } from "./local.ts";
import { curve, addressOf, lanes, patchCurve, restoreCurve } from "./score-automation.ts";
import {
  integer,
  writeEvents,
  importPerformance,
  perform,
  eventKey,
  eventValue,
  reviseWord,
  endWord,
  type Word,
} from "./score-events.ts";
import {
  projectModel,
  sequence,
  rename,
  pack,
  unique,
  type Clip,
  type Track,
  type Score,
  describeClip,
  describeTrack,
  readLabel,
  serial,
  effectName,
} from "./score-format.ts";
import { readMaps, writeMaps } from "./score-maps.ts";
function track(m: Score, id: unknown) {
  return selectTrack(m, id);
}
export function clip(m: Score, id: unknown) {
  return unique(
    m.clips.filter((c) => c.id === id),
    "region ID",
  );
}
function putAt(c: Clip, t: Track, tick: number) {
  integer(tick);
  insist(c.kind === "audio" ? t.kind === "audio" : t.kind === "instrument", "Incompatible destination.");
  insist(c.placement.readUInt16LE(2) === 0, "Fractional sample placements are protected.");
  c.track = t;
  c.start = tick;
  c.placement.writeUInt32LE(tick + 34560, 4);
  c.placement.writeUInt32LE(t.slot, 16);
  c.placement.writeUInt16LE(t.row, 20);
  if (c.seq) {
    const v = sequence(c.seq).rest;
    v.writeUInt32LE(t.slot, 204);
    v.writeInt16LE(-t.row, 212);
    v.writeInt32LE(tick, 224);
  }
}
function label(c: Clip, v: unknown) {
  c.name = nameOf(v, 96);
  if (c.seq) rename(c.seq, 16, c.name);
  else if (c.audio) rename(c.audio, 74, c.name);
}
function size(c: Clip, length: number) {
  integer(length, 1);
  insist(c.seq, "Expected MIDI region.");
  sequence(c.seq).rest.writeUInt32LE(length, 60);
  c.length = length;
}
function material(c: Clip, words: Word[]) {
  insist(c.events && c.length && c.trim === 0, "Replace events only on untrimmed MIDI regions.");
  insist(
    words.every((w) => w.event.tick < c.length!),
    "An event begins beyond the region end. Resize first.",
  );
  c.events.p = writeEvents(words);
  c.words = words;
}
function remove(m: Score, c: Clip) {
  if (c.seq) {
    const key = c.seq.key;
    const group = m.rs.filter((v) => v.key === key && v.role === 23);
    insist(
      group.length === 3 &&
        group.some((x) => x.tag === "karT" && !x.p.length) &&
        !m.clips.some(
          (other) =>
            other !== c &&
            other.kind === "midi" &&
            other.placement.readUInt32LE(8) === key &&
            other.placement.readUInt32LE(8) !== other.placement.readUInt32LE(32),
        ),
      "Region " +
        c.id +
        " may have shared content. Inspect the related regions first: " +
        m.clips
          .filter((v) => v !== c && v.placement.readUInt32LE(8) === key)
          .map((v) => v.id)
          .join(", "),
    );
    for (const r of group) m.rs.splice(m.rs.indexOf(r), 1);
  }
  m.clips.splice(m.clips.indexOf(c), 1);
}
function duplicate(m: Score, c: Clip, t: Track, start: number, name: string, source = m) {
  const d: Clip = { ...c, placement: Buffer.from(c.placement) };
  if (c.seq) {
    const key = c.seq.key,
      group = source.rs.filter((v) => v.key === key && v.role === 23);
    insist(
      group.length === 3 && group.some((x) => x.tag === "karT" && !x.p.length),
      "Complex regions cannot be copied.",
    );
    const { key: next, tag } = allocateSequence(m);
    d.id = "m" + next;
    const copies = group.map((r) => {
      const result = { ...r, key: next, header: Buffer.from(r.header), p: Buffer.from(r.p) };
      result.header.writeUInt16LE(next, 10);
      if (r === c.seq) {
        d.seq = result;
        result.p.writeUInt32LE(tag, 8);
        const v = sequence(result).rest;
        v.writeUInt32LE(next, 172);
      }
      if (r === c.events) {
        d.events = result;
        result.header.writeUInt16LE(tag, 14);
      }
      return result;
    });
    const anchor = source === m ? m.rs.indexOf(group.at(-1)!) : m.rs.findLastIndex((r) => r.role === 23);
    insist(anchor >= 0, "Missing MIDI pool.");
    m.rs.splice(anchor + 1, 0, ...copies);
    d.placement.writeUInt32LE(next, 8);
    d.placement.writeUInt32LE(next, 32);
  } else {
    d.audio = cloneAudio(m, c, d.placement);
    d.id = "a" + d.audio.key + "-" + serial(d.audio) + "-" + m.clips.length;
  }
  d.placement[15] &= 127;
  label(d, name);
  putAt(d, t, start);
  m.clips.push(d);
  return d;
}
function split(m: Score, c: Clip, at: number, newName: string) {
  insist(
    c.words && c.length && c.trim === 0 && at > c.start && at < c.start + c.length,
    "Split an untrimmed MIDI region inside its bounds.",
  );
  const offset = at - c.start;
  const right = duplicate(m, c, c.track, at, newName);
  const l: Word[] = [],
    r: Word[] = [];
  for (const w of c.words) {
    const e = w.event;
    if (e.tick >= offset) r.push(reviseWord(w, { ...e, tick: e.tick - offset }));
    else if (e.type === "note" && e.tick + e.duration! > offset) {
      l.push(reviseWord(w, { ...e, duration: offset - e.tick }));
      r.push(reviseWord(w, { ...e, tick: 0, duration: e.tick + e.duration! - offset }));
    } else l.push(w);
  }
  size(right, c.length - offset);
  size(c, offset);
  material(c, l);
  material(right, r);
  return right;
}
function modifyNotes(c: Clip, a: Args) {
  const words = c.words!,
    patches = a.patches as Args[],
    pending = new Map(patches.map((p) => [p.key, p]));
  insist(pending.size === patches.length, "Repeated event reference.");
  const updated: Word[] = [];
  words.forEach((w, i) => {
    const key = eventKey(w, i),
      patch = pending.get(key);
    if (!patch) {
      updated.push(w);
      return;
    }
    pending.delete(key);
    if (patch.remove === true) {
      insist(!patch.set, "Choose remove or set.");
      return;
    }
    insist(patch.set && Object.keys(patch.set).length, "Supply event fields to update.");
    updated.push(reviseWord(w, eventValue({ ...w.event, ...(patch.set as Args) })));
  });
  insist(!pending.size, "A referenced event changed or disappeared.");
  material(c, updated);
}
function overlap(m: Score, a: Clip, b: Clip) {
  if (a.track.id !== b.track.id) return false;
  const end = (c: Clip) =>
    c.start +
    (c.placement[13] & 2
      ? c.placement.readUInt32LE(28)
      : (c.length ?? fixedAudioTick(m, c, audioInfo(c)!.frames)));
  return end(a) > b.start && end(b) > a.start;
}
function adjustRows(m: Score, t: Track, create: boolean, retainChannel = false) {
  insist(
    m.tracks.every((v, i) => v.row === i + 1 && v.kind !== "other") && m.tracks.length < 254,
    "Use a flat arrangement.",
  );
  const main = unique(
    m.rs.filter((x) => x.tag === "karT" && x.role === 23 && x.key === 4 && x.p[0] === 3),
    "master row",
  );
  insist(main.header.readUInt16LE(18) === m.tracks.length, "Unsupported master track placement.");
  adjustTableSize(m, 4, m.tracks.length + 1, create ? 1 : -1);
  let id = t.id;
  if (create) {
    const rowRecord = {
      ...t.rowRecord,
      header: Buffer.from(t.rowRecord.header),
      p: Buffer.from(t.rowRecord.p),
    };
    const uuid = Buffer.from(sha(stable([t.id, m.tracks.map((x) => x.id), "shared"])).slice(0, 32), "hex");
    uuid[6] = 64 | (uuid[6] & 15);
    uuid[8] = 128 | (uuid[8] & 63);
    uuid.copy(rowRecord.p, 24);
    id = uuid.toString("hex");
    rowRecord.p[2] &= 254;
    rowRecord.p[40] &= 223;
    rowRecord.p[43] &= 191;
    const row = m.tracks.length + 1;
    rowRecord.header.writeUInt16LE(row - 1, 18);
    m.rs.splice(m.rs.indexOf(main), 0, rowRecord);
    m.tracks.push({ ...t, rowRecord, id, row });
  } else {
    insist(
      m.tracks.length > 1 &&
        !m.clips.some((x) => x.track.id === t.id) &&
        (retainChannel || m.tracks.some((x) => x !== t && x.slot === t.slot)) &&
        !(t.rowRecord.p[2] & 1),
      "Delete only an unselected empty lane with another track retaining the channel.",
    );
    m.rs.splice(m.rs.indexOf(t.rowRecord), 1);
    m.tracks.splice(t.row - 1, 1);
    m.tracks.forEach((x, i) => {
      x.row = i + 1;
      x.rowRecord.header.writeUInt16LE(i, 18);
    });
    for (const c of m.clips) putAt(c, c.track, c.start);
  }
  main.header.writeUInt16LE(m.tracks.length, 18);
  return id;
}
// Restore just a removed arrange row to the original dormant channel.
// Never guess a channel by index or transplant over a new performance.
function recoverRow(m: Score, old: Track) {
  insist(
    m.tracks.length < 254 &&
      !m.tracks.some((x) => x.id === old.id || x.slot === old.slot || x.name === old.name),
    "Another track has reused the channel, name or identity.",
  );
  const env = unique(
    m.rs.filter(
      (r) => r.tag === "ivnE" && r.key === old.slot && r.p.subarray(-16).equals(old.env.p.subarray(-16)),
    ),
    "retained channel",
  );
  const strip = unique(
    m.rs.filter((r) => r.tag === "OCuA" && r.p.subarray(-48, -32).equals(env.p.subarray(-16))),
    "retained mixer strip",
  );
  insist(
    strip.p[4] === old.strip.p[4] && readLabel(env.p, 158).value === old.name,
    "Dormant channel identity changed.",
  );
  const plugins = m.rs.filter((x) => x.tag === "UCuA" && serial(x) === serial(strip) && x.key === strip.key);
  const master = unique(
    m.rs.filter((x) => x.tag === "karT" && x.role === 23 && x.key === 4 && x.p[0] === 3),
    "master row",
  );
  const row = m.tracks.length + 1;
  insist(master.header.readUInt16LE(18) === row - 1, "Unexpected master row.");
  const record = {
    ...old.rowRecord,
    p: Buffer.from(old.rowRecord.p),
    header: Buffer.from(old.rowRecord.header),
  };
  record.header.writeUInt16LE(row - 1, 18);
  record.p[2] &= 254;
  record.p[40] &= 223;
  record.p[43] &= 191;
  adjustTableSize(m, 4, row, 1);
  m.rs.splice(m.rs.indexOf(master), 0, record);
  master.header.writeUInt16LE(row, 18);
  const t = { ...old, env, strip, plugins, rowRecord: record, row };
  m.tracks.push(t);
  reposition(m, t, Math.min(old.row, row));
  return t;
}
function reposition(m: Score, t: Track, to: number) {
  insist(
    m.tracks.every((x) => x.row === m.tracks.indexOf(x) + 1) && m.tracks.every((x) => x.kind !== "other"),
    "Only flat track lists can be reordered.",
  );
  const selected = m.tracks.map((x) => x.rowRecord.p[2] & 1);
  const rows = m.tracks.map((x) => m.rs.indexOf(x.rowRecord));
  m.tracks.splice(t.row - 1, 1);
  m.tracks.splice(integer(to, 1, m.tracks.length + 1) - 1, 0, t);
  m.tracks.forEach((x, i) => {
    x.row = i + 1;
    x.rowRecord.p[2] = (x.rowRecord.p[2] & 254) | selected[i];
    m.rs[rows[i]] = x.rowRecord;
    x.rowRecord.header.writeUInt16LE(i, 18);
  });
  for (const c of m.clips) putAt(c, c.track, c.start);
}
export function summarizeScore(m: Score) {
  let output;
  try {
    output = describeTrack(bus(m));
  } catch {
    output = null;
  }
  return {
    format: m.format.version,
    ppq: 960,
    output,
    returns: returns(m).map(describeTrack),
    ...readMaps(m),
    tracks: m.tracks.map((t) => {
      let automation;
      try {
        automation = lanes(m.automation(t).p).map(({ address, digest, unit, points }) => ({
          address,
          digest,
          unit,
          nodes: points.length,
        }));
      } catch {
        automation = null;
      }
      return { ...describeTrack(t), automation };
    }),
    regions: m.clips.map(describeClip),
  };
}
export async function editScore(input: Buffer, a: Args, restore?: Buffer) {
  const m = projectModel(Buffer.from(input)),
    before = summarizeScore(m);
  insist(
    m.format.version === 2514,
    "Native writes require a Logic 13.0.1-format source. Re-save a copy in Logic first.",
  );
  const direct = pilotUnits(m).length === 0;
  const changes: Args[] = [],
    changed = new Set<Clip>(),
    media: MediaChange[] = [];
  if (a.tempos || a.meters || a.markers) {
    writeMaps(m, a);
    changes.push({ operation: "maps" });
  }
  if (a.extendEndTick !== undefined) {
    extendEnd(m, a.extendEndTick);
    changes.push({ operation: "extendEnd", endTick: a.extendEndTick });
  }
  const requests = (a.edits ?? []) as Args[];
  const sequences = estimateSequences(m, requests);
  if (!requests.some((x) => ["removeTrack", "delete", "join"].includes(String(x.op))))
    insist(
      sequences.requested <= sequences.available,
      "Insufficient independent sequence IDs: need " +
        sequences.requested +
        ", available " +
        sequences.available +
        ".",
    );
  const aliases = new Map<string, string>();
  const loadStock = stockLoader();
  const controls: Control[] = [];
  for (const [editIndex, original] of requests.entries()) {
    try {
      const op = { ...original };
      for (const field of ["track", "destination", "region", "other", "sourceTrack", "expectedPluginDigest"]) {
        if (typeof op[field] === "string" && String(op[field]).startsWith("$")) {
          const ref = aliases.get(String(op[field]));
          insist(ref, "Unknown or forward reference " + op[field] + ". Define it earlier in the same list.");
          op[field] = ref;
        }
      }
      const remember = (id: string) => {
        if (op.as === undefined) return;
        const key = String(op.as);
        insist(
          /^\$[a-zA-Z][a-zA-Z0-9_]{0,27}$/.test(key) && !aliases.has(key),
          "Use a unique $name for each new object.",
        );
        aliases.set(key, id);
      };
      const trackID = op.track,
        kind = op.op;
      if (kind === "summingStack" || kind === "unstack") {
        insist(Array.isArray(op.members), "Choose ordered stack members.");
        op.members = op.members.map((id) => {
          insist(
            !String(id).startsWith("$") || aliases.has(String(id)),
            "Unknown or forward stack member " + id + ". Define it before use.",
          );
          return aliases.get(String(id)) ?? id;
        });
        const result = stackEdit(m, op);
        if (kind === "summingStack") remember(result.parent);
        changes.push({ operation: kind, ...result });
        continue;
      }
      if (["removeTrack", "restoreTrack", "order", "shareChannel", "removeLane"].includes(String(kind))) {
        insist(
          m.tracks.every((t) => !t.rowRecord.p.readUInt16LE(14) && t.kind !== "stack"),
          "Unstack before changing the track topology.",
        );
      }
      if (kind === "removeTrack") {
        const t = track(m, trackID),
          items = m.clips.filter((x) => x.track === t);
        insist(
          m.tracks.includes(t) &&
            t.name === op.name &&
            m.tracks.filter((x) => x.slot === t.slot).length === 1 &&
            op.expectedRegions === items.length &&
            items.every((c) => !c.protected) &&
            !(t.rowRecord.p[2] & 1),
          "Supply the exact name, UUID and expectedRegions of an unselected independent track.",
        );
        for (const r of items) remove(m, r);
        adjustRows(m, t, false, true);
        changes.push({
          operation: kind,
          track: t.id,
          name: t.name,
          removedRegions: items.length,
          retainedChannel: true,
        });
        continue;
      }
      if (kind === "restoreTrack" || kind === "recoverRegion") {
        insist(restore, "Supply the original saved version in from.");
        const prior = projectModel(restore);
        const old = track(prior, trackID);
        insist(
          prior.tracks.includes(old) &&
            m.tracks.some((t) =>
              prior.tracks.some((v) => v.id === t.id && t.env.p.subarray(-16).equals(v.env.p.subarray(-16))),
            ),
          "Restore from the same project lineage.",
        );
        const clips =
          kind === "restoreTrack" ? prior.clips.filter((c) => c.track === old) : [clip(prior, op.region)];
        insist(
          kind !== "restoreTrack" || (old.name === op.name && op.expectedRegions === clips.length),
          "Verify the archived track name and region count.",
        );
        const target = kind === "restoreTrack" ? recoverRow(m, old) : track(m, old.id);
        for (const original of clips) {
          insist(original.track.id === target.id && !original.protected, "Wrong or protected region.");
          const next = original.audio
            ? await recoverAudio(m, prior, original, String(a.source), String(a.from))
            : duplicate(m, original, target, original.start, original.name, prior);
          if (next.audio) putAt(next, target, original.start);
          changed.add(next);
          if (kind === "recoverRegion") remember(next.id);
        }
        changes.push({ operation: kind, track: target.id, restored: clips.length });
        continue;
      }
      if (kind === "cloneTrack" || kind === "newReturn") {
        const donor = track(m, trackID);
        // A top-level append leaves the hierarchy and all existing row
        // references intact. Never clone an implicit child or a stack header.
        if (
          kind === "cloneTrack" &&
          m.tracks.some((t) => t.kind === "stack" || t.rowRecord.p.readUInt16LE(14))
        ) {
          const children = m.tracks.filter((t) => t.rowRecord.p.readUInt16LE(14) !== 0);
          const routes = auditRoutes(m);
          insist(
            donor.rowRecord.p.readUInt16LE(14) === 0 &&
              children.length > 0 &&
              children.length === routes.verifiedStackChildren &&
              routes.issues.length === 0,
            "Append from an independent top-level channel with verified single-level stacks.",
          );
        }
        const next = cloneChannel(m, donor, op);
        remember(next.id);
        const copies: Clip[] = [];
        if (op.copyRegions)
          for (const source of m.clips.filter((c) => c.track === donor)) {
            insist(!source.protected, "Cannot copy a protected source.");
            const created = duplicate(m, source, next, source.start, source.name);
            changed.add(created);
            copies.push(created);
          }
        changes.push({
          operation: kind,
          track: next.id,
          source: donor.id,
          name: next.name,
          independent: true,
          copied: copies.length,
        });
        continue;
      }
      if (String(kind).startsWith("restore")) insist(restore, "Supply a verified prior package in from.");
      if (kind === "shareChannel" || kind === "removeLane") {
        const t = track(m, trackID);
        insist(["instrument", "audio"].includes(t.kind), "Use an audio or software instrument track.");
        const id = adjustRows(m, t, kind === "shareChannel");
        changes.push({ operation: kind, track: trackID, lane: id, sharedChannel: true });
        continue;
      }
      if (
        trackID &&
        [
          "bypass",
          "preset",
          "send",
          "removeSend",
          "sidechain",
          "pilotMidi",
          "insert",
          "replacePlugin",
          "repairStereo",
          "removePlugin",
          "orderPlugin",
          "parameters",
          "restorePlugin",
          "mix",
          "restoreMix",
          "automation",
          "patchAutomation",
          "restoreLane",
        ].includes(String(kind))
      ) {
        const target = track(m, trackID);
        insist(
          m.tracks.filter((v) => v.slot === target.slot).length <= 1,
          "This strip is shared. Avoid editing a second lane implicitly.",
        );
      }
      if (
        [
          "bypass",
          "preset",
          "send",
          "removeSend",
          "sidechain",
          "pilotMidi",
          "insert",
          "replacePlugin",
          "repairStereo",
          "removePlugin",
          "orderPlugin",
          "parameters",
          "restorePlugin",
        ].includes(String(kind))
      ) {
        await pluginEdit(m, op, restore, loadStock);
        if (
          op.as !== undefined &&
          ["insert", "replacePlugin", "repairStereo", "parameters", "sidechain", "bypass"].includes(
            String(kind),
          )
        ) {
          const channel = track(m, trackID);
          const current = unique(
            channel.plugins.filter((p) => p.p[4] === 1 && slotOf(channel, p) === op.slot),
            "updated plug-in",
          );
          remember(sha(current.p));
        }
        if (kind === "parameters")
          for (const { index, field } of op.moves as Args[]) {
            controls.push({
              track: String(trackID),
              slot: Number(op.slot),
              index: index as number | undefined,
              field: field as string | undefined,
            });
          }
        changes.push({ operation: kind, track: trackID, slot: op.slot });
        continue;
      }
      insist(
        trackID !== "stereo-out" ||
          ["automation", "patchAutomation", "restoreLane", "mix", "restoreMix"].includes(String(kind)),
        "Only mixer, automation and chain edits support the output.",
      );
      if (
        ["trackName", "order", "automation", "patchAutomation", "mix", "restoreLane", "restoreMix"].includes(
          String(kind),
        )
      ) {
        const t = track(m, trackID);
        if (kind === "trackName") {
          insist(m.tracks.filter((x) => x.slot === t.slot).length <= 1, "This channel is shared.");
          rename(t.env, 158, op.name);
          t.name = nameOf(op.name, 96);
        }
        if (kind === "order") reposition(m, t, integer(op.row, 1, m.tracks.length));
        if (kind === "mix" || kind === "restoreMix") {
          const prev = kind === "restoreMix" ? track(projectModel(restore!), trackID) : undefined;
          const gain = prev
            ? prev.strip.p[85]
            : op.volumeDb == null
              ? undefined
              : Math.round(90 * 10 ** (Number(op.volumeDb) / 40));
          const pan = prev ? prev.strip.p[89] : op.pan == null ? undefined : integer(op.pan, -64, 63) + 64;
          insist(gain !== undefined || pan !== undefined, "Choose volumeDb or pan.");
          const active = lanes(m.automation(t).p);
          if (gain !== undefined) {
            insist(
              t.strip.p[85] === t.strip.p[119] && !active.some((x) => x.address === "0/7"),
              "Volume is automated or inconsistent.",
            );
            t.strip.p[85] = t.strip.p[119] = integer(gain, 0, 127);
          }
          if (pan !== undefined) {
            insist(!active.some((x) => x.address === "0/10"), "Pan is automated.");
            t.strip.p[89] = integer(pan, 0, 127);
          }
        }
        if (kind === "automation" || kind === "patchAutomation" || kind === "restoreLane") {
          const holder = m.automation(t),
            address = addressOf(op);
          if (op.parameter === "send")
            insist(
              t.plugins.some((r) => r.p[4] === 0 && r.p.length === 76 && r.p[6] + 1 === op.send),
              "Verify an existing mapped send first.",
            );
          if (op.parameter === "plugin") {
            const insert = unique(
              t.plugins.filter(
                (r) =>
                  r.p[4] === 1 &&
                  effectName(r) &&
                  r.p.readUInt16LE(6) === (t.kind === "instrument" ? Number(op.slot) - 1 : Number(op.slot) - 2),
              ),
              "matched plug-in slot",
            );
            insist(
              sha(insert.p) === op.expectedPluginDigest,
              "Verify the exact instrument/effect before mapping automation.",
            );
          }
          if (kind === "restoreLane") {
            const from = projectModel(restore!),
              then = from.automation(track(from, trackID));
            holder.p = restoreCurve(holder.p, then.p, op);
          } else holder.p = kind === "patchAutomation" ? patchCurve(holder.p, op) : curve(holder.p, op);
        }
        changes.push({ operation: kind, track: t.id });
        continue;
      }
      const c = clip(m, op.region);
      insist(
        !trackID ||
          ["move", "duplicate", "create", "trimAudio", "addAudio"].includes(String(kind)) ||
          c.track.id === trackID,
        "Specified track and region differ.",
      );
      insist(!c.protected, "Cannot edit this region: " + c.protected);
      const target = trackID ? track(m, trackID) : c.track;
      let added: Clip | undefined;
      switch (kind) {
        case "regionName":
          if (c.audio) insist(m.clips.filter((x) => x.audio === c.audio).length === 1, "Audio name is shared.");
          label(c, op.name);
          break;
        case "addAudio": {
          const next = await addMedia(m, c, op);
          insist(
            media.reduce((n, t) => n + t.data.length, 0) + next.media.data.length <= 300000000,
            "Reduce the amount of new media.",
          );
          added = next.clip;
          putAt(added, target, integer(op.tick));
          label(added, op.name);
          media.push(next.media);
          break;
        }
        case "audioFile": {
          const next = await replaceMedia(m, c, op);
          insist(
            !media.some((x) => x.file === next.file) &&
              media.reduce((n, t) => n + t.data.length, 0) + next.data.length <= 300000000,
            "Repeated audio slot or more than 300 MB of replacements.",
          );
          media.push(next);
          if (op.name) label(c, op.name);
          changed.add(c);
          break;
        }
        case "trimAudio": {
          trimAudio(m, c, integer(op.startFrame), integer(op.frames, 1));
          if (op.tick !== undefined) putAt(c, target, integer(op.tick));
          changed.add(c);
          break;
        }
        case "move":
          putAt(c, target, integer(op.tick));
          changed.add(c);
          break;
        case "resize":
          size(c, integer(op.length, 1));
          changed.add(c);
          break;
        case "duplicate":
        case "create":
          added = duplicate(m, c, target, integer(op.tick), op.name ? nameOf(op.name) : c.name);
          if (kind === "create") {
            insist(
              added.seq && added.trim === 0 && op.name,
              "Use an untrimmed MIDI seed and name the new region.",
            );
            size(added, integer(op.length, 1));
            material(added, await sourceWords(op));
          }
          break;
        case "loop": {
          const length = integer(op.length);
          insist(
            !length || length >= (c.length ?? fixedAudioTick(m, c, audioInfo(c)!.frames)),
            "Loop end precedes the source end.",
          );
          c.placement[13] = length ? c.placement[13] | 2 : c.placement[13] & ~2;
          c.placement.writeUInt32LE(length || 0x3fffffff, 28);
          changed.add(c);
          break;
        }
        case "split": {
          insist(!(c.placement[13] & 2), "Disable looping before splitting.");
          if (c.audio) {
            const old = audioInfo(c)!,
              frames = integer(op.frames, 1, old.frames - 1);
            const target = c.start + fixedAudioTick(m, c, frames);
            added = duplicate(m, c, c.track, target, nameOf(op.name));
            trimAudio(m, c, old.startFrame, frames);
            trimAudio(m, added, old.startFrame + frames, old.frames - frames);
          } else added = split(m, c, integer(op.tick), nameOf(op.name));
          changed.add(c);
          break;
        }
        case "join": {
          const other = clip(m, op.other);
          insist(
            other !== c && !(c.placement[13] & 2) && !(other.placement[13] & 2),
            "Choose two independent, unlooped regions.",
          );
          if (c.audio && other.audio) {
            const x = audioInfo(c)!,
              y = audioInfo(other)!;
            insist(
              c.track === other.track &&
                x.fileKey === y.fileKey &&
                x.startFrame + x.frames === y.startFrame &&
                other.start === c.start + fixedAudioTick(m, c, x.frames),
              "Join only consecutive frames of the same source.",
            );
            trimAudio(m, c, x.startFrame, x.frames + y.frames);
            remove(m, other);
            changed.add(c);
            break;
          }
          insist(
            c.words &&
              other.words &&
              other.track === c.track &&
              c.length &&
              other.length &&
              c.start + c.length === other.start &&
              !c.trim &&
              !other.trim,
            "Join adjacent untrimmed MIDI regions on one track.",
          );
          const offset = c.length;
          size(c, c.length + other.length);
          material(c, [
            ...c.words,
            ...other.words.map((w) => reviseWord(w, { ...w.event, tick: w.event.tick + offset })),
          ]);
          remove(m, other);
          changed.add(c);
          break;
        }
        case "delete":
          remove(m, c);
          break;
        case "restoreRegion":
        case "restoreNotes": {
          insist(restore, "Choose a saved version to restore.");
          const old = clip(projectModel(restore), op.region);
          insist(
            old.seq &&
              old.events &&
              old.words &&
              c.seq &&
              c.events &&
              old.trim === c.trim &&
              c.track.id === old.track.id,
            "Choose corresponding MIDI regions from the same project.",
          );
          if (kind === "restoreRegion") {
            label(c, old.name);
            putAt(c, c.track, old.start);
            size(c, old.length!);
            changed.add(c);
          } else
            insist(
              c.length === old.length && c.name === old.name && c.start === old.start,
              "Boundaries or name differ. Inspect and restore the entire region.",
            );
          c.events.p = old.events.p;
          c.words = old.words;
          break;
        }
        case "replace":
        case "append": {
          insist(c.words, "MIDI region required.");
          const incoming = await sourceWords(op);
          material(c, kind === "replace" ? incoming : [...c.words, ...incoming]);
          break;
        }
        case "merge": {
          insist(
            c.words && restore,
            "Supply the original saved version as from and a proposed event list or MIDI file.",
          );
          const old = clip(projectModel(restore), c.id);
          insist(
            old.words &&
              old.track.id === c.track.id &&
              old.name === c.name &&
              old.length === c.length &&
              old.start === c.start &&
              old.trim === c.trim,
            "Region identity or boundaries changed. Reinspect before merging.",
          );
          const merged = reconcile(old.words, c.words, await sourceWords(op), op.keepManual === true);
          material(c, merged.words);
          changes.push({
            operation: "merge",
            region: c.id,
            manualEvents: merged.manualEvents,
            conflicts: merged.conflicts,
          });
          continue;
        }
        case "patch":
          insist(c.words && Array.isArray(op.patches) && op.patches.length, "Choose exact MIDI event keys.");
          modifyNotes(c, op);
          break;
        case "perform":
          insist(c.words && c.length, "MIDI region required.");
          material(c, perform(c.words, c.length, op));
          break;
        default:
          throw Error("Unknown edit.");
      }
      if (added) {
        changed.add(added);
        remember(added.id);
      }
      changes.push({ operation: kind, region: c.id, newRegion: added?.id });
    } catch (e) {
      throw Error(
        "Edit " +
          (editIndex + 1) +
          " (" +
          original.op +
          ", " +
          (original.track ?? original.region ?? "project") +
          ") " +
          (e instanceof Error ? e.message : String(e)),
      );
    }
  }
  insist(changes.length, "No edits supplied.");
  for (const c of changed)
    if (m.clips.includes(c)) {
      insist(
        !m.clips.some((o) => o !== c && overlap(m, o, c)),
        "Destination overlaps an existing region: " +
          c.id +
          " on " +
          c.track.name +
          ". Preserve all requested edits when resolving.",
      );
    }
  // A channel-only repair must not reorder simultaneous or unsorted regions.
  if (!changes.every((c) => c.operation === "repairStereo")) {
    m.clips.sort((a, b) => a.start - b.start);
    m.clips.forEach((c, i) => {
      if (c.audio) c.id = "a" + c.audio.key + "-" + serial(c.audio) + "-" + i;
    });
    m.arrangement.p = Buffer.concat([...m.clips.map((c) => c.placement), endWord]);
  }
  const bytes = pack(m.format);
  insist(media.length || !bytes.equals(input), "No effective change.");
  insist(
    !direct || !pilotUnits(m).length,
    "Do not introduce Pilot audio or MIDI devices into a direct project.",
  );
  const loaded = projectModel(bytes),
    after = summarizeScore(loaded);
  insist(stable(after) === stable(summarizeScore(m)), "Package failed semantic verification.");
  const range = projectRange(loaded, Number(a.tailTicks ?? 0));
  if (a.extendEndTick !== undefined)
    insist(range.endTick === a.extendEndTick, "Project end did not round-trip.");
  const warnings = [
    ...(range.overflow
      ? [
          "Project ends before content or requested tail. Preview again with extendEndTick >= " +
            range.requiredEnd +
            ".",
        ]
      : []),
    ...(range.endTick === null ? ["Project end is not independently verified."] : []),
    ...(range.unknownAudioRegions ? ["Some audio durations need host review."] : []),
  ];
  return {
    bytes,
    changes,
    before,
    after,
    media,
    range,
    warnings,
    sequences,
    verification: expectation(loaded, controls, a.extendEndTick !== undefined),
  };
}
async function sourceWords(op: Args): Promise<Word[]> {
  insist(
    [!!op.midiPath, Array.isArray(op.events), Array.isArray(op.noteRows)].filter(Boolean).length === 1,
    "Choose exactly one of events, noteRows, or midiPath with trackIndex.",
  );
  if (op.midiPath) return importPerformance(String(op.midiPath), integer(op.trackIndex, 1, 4096));
  if (Array.isArray(op.noteRows))
    return (op.noteRows as number[][]).map((row) => {
      insist(Array.isArray(row) && [4, 5].includes(row.length), "Use [tick,pitch,duration,velocity,channel?].");
      const [tick, pitch, duration, velocity, channel = 1] = row;
      return { event: eventValue({ type: "note", tick, pitch, duration, velocity, channel }) };
    });
  return (op.events as Args[]).map((x) => ({ event: eventValue(x) }));
}
