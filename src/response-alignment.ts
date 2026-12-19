import type { Args } from "./catalog.ts";

type Take = { bytes: Buffer; meta: Args };

// Channel-wise mean removal keeps DC and hard-panned or anti-phase tracks
// from manufacturing a shared anchor. Gain cancels in normalized correlation.
function correlation(a: Int16Array, b: Int16Array, indices: Int32Array, lag: number) {
  let x = 0,
    y = 0,
    l = 0,
    r = 0,
    aa = 0,
    bb = 0,
    ab = 0;
  for (let j = 0; j < indices.length; j++) {
    const i = indices[j],
      k = i + lag * 2;
    const al = a[i],
      ar = a[i + 1],
      bl = b[k],
      br = b[k + 1];
    x += al;
    y += ar;
    l += bl;
    r += br;
    aa += al * al + ar * ar;
    bb += bl * bl + br * br;
    ab += al * bl + ar * br;
  }
  const n = indices.length;
  aa -= (x * x + y * y) / n;
  bb -= (l * l + r * r) / n;
  // Reject silence and quantization noise below 16 counts RMS.
  if (Math.min(aa, bb) < 2 * n * 16 ** 2) return 0;
  return (ab - (x * l + y * r) / n) / Math.sqrt(aa * bb);
}

// Search every integer lag on the same interior samples. Jitter the sampling
// grid deterministically to avoid locking onto a periodic waveform.
function peak(a: Int16Array, b: Int16Array, indices: Int32Array, limit: number, minimum: number) {
  const scores = new Float64Array(2 * limit + 1);
  let best = 0;
  for (let i = 0; i < scores.length; i++) {
    scores[i] = correlation(a, b, indices, i - limit);
    if (scores[i] > scores[best]) best = i;
  }
  if (scores[best] < minimum || best === 0 || best === 2 * limit) return;
  // Compare distinct local maxima, including competing edge peaks.
  for (let i = 0; i < scores.length; i++) {
    if (Math.abs(i - best) <= 1 || scores[i] < scores[best] - 0.04) continue;
    if ((!i || scores[i] >= scores[i - 1]) && (i === 2 * limit || scores[i] >= scores[i + 1])) return;
  }
  return { lag: best - limit, score: scores[best] };
}

export function alignTakes(takes: Take[]) {
  const reject = (reason: string) => ({
    accepted: false,
    offsets: [0, 0, 0],
    reason,
    commonFrames: 0,
    confidence: 0,
  });
  if (takes.length !== 3) return reject("take_count");
  const rate = Number(takes[0].meta.sampleRate),
    frames = Number(takes[0].meta.frames);
  if (
    !Number.isInteger(rate) ||
    rate < 8000 ||
    rate > 192000 ||
    !Number.isInteger(frames) ||
    frames < rate * 0.1 ||
    frames > 8 * rate ||
    takes.some(
      ({ bytes, meta }) =>
        Number(meta.frames) !== frames ||
        Number(meta.sampleRate) !== rate ||
        bytes.length !== 44 + frames * 4 ||
        bytes.toString("ascii", 0, 4) !== "RIFF" ||
        bytes.toString("ascii", 8, 16) !== "WAVEfmt " ||
        bytes.readUInt32LE(16) !== 16 ||
        bytes.readUInt16LE(20) !== 1 ||
        bytes.readUInt16LE(22) !== 2 ||
        bytes.readUInt32LE(24) !== rate ||
        bytes.readUInt16LE(32) !== 4 ||
        bytes.readUInt16LE(34) !== 16 ||
        bytes.toString("ascii", 36, 40) !== "data" ||
        bytes.readUInt32LE(40) !== frames * 4,
    )
  )
    return reject("sample_grid");

  const [a, b, c] = takes.map(({ bytes }) => {
    const samples = new Int16Array(frames * 2);
    for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(44 + 2 * i);
    return samples;
  });
  const limit = Math.floor(rate * 0.04);
  const width = Math.floor((frames - 2 * limit) / 3);
  const count = Math.min(384, width);
  const anchors: { b: number; c: number; dense: Int32Array }[] = [];
  for (let section = 0; section < 3; section++) {
    const indices = Int32Array.from(
      { length: count },
      (_, i) => 2 * (limit + section * width + Math.floor(((i + ((i * 0.61803398875) % 1)) * width) / count)),
    );
    const repeat = peak(a, c, indices, limit, 0.9);
    if (!repeat) continue;
    const variant = peak(a, b, indices, limit, 0.72);
    if (!variant) continue;
    const step = Math.max(1, Math.floor(width / 8192));
    const dense = Int32Array.from(
      { length: Math.floor(width / step) },
      (_, i) => 2 * (limit + section * width + i * step),
    );
    anchors.push({ b: variant.lag, c: repeat.lag, dense });
  }

  if (anchors.length < 2) return reject("no_unique_shared_anchor");
  // One translation for the complete take. Never warp a changing tempo.
  const median = (key: "b" | "c") => anchors.map((v) => v[key]).sort((x, y) => x - y)[1];
  // EQ phase changes can move the local B peak by a few samples. Resolve
  // sub-millisecond differences once over the shared interval.
  const grid = Int32Array.from(
    { length: Math.min(frames - 2 * limit, 65536) },
    (_, i) => 2 * (limit + Math.floor((i * (frames - 2 * limit)) / Math.min(frames - 2 * limit, 65536))),
  );
  const tolerance = Math.ceil(rate * 0.00005);
  const offset = (samples: Int16Array, key: "b" | "c") => {
    const center = median(key);
    if (anchors.every((v) => v[key] === center)) return center;
    let lag = center,
      score = -1;
    for (let i = Math.max(-limit, center - tolerance); i <= Math.min(limit, center + tolerance); i++) {
      const value = correlation(a, samples, grid, i);
      if (value > score) {
        lag = i;
        score = value;
      }
    }
    return lag;
  };
  const offsets = [0, offset(b, "b"), offset(c, "c")];
  if (anchors.some((v) => Math.abs(v.b - offsets[1]) > tolerance || Math.abs(v.c - offsets[2]) > 1))
    return reject("inconsistent_anchors");
  const span = Math.max(...offsets) - Math.min(...offsets);
  if (span >= limit) return reject("lag_limit");
  // Confirm all three pairings at the actual offsets on a denser grid.
  let confidence = 1;
  for (const { dense } of anchors) {
    const repeat = correlation(a, c, dense, offsets[2]);
    const variant = correlation(a, b, dense, offsets[1]);
    const cross = correlation(
      c,
      b,
      dense.map((i) => i + 2 * offsets[2]),
      offsets[1] - offsets[2],
    );
    if (repeat < 0.9 || variant < 0.72 || cross < 0.72) return reject("weak_anchor");
    confidence = Math.min(confidence, repeat, variant, cross);
  }
  return {
    accepted: true,
    offsets,
    reason: "shared_anchor",
    commonFrames: frames - span,
    confidence,
  };
}
