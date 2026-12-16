import type { Args } from "./catalog.ts";
import { insist, stable, sha } from "./local.ts";
import type { Project } from "./sync.ts";
import { selected } from "./workspace-steps.ts";
import { bar, byLink, clean, grid, linkSource, type Driver, type Link, type Live } from "./workspace-model.ts";

// Structural changes have a separate contract. A partial split must never
// fall through to a trim, a file import, or another attempt by a second route.
export async function structurePlan(
  spec: Args,
  links: Link[],
  before: Project,
  from: string,
  after: Project,
  goal: string,
  live: Live,
  head: string,
  run: Driver,
  signal?: AbortSignal,
) {
  const start = linkSource(before, live, links, true),
    end = after.layout;
  const link = links.find((l) => l.id === spec.id),
    op = spec.operation;
  insist(
    link?.sourceClip && !link.bounds && selected(live, link) && links.length < 48,
    "Select one linked source clip with a unique label.",
  );
  insist(
    typeof spec.newId === "string" &&
      /^[A-Za-z][\w-]{0,31}$/.test(spec.newId) &&
      !links.some((l) => l.id === spec.newId),
    "Give the new clip an unused link ID.",
  );
  insist(
    end &&
      end.previous === from &&
      start.bpm === end.bpm &&
      before.rate === after.rate &&
      stable(start.lanes) === stable(end.lanes) &&
      stable(before.tracks) === stable(after.tracks) &&
      (start.sourceMidi ?? before.midi?.sha256) === end.sourceMidi,
    "Expected the direct child with the same source material, track names and automation.",
  );
  const other = start.clips.filter((x) => x.id !== link.sourceClip);
  for (const clip of other)
    insist(stable(clip) === stable(end.clips.find((c) => c.id === clip.id)), "A second source clip changed.");
  const input = start.clips.find((c) => c.id === link.sourceClip),
    left = end.clips.find((c) => c.id === link.sourceClip);
  const added = end.clips.filter((c) => !start.clips.some((x) => x.id === c.id));
  const right = added[0];
  insist(
    added.length === 1 &&
      input &&
      left &&
      left.track === input.track &&
      right.track === input.track &&
      left.source === input.source &&
      left.at === input.at &&
      right.at === left.at + left.frames,
    "Require one new adjacent part of the same source.",
  );
  if (op === "split")
    insist(
      spec.allowSplit === true &&
        left.frames + right.frames === input.frames &&
        right.source === input.source + left.frames,
      "Confirm an exact contiguous split of the original.",
    );
  else
    insist(
      op === "duplicate" &&
        left.frames === input.frames &&
        right.frames === input.frames &&
        right.source === input.source,
      "Require an exact repeat immediately after the original.",
    );
  const first = grid(left, after, end.bpm),
    last = grid(right, after, end.bpm);
  const intervals = [
    { from: first.at, to: last.at },
    { from: last.at, to: last.at + last.duration },
  ];
  insist(
    first.duration > 0 && last.duration > 0 && first.at + first.duration === last.at,
    "Only whole-bar structural changes.",
  );
  const ref = byLink(live, link);
  for (const r of live.regions.filter((r) => r.track === ref.track.track && r !== ref.region)) {
    const a = bar(r.start),
      b = bar(r.end);
    insist(
      a && b && (b <= first.at || a >= last.at + last.duration),
      "Check overlapping or ambiguous regions on the destination track.",
    );
  }
  insist(
    spec.learned === true && spec.expectedTitle && spec.binding && spec.destination,
    "Use an already verified named assignment.",
  );
  const request = {
    project: live.project,
    operation: op,
    expectedName: link.name,
    track: ref.track.track,
    region: ref.region?.region,
    destination: spec.destination,
    binding: spec.binding,
    expectedTitle: spec.expectedTitle,
    learned: true,
    route: "assignment",
    ...(op === "split" ? { allowSplit: true } : {}),
  };
  const preview = await run("edit", { ...request, action: "preview" }, signal, true);
  const predicted = preview.expected as Args[];
  insist(
    preview.status === "observed" &&
      preview.plan &&
      Array.isArray(predicted) &&
      predicted.length === 2 &&
      intervals.every(
        (p, i) =>
          predicted[i].kind === link.kind &&
          predicted[i].name === ref.region?.name &&
          predicted[i].from === (p.from - 1) * 4 &&
          predicted[i].to === (p.to - 1) * 4,
      ),
    "Native preview must match both parts. Check the learned assignment, selection and split playhead.",
  );
  const plan =
    "parts_" + sha(stable([spec, head, from, goal, live.stamp, preview.plan, intervals])).slice(0, 40);
  const report = {
    plan,
    allowed: true,
    mode: "structure",
    operation: op,
    id: link.id,
    newId: spec.newId,
    intervals,
    sourceClip: input.id,
    newSourceClip: right.id,
    route: "assignment",
    selectionMayChange: true,
    scope:
      "One immediate repeat or contiguous split by a confirmed mapping. Layout only. This can change the selection and has no automatic undo.",
  };
  const bind = (seen: Live) => {
    insist(
      !seen.blocked.length &&
        seen.identity === live.identity &&
        seen.project === live.project &&
        seen.clock === live.clock &&
        seen.regions.length === live.regions.length + 1 &&
        seen.tracks.length === live.tracks.length,
      "Unexpected project or clock change. Check the result.",
    );
    const plain = (s: Live) => s.tracks.map(({ selected, ...x }) => x);
    insist(stable(plain(live)) === stable(plain(seen)), "A track changed during the operation.");
    const appended: Link = { ...link, id: report.newId as string, sourceClip: right.id, bounds: intervals[1] };
    const next = links.map((l) => (l.id === link.id ? { ...l, bounds: intervals[0] } : l)).concat(appended);
    for (const l of [next.find((l) => l.id === link.id)!, appended]) {
      const item = byLink(seen, l);
      insist(
        item.region && clean(item.region.name) === l.label && item.region.name === ref.region?.name,
        "The new labels do not match the source.",
      );
    }
    linkSource(after, seen, next, true);
    return next;
  };
  return { report, bind, request: { ...request, action: "apply", confirm: true, plan: preview.plan } };
}
