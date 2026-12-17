// Strict subset of the macOS package format. All offsets are payload-relative.
// No in-place disk writer. Unknown records are opaque and survive byte-for-byte.
import { insist, nameOf, sha } from "./local.ts";
import { body, integer, readEvents, type Word } from "./score-events.ts";
export type RecordData = { tag: string; header: Buffer; p: Buffer; key: number; role: number };
export function parseRecords(data: Buffer) {
  insist(
    data.length >= 60 &&
      data.readUInt32LE(0) === 0xabc04723 &&
      data.readUInt32LE(16) === data.length - 24 &&
      data.readUInt32LE(20) === 0,
    "Not a framed Logic package.",
  );
  const version = data.readUInt16LE(4);
  insist([0x9d0, 0x9d1, 0x9d2].includes(version), "Unrecognized ProjectData revision. Do not edit.");
  const records: RecordData[] = [];
  for (let i = 24; i < data.length; ) {
    const header = data.subarray(i, i + 36);
    insist(header.length === 36 && records.length < 100000, "Invalid record count or header.");
    const size = header.readUInt32LE(28);
    insist(i + 36 + size <= data.length && header.readUInt32LE(32) === 0, "Unsupported record length.");
    records.push({
      tag: header.toString("latin1", 0, 4),
      key: header.readUInt16LE(10),
      role: header.readUInt16LE(6),
      header,
      p: data.subarray(i + 36, i + 36 + size),
    });
    i += 36 + size;
  }
  insist(records[0]?.tag === "gnoS", "Missing song header.");
  return { header: data.subarray(0, 24), version, records };
}
export function pack(format: ReturnType<typeof parseRecords>) {
  const header = Buffer.from(format.header);
  const parts = format.records.flatMap(({ header, p }) => {
    const h = Buffer.from(header);
    h.writeUInt32LE(p.length, 28);
    return [h, p];
  });
  const bytes = Buffer.concat([header, ...parts]);
  bytes.writeUInt32LE(bytes.length - 24, 16);
  return bytes;
}
export function unique<T>(hits: T[], label: string): T {
  insist(hits.length === 1, "Missing or ambiguous " + label + ".");
  return hits[0];
}
export function readLabel(p: Buffer, pos: number) {
  const size = p.readUInt16LE(pos),
    stop = pos + 2 + size + (size % 2);
  insist(size <= 1024 && stop <= p.length, "Unexpected Logic name field.");
  const value = new TextDecoder("utf8", { fatal: true }).decode(p.subarray(pos + 2, pos + 2 + size));
  return { value, stop, rest: p.subarray(stop) };
}
export function rename(r: RecordData, pos: number, value: unknown) {
  const bytes = Buffer.from(nameOf(value, 96)),
    { stop } = readLabel(r.p, pos),
    field = Buffer.alloc(2 + bytes.length + (bytes.length % 2));
  field.writeUInt16LE(bytes.length);
  bytes.copy(field, 2);
  r.p = Buffer.concat([r.p.subarray(0, pos), field, r.p.subarray(stop)]);
}
export const sequence = (r: RecordData) => readLabel(r.p, 16);
export type Track = {
  id: string;
  row: number;
  name: string;
  kind: string;
  slot: number;
  rowRecord: RecordData;
  env: RecordData;
  strip: RecordData;
  plugins: RecordData[];
};
export type Clip = {
  id: string;
  kind: "audio" | "midi";
  track: Track;
  start: number;
  name: string;
  placement: Buffer;
  length?: number;
  trim?: number;
  seq?: RecordData;
  events?: RecordData;
  words?: Word[];
  protected?: string;
  audio?: RecordData;
};
export function placements(record: RecordData) {
  const data = body(record.p, 80);
  insist(data.length <= 80 * 10000, "Too many placements.");
  return Array.from({ length: data.length / 80 }, (_, i) => {
    const p = data.subarray(i * 80, i * 80 + 80);
    insist([32, 36].includes(p.readUInt32LE(0)) && p[23] === 137, "Unknown region placement.");
    return p;
  });
}
export const serial = (r: RecordData) => r.header.readUInt16LE(14);
export const insertIndex = (r: RecordData) => r.header.readUInt16LE(18);
export function presetBlock(r: RecordData) {
  const p = r.p,
    tail = r.header.readUInt16LE(4) === 5 ? 20 : 16,
    bytes = p.readUInt32LE(152),
    offset = p.length - tail - bytes;
  insist(bytes > 0 && offset >= 172, "Unknown plug-in payload.");
  return { tail, bytes, offset, data: p.subarray(offset, -tail) };
}
export function audioChannels(r: RecordData) {
  if (
    r.tag !== "UCuA" ||
    r.p.length < 172 ||
    r.p.readUInt16LE(4) !== 1 ||
    ![4, 5].includes(r.header.readUInt16LE(4))
  )
    return;
  return { inputChannels: r.p[118], outputChannels: r.p[119] };
}

