import { writeFileSync } from "node:fs";
import { join } from "node:path";
export function wave(root, name, seconds, generate, { rate = 48000, channels = 2 } = {}) {
  const frames = Math.round(rate * seconds);
  const data = Buffer.alloc(44 + 2 * frames * channels);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(channels, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * channels * 2, 28);
  data.writeUInt16LE(2 * channels, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(data.length - 44, 40);
  for (let i = 0; i < frames; i++)
    for (let ch = 0; ch < channels; ch++) {
      const n = generate(i / rate, ch, i);
      data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(n * 32768))), 44 + 2 * (i * channels + ch));
    }
  const path = join(root, name + ".wav");
  writeFileSync(path, data);
  return path;
}
export const sine =
  (hz, level = 0.1) =>
  (t) =>
    level * Math.sin(2 * Math.PI * t * hz);
export async function stage(client, root, tracks, dir = "Original") {
  const a = { directory: join(root, dir), tracks, name: "Test" };
  const preview = await client.call("sync", { ...a, action: "preview" });
  if (!preview.plan) throw Error(JSON.stringify(preview));
  const done = await client.call("sync", { ...a, action: "stage", confirm: true, plan: preview.plan });
  if (done.status !== "verified") throw Error(JSON.stringify(done));
  return done.directory;
}
