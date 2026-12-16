import type { Args } from "./catalog.ts";
import { body, endWord, integer, origin } from "./score-events.ts";
import { insist, sha } from "./local.ts";

type Point = { tick: number; value: number };
type Segment = { address: string; tick: number; node: boolean; value: number; raw: Buffer };
export function addressOf(a: Args) {
  switch (a.parameter) {
    case "volume":
      return "0/7";
    case "pan":
      return "0/10";
    case "mute":
      return "0/9";
    case "send":
      return "0/" + (27 + integer(a.send, 1, 8));
    case "plugin":
      return integer(a.slot, 1, 15) + "/" + integer(a.index, 0, 255);
    default:
      throw Error("Use volume, pan, mute, send or a mapped plug-in parameter.");
  }
}
const unity = 90 * 2 ** 24;
function decode(address: string, value: number) {
  if (address === "0/7") return value === 0 ? -144 : Math.round(Math.log10(value / unity) * 40000) / 1000;
  if (address === "0/10") return Math.round((value / 2 ** 24 - 64) * 1000) / 1000;
  if (address === "0/9") return value / 2 ** 24;
  return Math.round((value / 0x7fffffff) * 1e7) / 1e7;
}
function encode(address: string, value: number) {
  insist(Number.isFinite(value), "Invalid automation value.");
  if (address === "0/7") {
    insist(value >= -144 && value <= 6, "Volume range is -144 (off) to +6 dB.");
    return value === -144 ? 0 : Math.round(unity * 10 ** (value / 40));
  }
  if (address === "0/10") {
    insist(value >= -64 && value <= 63, "Pan is -64 to 63.");
    return Math.round((value + 64) * 2 ** 24);
  }
  if (address === "0/9") return integer(value, 0, 1) * 2 ** 24;
  insist(value >= 0 && value <= 1, "Use a normalized control value.");
  return Math.round(value * 0x7fffffff);
}
function segments(p: Buffer): Segment[] {
  const raw = body(p),
    result: Segment[] = [];
  for (let i = 0; i < raw.length; ) {
    insist(
      raw[i] >= 80 && raw[i] <= 95 && raw[i + 1] === 0,
      "Unsupported automation. Keep the existing lane intact.",
    );
    let end = i + 16;
    while (end < raw.length && raw[end] === 0 && raw[end + 7] === 0xbb) end += 16;
    const address = raw[i] - 80 + "/" + raw.readUInt16LE(i + 12);
    result.push({
      address,
      tick: raw.readUInt32LE(i + 4) - origin,
      value: decode(address, raw.readUInt32LE(i + 8)),
      node: !(raw[i + 15] & 64),
      raw: raw.subarray(i, end),
    });
    i = end;
  }
  return result;
}
export function lanes(p: Buffer) {
  const groups = new Map<string, Segment[]>();
  for (const e of segments(p)) {
    const g = groups.get(e.address) ?? [];
    g.push(e);
    groups.set(e.address, g);
  }
  return [...groups].map(([address, events]) => ({
    address,
    unit: address === "0/7" ? "dB" : address === "0/10" ? "pan" : address === "0/9" ? "switch" : "normalized",
    digest: sha(Buffer.concat(events.map((e) => e.raw))),
    points: events.filter((e) => e.node).map(({ tick, value }) => ({ tick, value })),
  }));
}
export function curve(data: Buffer, a: Args) {
  const address = addressOf(a),
    old = segments(data),
    points = a.points as Point[];
  insist(Array.isArray(points) && points.length <= 4096, "Supply the whole lane, or [] to remove it.");
  const events = old.filter((s) => s.address !== address);
  if (!points.length) insist(events.length < old.length, "No such lane to remove.");
  const [slot, parameter] = address.split("/").map(Number);
  function put(tick: number, v: number, cache: boolean) {
    const w = Buffer.alloc(16);
    w[0] = 80 + slot;
    w.writeUInt32LE(tick + origin, 4);
    w.writeUInt32LE(v, 8);
    w.writeUInt16LE(parameter, 12);
    w[15] = cache ? 64 : 1;
    events.push({ raw: w, tick, address, node: !cache, value: decode(address, v) });
  }
  for (const [i, pt] of points.entries()) {
    const tick = integer(pt.tick);
    insist(
      i ? tick > points[i - 1].tick : tick === 0,
      "Begin at tick 0, then use increasing automation ticks.",
    );
    const value = encode(address, pt.value);
    if (i && address !== "0/9") {
      const prev = points[i - 1],
        start = encode(address, prev.value),
        delta = tick - prev.tick;
      if (start !== value) {
        const step = Math.max(15, Math.ceil(delta / 2048));
        for (let j = step; j < delta; j += step) {
          insist(events.length < 200000, "Reduce automation density.");
          put(prev.tick + j, Math.round(start + ((value - start) * j) / delta), true);
        }
      }
    }
    put(tick, value, false);
  }
  const out = Buffer.concat([...events.sort((a, b) => a.tick - b.tick).map((x) => x.raw), endWord]);
  const check = lanes(out).find((l) => l.address === address)?.points ?? [];
  insist(
    check.length === points.length &&
      check.every((x, i) => x.tick === points[i].tick && Math.abs(x.value - points[i].value) < 0.01),
    "Node round trip failed.",
  );
  return out;
}
