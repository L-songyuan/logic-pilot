import { readLocal } from "./local.ts";
import { join } from "node:path";
import { type Args } from "./catalog.ts";
import { type Score, describeTrack, projectModel } from "./score-format.ts";
import { bus, returns } from "./score-plugins.ts";
import { lanes } from "./score-automation.ts";
import { readMaps } from "./score-maps.ts";
import { sha, stable } from "./local.ts";

// Bind a solo to its own performance and the whole downstream mixer. A
// re-save can rewrite another instrument's state without changing this path.
// Exact insert payloads are intentional: unresolved changes require a retest.
export function voiceKeys(m: Score) {
  const targets = new Map<string, string>();
  try {
    const channel = (t: Score["tracks"][number]) => [
      describeTrack(t),
      t.plugins.map((r) => sha(r.p)),
      lanes(m.automation(t).p).map((l) => [l.address, l.digest]),
    ];
    const chain = [bus(m), ...returns(m)];
    const linked = (t: Score["tracks"][number]) =>
      describeTrack(t).plugins.some((p) => p.sidechain && p.sidechain.kind !== "internal");
    if (chain.some(linked)) return targets;
    const mixer = sha(
      stable([
        readMaps(m),
        chain.map(channel),
        m.tracks.map((t) => [t.id, t.slot, t.name, t.kind, t.strip.p.readInt16LE(92), describeTrack(t).sends]),
      ]),
    );
    for (const t of m.tracks) {
      if (t.kind !== "instrument" || linked(t) || m.tracks.filter((v) => v.name === t.name).length !== 1)
        continue;
      const clips = m.clips.filter((c) => c.track === t);
      if (!clips.length || clips.some((c) => !c.words || !c.events || c.protected)) continue;
      const data = clips.map((c) => [c.start, c.trim, c.length, sha(c.placement), sha(c.events!.p)]);
      targets.set(t.name, sha(stable([mixer, channel(t), data])));
    }
  } catch {
    targets.clear();
  }
  return targets;
}
export async function readVoiceKeys(ctx: Args) {
  const path = ctx.documentPath;
  if (typeof path !== "string" || !path.startsWith("/") || !path.endsWith(".logicx"))
    return new Map<string, string>();
  try {
    const b = await readLocal(join(path, "Alternatives/000/ProjectData"), [""], 128 * 1024 * 1024);
    if (sha(b) === ctx.diskSHA256) return voiceKeys(projectModel(b));
  } catch {
    /* Exact-version evidence remains usable. */
  }
  return new Map<string, string>();
}