export function effectName(r: RecordData) {
  if (r.p.length < 144 || ![1, 2].includes(r.p.readUInt16LE(4))) return;
  if (r.p.toString("ascii", 132, 144) === "liPLxfua2blP") return "Pilot Bridge";
  return r.p.subarray(120, 132).toString("utf8").split("\0")[0].trim() || undefined;
}
export function compressorKey(r: RecordData) {
  if (
    r.p.length < 172 ||
    effectName(r) !== "Compressor" ||
    r.p[4] !== 1 ||
    r.p.toString("ascii", 132, 136) !== "GAME" ||
    r.p.readUInt32LE(140) !== 154 ||
    r.header.readUInt16LE(4) !== 5
  )
    return;
  const kind = r.p[144],
    index = r.p[145];
  if (!kind && !index) return { kind: "internal" };
  if (kind === 69) return { kind: "bus", bus: index + 1 };
  if (kind === 64 || kind === 67) return { kind: kind === 64 ? "audio" : "instrument", channel: index + 1 };
  return { kind: "other" };
}
export function describeTrack(t: Track) {
  return {
    id: t.id,
    row: t.row,
    name: t.name,
    kind: t.kind,
    ...(t.row && t.rowRecord.p.readUInt16LE(14) ? { depth: t.rowRecord.p.readUInt16LE(14) } : {}),
    input: t.strip.p.readInt16LE(94),
    output: t.strip.p.readInt16LE(92),
    sends: t.plugins
      .filter((x) => x.p[4] === 0 && x.p.length === 76)
      .map((x) => ({
        send: x.p[6] + 1,
        bus: x.p[20] - 1,
        preFader: !x.p[16],
        volumeDb: x.p.readUInt32LE(24)
          ? Math.round(4000 * Math.log10(x.p.readUInt32LE(24) / (90 * 2 ** 24))) / 100
          : null,
      })),
    volumeRaw: t.strip.p[85],
    pan: t.strip.p[89] - 64,
    plugins: t.plugins
      .filter((r) => effectName(r))
      .map((r) => ({
        slot: r.p[4] === 2 ? null : r.p.readUInt16LE(6) + (t.kind === "instrument" ? 1 : 2),
        midiSlot: r.p[4] === 2 ? r.p.readUInt16LE(6) + 1 : undefined,
        name: effectName(r),
        ...audioChannels(r),
        sidechain: compressorKey(r),
        bypass: r.p[112] === 0 ? false : r.p[112] === 1 ? true : undefined,
        digest: sha(r.p),
      })),
  };
}
export function describeClip(c: Clip) {
  return {
    id: c.id,
    track: c.track.id,
    name: c.name,
    kind: c.kind,
    start: c.start,
    length: c.length,
    startFrame: c.audio?.p.readUInt32LE(6),
    frames: c.audio?.p.readUInt32LE(22),
    loopTicks: c.placement[13] & 2 ? c.placement.readUInt32LE(28) : 0,
    trim: c.trim,
    events: c.words?.length,
    notes: c.words?.filter((w) => w.event.type === "note").length,
    protected: c.protected,
    content: c.events ? sha(c.events.p) : c.audio ? sha(c.audio.p) : undefined,
  };
}
export function projectModel(bytes: Buffer) {
  const format = parseRecords(bytes),
    rs = format.records;
  const rows = rs.filter((r) => r.tag === "karT" && r.role === 23 && r.key === 4 && r.p.length > 0);
  insist(
    rows.length > 0 &&
      rows.length <= 256 &&
      rows.every((r, i) => r.p.length >= 56 && insertIndex(r) === i && [1, 3].includes(r.p[0])),
    "Unsupported track list or folder.",
  );
  const tracks: Track[] = rows
    .filter((r) => r.p[0] === 1)
    .map((r) => {
      const slot = r.p.readUInt32LE(8),
        env = unique(
          rs.filter((v) => v.tag === "ivnE" && v.key === slot),
          "channel object",
        );
      const name = readLabel(env.p, 158),
        id = r.p.subarray(24, 40).toString("hex");
      insist(name.rest.length === 303 && env.p.readUInt32LE(16) === slot, "Unsupported track record.");
      const strip = unique(
        rs.filter(
          (v) => v.tag === "OCuA" && v.p.length >= 200 && v.p.subarray(-48, -32).equals(env.p.subarray(-16)),
        ),
        "channel strip",
      );
      const kind =
        strip.p[4] === 67
          ? "instrument"
          : strip.p[4] === 64
            ? "audio"
            : strip.p[4] === 66 && rows[insertIndex(r) + 1]?.p.readUInt16LE(14) === 1
              ? "stack"
              : "other";
      return {
        id,
        row: insertIndex(r) + 1,
        name: name.value,
        kind,
        slot,
        rowRecord: r,
        env,
        strip,
        plugins: rs.filter((x) => x.tag === "UCuA" && serial(x) === serial(strip) && x.key === strip.key),
      };
    });
  insist(
    new Set(tracks.map((t) => t.id)).size === tracks.length && tracks.length > 0,
    "Ambiguous track identifiers.",
  );
  const find = (tag: string, key: number, role = 23) =>
    unique(
      rs.filter((r) => r.tag === tag && r.key === key && r.role === role),
      tag + " sequence " + key,
    );
  const arrangement = find("qSvE", 4),
    placed = placements(arrangement);
  const clips: Clip[] = placed.map((p, i) => {
    const start = p.readUInt32LE(4) - 34560;
    const track = unique(
      tracks.filter((t) => t.row === p.readUInt16LE(20) && t.slot === p.readUInt32LE(16)),
      "placement destination",
    );
    if (p[0] === 36) {
      const key = p.readUInt32LE(44),
        n = p.readUInt32LE(40);
      const audio = unique(
        rs.filter((r) => r.tag === "gRuA" && r.key === key && serial(r) === n),
        "audio region",
      );
      return {
        id: "a" + key + "-" + n + "-" + i,
        kind: "audio",
        name: readLabel(audio.p, 74).value,
        start,
        track,
        placement: p,
        audio,
      };
    }
    const key = p.readUInt32LE(32),
      seq = find("qeSM", key),
      events = find("qSvE", key);
    const { value: name, rest } = sequence(seq);
    insist(rest.length === 279 && seq.p.readUInt32LE(8) === serial(events), "Unrecognized sequence layout.");
    const length = rest.readUInt32LE(60),
      trim = rest.readInt32LE(4);
    const clip: Clip = {
      id: "m" + key,
      kind: "midi",
      name,
      start,
      track,
      placement: p,
      seq,
      events,
      length,
      trim,
    };
    try {
      insist(
        start >= 0 &&
          length > 0 &&
          rest.readInt32LE(224) === start &&
          rest.readUInt32LE(204) === track.slot &&
          track.kind === "instrument",
        "Unsupported offset, track or source.",
      );
      insist(
        !rs.some((r) => r.tag === "karT" && r.role === 23 && r.key === key && r.p.length),
        "Folder or take.",
      );
      clip.words = readEvents(events.p);
    } catch (e) {
      clip.protected = String(e);
    }
    return clip;
  });
  insist(
    new Set(clips.map((c) => c.id)).size === clips.length,
    "Shared source or alias. Make independent copies in Logic first.",
  );
  const holders = find("qSvE", 8);
  let bodySnapshot = holders.p,
    auto = placements(holders);
  const automation = (t: Track) => {
    if (holders.p !== bodySnapshot) {
      auto = placements(holders);
      bodySnapshot = holders.p;
    }
    const slot = unique(
      auto.filter((p) => p[0] === 32 && p.readUInt32LE(16) === t.slot),
      "automation holder",
    ).readUInt32LE(32);
    const descriptor = find("qeSM", slot);
    insist(
      /^\*(Automation|自动化|自動化)$/i.test(sequence(descriptor).value),
      "Unsupported automation holder.",
    );
    return find("qSvE", slot);
  };
  return { format, rs, tracks, clips, find, arrangement, automation };
}
export type Score = ReturnType<typeof projectModel>;
export function tickFromBar(
  bar: number,
  beat: number,
  subTick: number,
  meter: { tick: number; numerator: number; denominator: number }[],
) {
  let current = 1;
  for (const [i, m] of meter.entries()) {
    const end = meter[i + 1]?.tick ?? Infinity,
      len = 3840 / m.denominator,
      step = len * m.numerator;
    insist(end === Infinity || (end - m.tick) % step === 0, "Meter change off the bar boundary.");
    if (bar < current + (end - m.tick) / step)
      return integer(
        m.tick +
          (bar - current) * step +
          (integer(beat, 1, m.numerator) - 1) * len +
          integer(subTick, 0, len - 1),
      );
    current += (end - m.tick) / step;
  }
  throw Error("Missing initial meter.");
}
