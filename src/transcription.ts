import { join } from "node:path";
import { realpath } from "node:fs/promises";
import { type Args } from "./catalog.ts";
import { type Outcome, native, problem } from "./bridge.ts";
import { fields, token, list } from "./compact.ts";
import { folderPath, readLocal, digestFile, sha, stable, makeDir, saveNew, insist } from "./local.ts";
import { type Score, projectModel } from "./score-format.ts";
import { score, packageInfo } from "./score.ts";
import { projectPath } from "./template.ts";
import { loadBook } from "./master-state.ts";
import { pinBest } from "./master.ts";
import type { Hearing } from "./hearing.ts";
import { transcriptionNotes } from "./transcription-notes.ts";
import { fidelityScore, iterationDecision } from "./transcription-score.ts";
import { verifyDelivery } from "./transcription-delivery.ts";
import { comparePassage, audioHash, tierLimit, type Passage, type AudioResult } from "./transcription-media.ts";

const scopeOf = (goal: unknown) =>
  goal === "transcription" ? "score" : goal === "remake" ? "remake" : undefined;
type Scope = "score" | "remake";
const cost = "自主迭代会多轮分析、试听和修改，可能消耗较多额度和时间。";
export const iterationQuestion = "本次扒谱或忠实复刻，使用普通模式还是开启自主迭代？" + cost;
const advice: Record<string, string> = {
  pitch: "重新听起音与和弦内声，区分泛音、回声和独立音符，核对音区及移调。",
  rhythm: "逐击核对起音、力度、时值、滑音及实际音源延迟。",
  voices: "从参考独立重查缺失和多余声部，按独立演奏、包络或空间需要拆分或合并。",
  timbre: "同一乐句另做音源或预设候选，比较谐波、起音和失真层。",
  dynamics: "比较持续音内的演变，重绘包络、调制、弯音或自动化。",
  bass: "分开测底鼓瞬态、次低音轨迹与侧链恢复，核对相位。",
  space: "核对声道、声像、发送、返回、早期反射和单声道兼容性。",
  master: "对照未配平的响度、峰值、动态，核对总线和限制器。",
  listening: "用有差异的同一乐句等响度听 A/B，记录时间和能听到的区别。",
};
const routes: Record<string, string> = {
  tone: "tone",
  note: "phrase",
  phrase: "phrase",
  layer: "section",
  section: "section",
  mix: "mix",
  master: "mix",
  delivery: "delivery",
};
export function verificationRoute(change: string): Outcome {
  const tier = routes[change];
  const route: Args = {
    tone: "指定单一乐器独奏，短录后恢复，与独立目标对照；混合原曲仅供诊断。",
    phrase: "保留前后起音与尾部，回录受影响的乐句并检查邻近拍。",
    section: "同段分组诊断后恢复全混，核对段落及衔接。",
    mix: "先用已保存主工程的连续全混回录覆盖各段；整曲母带或总线定稿时才需要完整并轨。",
    delivery: "按交付要求并轨一次，以 bounceId 查询并复用完成的文件做质量检查。",
  };
  return {
    status: "observed",
    tier,
    maxSeconds: tier === "delivery" ? undefined : tierLimit[tier as keyof typeof tierLimit],
    method: route[tier],
    fullBounce: tier === "delivery" ? "once_if_requested" : tier === "mix" ? "at_mix_milestone" : "unnecessary",
    followup: tier === "delivery" ? "delivery" : "spot",
    automaticPlayback: false,
  };
}
const small = (a: Args) =>
  fields(
    a,
    "score confidence coverage minimum weakest gaps partial eligible metTarget serious critical belowFloor",
  );
const rounded = (v: unknown) =>
  JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "number" ? Math.round(x * 1e5) / 1e5 : x)));
type Pass = ReturnType<typeof fidelityScore>;
type Cell = {
  id: string;
  weight: number;
  metrics: Args;
  issues: Args[];
  proof: Args;
  notes?: Args;
  listening?: Args;
};
type Entry = {
  round: number;
  report: Pass;
  candidate: Candidate;
  at: number;
  cells: Cell[];
  recovery?: string;
  midi?: Buffer;
};
type Candidate = {
  division?: number;
  kind: "midi" | "master";
  path: string;
  key: string;
  core: string;
  digest: string;
  route?: string;
  pid?: number;
  project?: string;
};
type Ticket = {
  id: string;
  section: string;
  candidate: "A" | "B";
  start: number;
  seconds: number;
  round: number;
  until: number;
};
type Plan = {
  source?: string;
  referencePath?: string;
  referenceDigest?: string;
  referenceMidiDigest?: string;
  anchorPath?: string;
  anchorsDigest?: string;
  notes: Args;
  sections: Passage[];
  weights?: Args;
  target: number;
  floor: number;
  maxRounds: number;
  patience: number;
  minGain: number;
  maxMinutes?: number;
  maxChecks: number;
  requireBounce: boolean;
  strictNotes: boolean;
  alignmentMs: number;
};
type Round = { candidate?: Candidate; cells: Map<string, Cell> };
type State = {
  job: string;
  scope: Scope;
  mode: "standard" | "iterative";
  plan?: Plan;
  started: number;
  round: number;
  checks: number;
  stale: number;
  stop?: string;
  active: Round;
  tickets: Map<string, Ticket>;
  history: Args[];
  best?: Entry;
  last?: Entry;
  delivery?: Args;
  spots: Map<string, { score: number; checks: number }>;
};
type Session = { job?: string; project?: string; paused: boolean };
const newRound = (): Round => ({ cells: new Map() });
const midiDigest = async (f: unknown, signal?: AbortSignal) => {
  insist(typeof f === "string", "Provide the independent MIDI path.");
  return (await digestFile(f, [".mid", ".midi"], 16 << 20, signal)).sha256;
};
function limits(s: State) {
  const p = s.plan;
  if (!p) return;
  if (p.maxMinutes && Date.now() - s.started >= p.maxMinutes * 60000) return "time_budget";
  if (s.checks >= p.maxChecks) return "check_budget";
}
function compactEntry(b?: Entry) {
  if (b)
    return {
      round: b.round,
      ...small(b.report),
      key: b.candidate.key,
      recovery: b.recovery,
      retainedMidi: !!b.midi,
    };
}
function summary(s: State): Args {
  return {
    mode: s.mode,
    scope: s.scope,
    round: s.round,
    checks: s.checks,
    stale: s.stale,
    stopReason: s.stop ?? limits(s),
    planned: !!s.plan,
    maxRounds: s.plan?.maxRounds,
    maxChecks: s.plan?.maxChecks,
    maxMinutes: s.plan?.maxMinutes,
    measured: [...s.active.cells.keys()],
    remaining: s.plan?.sections.filter((t) => !s.active.cells.has(t.id)).map((t) => t.id),
    awaitingListening:
      s.scope === "remake"
        ? [...s.active.cells.values()].filter((t) => !t.listening).map((t) => t.id)
        : undefined,
    best: compactEntry(s.best),
    latest: compactEntry(s.last),
    deliveryChecked: !!s.delivery,
    targetMet: s.best?.report.metTarget === true,
    technicalCertificationSeparate: true,
  };
}
function options(s: State, p: Plan) {
  return { scope: s.scope, target: p.target, floor: p.floor, weights: p.weights };
}
function priorities(report: Pass) {
  const seen = new Set<string>();
  const cues: Args[] = report.priorities;
  const weak = report.weakest;
  const suggestions =
    !cues.length && !report.metTarget && weak
      ? [
          {
            section: weak.section,
            dimension: weak.dimension,
            code: "weakest_dimension",
            severity: 100 - Number(weak.score),
          },
        ]
      : report.priorities;
  return suggestions
    .filter((i) => {
      const k = i.section + "/" + i.dimension;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 10)
    .map((i) => ({
      ...i,
      method: advice[i.dimension],
      tier: routes[
        (
          {
            pitch: "note",
            rhythm: "phrase",
            voices: "layer",
            timbre: "tone",
            dynamics: "phrase",
            bass: "section",
            space: "mix",
            master: "master",
            listening: "phrase",
          } as Record<string, string>
        )[i.dimension]
      ],
    }));
}
async function makePlan(a: Args, scope: Scope, signal?: AbortSignal): Promise<Plan> {
  const remake = scope === "remake";
  const notes = fields(a, "anchors completeReference tolerance referenceMidi trackMap");
  let anchorsDigest: string | undefined;
  if (a.anchorPath) {
    const raw = await readLocal(String(a.anchorPath), [".json"], 12 << 20, signal);
    notes.anchors = JSON.parse(raw.toString("utf8"));
    anchorsDigest = sha(raw);
  }
  if (notes.anchors !== undefined) {
    insist(
      Array.isArray(notes.anchors) && notes.anchors.length > 0 && notes.anchors.length <= 20000,
      "Provide 1–20000 independent reference events.",
    );
    for (const n of list(notes.anchors))
      insist(
        n &&
          typeof n.track === "string" &&
          n.track.trim() &&
          Number.isInteger(n.tick) &&
          Number(n.tick) >= 0 &&
          Number.isInteger(n.pitch) &&
          Number(n.pitch) >= 0 &&
          Number(n.pitch) <= 127,
        "Check each independent anchor.",
      );
  }
  if (!remake)
    insist(
      (notes.referenceMidi || notes.anchors) && !a.referencePath && !a.requireBounce,
      "Score work needs an independent reference MIDI or notes, without audio delivery.",
    );
  if (remake)
    insist(
      typeof a.referencePath === "string" && !!a.referencePath && typeof a.source === "string",
      "Choose the independent reference recording and a named master for the remake.",
    );
  const sections: Passage[] = [];
  for (const r of list(a.sections)) {
    const id = String(r.id).normalize("NFC").trim();
    const { fromTick, toTick } = r;
    const previous = sections.at(-1);
    insist(
      id && Number(toTick) > Number(fromTick) && (!previous || previous.toTick === fromTick),
      "Use named contiguous half-open sections in 960 PPQ.",
    );
    if (remake) {
      insist(
        r.referenceStart !== undefined && r.seconds !== undefined && Number(r.seconds) <= 60,
        "Remake sections need referenceStart and 0.4–60 seconds. Split long sections.",
      );
      insist(
        !previous || Math.abs(previous.referenceStart + previous.seconds - Number(r.referenceStart)) <= 0.002,
        "Keep all reference windows contiguous to 2 ms.",
      );
    }
    const seconds = Number(r.seconds ?? 0);
    sections.push({
      id,
      fromTick: Number(fromTick),
      toTick: Number(toTick),
      referenceStart: Number(r.referenceStart ?? 0),
      seconds,
      weight: Number(r.weight ?? (remake ? seconds : Number(toTick) - Number(fromTick))),
    });
  }
  const target = Number(a.target ?? 90),
    floor = Number(a.floor ?? Math.min(75, target));
  const weights = a.weights as Args | undefined;
  fidelityScore({ scope, target, floor, weights, sections: sections.map((t) => ({ ...t, metrics: {} })) });
  const maxRounds = Number(a.maxRounds ?? 8);
  insist(!remake || typeof a.source === "string", "Choose a named master for the remake before planning.");
  const source = a.source ? await realpath(await projectPath(a.source)) : undefined;
  if (source)
    insist(
      source.endsWith(".logicx") && !source.split("/").includes(".logic-pilot"),
      "Use only a named master.",
    );
  return {
    source,
    notes,
    anchorPath: a.anchorPath as string | undefined,
    anchorsDigest,
    sections,
    weights,
    target,
    floor,
    maxRounds,
    patience: Number(a.patience ?? 2),
    minGain: Number(a.minGain ?? 0.5),
    maxMinutes: a.maxMinutes as number | undefined,
    maxChecks: Number(a.maxChecks ?? Math.max(48, sections.length * maxRounds * 3)),
    requireBounce: remake && a.requireBounce !== false,
    strictNotes: a.strictNotes === undefined ? !remake : a.strictNotes === true,
    referencePath: a.referencePath as string | undefined,
    alignmentMs: Number(a.alignmentMs ?? 40),
    referenceDigest: remake ? await audioHash(a.referencePath, signal) : undefined,
    referenceMidiDigest: a.referenceMidi ? await midiDigest(a.referenceMidi, signal) : undefined,
  };
}

type Binding = { candidate: Candidate; m?: Score };
async function verifyFiles(p: Plan, signal?: AbortSignal) {
  if (p.referencePath)
    insist(
      (await audioHash(p.referencePath, signal)) === p.referenceDigest,
      "Reference recording changed. Start a fresh comparison.",
    );
  if (p.referenceMidiDigest)
    insist(
      (await midiDigest(p.notes.referenceMidi, signal)) === p.referenceMidiDigest,
      "Reference MIDI changed. Start a fresh comparison.",
    );
  if (p.anchorsDigest)
    insist(
      sha(await readLocal(String(p.anchorPath), [".json"], 12 << 20, signal)) === p.anchorsDigest,
      "Reference note list changed.",
    );
}
async function bind(
  p: Plan,
  session: Session,
  a: Args,
  remake: boolean,
  signal?: AbortSignal,
): Promise<Binding> {
  if (!p.source) {
    insist(
      !remake && typeof a.midiPath === "string",
      "Bind a named source in the remake plan. Pure score work may use midiPath.",
    );
    const digest = await midiDigest(a.midiPath, signal);
    return { candidate: { path: a.midiPath, kind: "midi", digest, core: digest, key: digest } };
  }
  insist(!a.midiPath, "The planned candidate is a saved Logic document.");
  const input = await packageInfo(p.source, true, signal);
  const book = await loadBook(p.source);
  insist(
    input.source === p.source &&
      !book.pending &&
      !book.applying &&
      !book.attachment &&
      input.payloadDigest &&
      ["none", "display", "journal"].includes(String(input.autosaveState)),
    "Save the exact candidate and settle drafts or interruptions before scoring.",
  );
  const candidate: Candidate = {
    path: p.source,
    kind: "master",
    core: input.projectDataSHA256,
    digest: input.digest,
    key: input.payloadDigest,
  };
  if (remake || session.project) {
    insist(
      session.project && (!a.project || a.project === session.project),
      "Attach the active task to the named master.",
    );
    const live = await score(
      { action: "verify", source: p.source, project: session.project, division: a.division },
      signal,
    );
    insist(
      live.status === "verified" &&
        live.arrangementMatched &&
        live.edited === false &&
        live.projectDataSHA256 === candidate.core &&
        Number.isInteger(live.pid),
      "Check the saved arrangement, project and actual division.",
    );
    candidate.project = session.project;
    candidate.pid = Number(live.pid);
    candidate.division = a.division as number | undefined;
  }
  return { candidate, m: projectModel(input.bytes) };
}
function sameVersion(before: Candidate, after: Candidate) {
  return (
    before.kind === after.kind &&
    before.path === after.path &&
    before.core === after.core &&
    before.key === after.key &&
    before.pid === after.pid
  );
}
function sameRound(before: Candidate, after: Candidate) {
  return sameVersion(before, after) && before.project === after.project && before.route === after.route;
}
function blind(r: AudioResult) {
  return r.preview
    ? {
        _clips: r.preview.waves,
        audioOrigin: "level_matched_pair",
        sources: ["reference_file", r.origin],
        order: "blinded",
        audioCount: 2,
        spreadLU: r.preview.spreadLU,
        listenAt: r.preview.listenAt,
        listenSeconds: r.preview.seconds,
      }
    : {};
}
const publicPass = (r: Pass) =>
  rounded({
    ...small(r),
    target: r.target,
    floor: r.floor,
    weights: r.weights,
    metrics: r.metrics,
    priorities: priorities(r),
    sections: r.sections.map((t) => ({ id: t.id, ...small(t) })),
  });
function audioRef(p: Plan) {
  insist(p.referencePath && p.referenceDigest, "A remake needs the original recording.");
  return { referencePath: p.referencePath, referenceDigest: p.referenceDigest, alignmentMs: p.alignmentMs };
}
function notesSummary(a: Args) {
  return fields(a, "summary tracks weakSpans unmappedCandidates scope");
}
function nextStep(r: Pass, decision: string, stop?: string) {
  if (stop === "target") return "保留最佳版本。按交付范围核验最终并轨、工程和实听凭据。";
  if (stop) return "停止新增轮次，复核最佳版本并交代尚存差异。未达标时以 handoff=true 交接。";
  if (decision === "revert") return "先恢复最佳候选或从最佳版继续修改，核对退步区间与相邻段落。";
  if (r.gaps) return "优先补足独立参考与实听证据。参考范围变化时重新建立基准。";
  return "按 priorities 定位乐句，自主选择修改，局部复验后用同一参考重新评估各段。";
}

export class TranscriptionLoop {
  private offered?: { choiceId: string; scope: Scope };
  private state?: State;
  private readonly h: Hearing;
  private readonly now: () => Session;
  constructor(h: Hearing, now: () => Session) {
    this.h = h;
    this.now = now;
  }
  offer(scope: Scope): Outcome {
    const choiceId = token("choice");
    this.offered = { choiceId, scope };
    return {
      status: "observed",
      choiceId,
      scope,
      choiceRequired: true,
      started: false,
      question: iterationQuestion,
      options: [
        { iterationMode: "standard", label: "普通模式" },
        { iterationMode: "iterative", label: "自主迭代模式" },
      ],
      next: "Ask in chat before starting. Only submit the user's choice on progress.begin. No default enrollment.",
    };
  }
  beforeBegin(a: Args, job?: string) {
    const scope = scopeOf(a.goal);
    if (job && this.state?.job === job) {
      if (
        a.iterationMode !== undefined ||
        a.choiceId !== undefined ||
        (a.goal !== undefined && scope !== this.state.scope)
      )
        return problem(
          "iteration_bound",
          "Keep this task's original scope and choice when attaching its project.",
        );
      return;
    }
    if (
      scope &&
      (!a.iterationMode ||
        !this.offered ||
        this.offered.scope !== scope ||
        a.choiceId !== this.offered.choiceId)
    )
      return {
        ...this.offer(scope),
        status: "refused",
        code: "iteration_choice_required",
        message: iterationQuestion,
      };
  }
  start(a: Args, job?: string) {
    if (!job || this.state?.job === job) return;
    this.reset();
    const scope = scopeOf(a.goal);
    if (scope && a.iterationMode)
      this.state = {
        job,
        scope,
        mode: a.iterationMode as State["mode"],
        round: 1,
        checks: 0,
        stale: 0,
        started: Date.now(),
        active: newRound(),
        tickets: new Map(),
        history: [],
        spots: new Map(),
      };
  }
  reset() {
    this.state?.best?.midi?.fill(0);
    this.state = undefined;
    this.offered = undefined;
  }
  status() {
    const s = this.state;
    return s && s.job === this.now().job ? rounded(summary(s)) : undefined;
  }
  private check(s: State, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const session = this.now();
    insist(
      this.state === s && s.job === session.job && !session.paused,
      "Use the same active, unpaused transcription task.",
    );
  }
  async finish(a: Args, cert?: Args, signal?: AbortSignal): Promise<Outcome | undefined> {
    const s = this.state;
    if (!s || s.mode !== "iterative" || a.handoff === true) return;
    try {
      this.check(s, signal);
      const { best, plan } = s;
      insist(
        plan && best?.report.metTarget && s.stop === "target",
        "The fidelity goal is not verified. Continue or finish with handoff=true without a delivery milestone.",
      );
      await verifyFiles(plan, signal);
      const { candidate } = await bind(
        plan,
        this.now(),
        best.candidate.kind === "midi"
          ? { midiPath: best.candidate.path }
          : { division: cert?.division ?? best.candidate.division },
        s.scope === "remake",
        signal,
      );
      insist(sameVersion(best.candidate, candidate), "The selected version has changed. Verify it again.");
      if (s.scope === "remake") {
        insist(
          cert?.source &&
            (await realpath(String(cert.source))) === plan.source &&
            cert.project === candidate.project,
          "Certify this same saved performance and its fresh full mix.",
        );
        const now = this.h.proof(cert.receipt, cert.project);
        const ctx = now.context as Args;
        insist(
          JSON.stringify([now.pid, now.outputDevice, ctx.routeInstance ?? now.audioProcess]) ===
            best.candidate.route && ctx.diskSHA256 === candidate.core,
          "Use the original Logic instance and output route.",
        );
        const coverage = list(cert.sections);
        insist(
          coverage.length > 0 &&
            plan.sections[0].fromTick === 0 &&
            plan.sections.at(-1)!.toTick >= Number(coverage.at(-1)!.toTick),
          "Verify fidelity for the entire delivery timeline.",
        );
        if (plan.requireBounce) {
          insist(
            s.delivery?.key === candidate.key &&
              typeof s.delivery.path === "string" &&
              (await audioHash(s.delivery.path, signal)) === s.delivery.candidateDigest,
            "Verify the finished bounce with transcription.delivery before full delivery, or hand off partial work.",
          );
        }
      }
      this.check(s, signal);
    } catch (e) {
      return problem("fidelity_review", String(e));
    }
  }
  private select(p: Plan, id: unknown) {
    const r = p.sections.find((x) => x.id === id);
    insist(r, "Use an exact planned section id.");
    return r;
  }
  private async measure(s: State, p: Plan, a: Args, signal?: AbortSignal): Promise<Outcome> {
    const spot = a.action === "spot",
      remake = s.scope === "remake";
    const parts = !a.section && !remake && !spot ? p.sections : [this.select(p, a.section)];
    if (spot && a.candidatePath !== undefined) insist(remake, "Offline audio spot checks apply to remakes.");
    if (!spot) {
      if (remake)
        insist(
          a.includeAudio === true,
          "Use includeAudio=true for a matched listening pair or spot for diagnostics.",
        );
      for (const part of parts) {
        const prior = s.active.cells.get(part.id);
        if (!prior) continue;
        const ticket = [...s.tickets.values()].find((q) => q.section === part.id);
        insist(
          remake && !prior.listening && ticket && Date.now() >= ticket.until,
          "Each section can be counted once. Inspect detail or discard a stale round.",
        );
      }
    }
    if (!remake)
      insist(
        !a.receipt &&
          !a.includeAudio &&
          !a.allowFile &&
          a.listenAt === undefined &&
          a.offset === undefined &&
          a.seconds === undefined &&
          a.candidateStart === undefined,
        "Sheet music uses event evidence with fromTick and toTick.",
      );
    if (remake)
      insist(
        a.fromTick === undefined && a.toTick === undefined && !a.midiPath,
        "Use offset and seconds for sound checks.",
      );
    await verifyFiles(p, signal);
    const session = this.now();
    const binding =
      spot && a.candidatePath !== undefined
        ? undefined
        : await bind(
            p,
            session,
            { ...a, division: a.division ?? s.active.candidate?.division ?? s.last?.candidate.division },
            remake,
            signal,
          );
    const current = binding?.candidate;
    const cells: Cell[] = [];
    let audio: AudioResult | undefined;
    for (const t of parts) {
      this.check(s, signal);
      const start = Number(a.fromTick ?? t.fromTick),
        end = Number(a.toTick ?? t.toTick);
      insist(
        t.fromTick <= start && start < end && end <= t.toTick,
        "Use a window inside the selected section.",
      );
      const result =
        remake && spot
          ? ({ metrics: {}, issues: [] } as Args)
          : await transcriptionNotes(
              { ...p.notes, midiPath: a.midiPath, fromTick: start, toTick: end },
              binding?.m,
              signal,
            );
      const events = result.summary as Args | undefined;
      if (p.referenceMidiDigest && events)
        insist(events.referenceDigest === p.referenceMidiDigest, "Reference MIDI changed.");
      if (current?.kind === "midi")
        insist(events?.candidateDigest === current.key, "Candidate MIDI changed during measurement.");
      if (remake) {
        const live =
          current && binding?.m && current.project
            ? {
                m: binding.m,
                project: current.project,
                pid: current.pid,
                path: current.path,
                core: current.core,
                payload: current.key,
              }
            : undefined;
        audio = await comparePassage(a, t, audioRef(p), this.h, live, signal);
        if (current) current.route = audio.route;
      }
      const issues = [...list(result.issues), ...list(audio?.result.issues)];
      // In a complete score, a confirmed wrong event must not disappear in
      // a large average. An inferred remake part can use softer criteria.
      if (p.strictNotes && events?.completeReference) {
        for (const issue of issues)
          if (["pitch", "voices"].includes(String(issue.dimension)))
            issue.severity = Math.max(70, Number(issue.severity));
        if (
          (Number(events.missing) > 0 || Number(events.extra) > 0) &&
          !issues.some((i) => i.dimension === "pitch")
        )
          issues.push({ dimension: "pitch", code: "reference_event_difference", severity: 70 });
      }
      const metrics = { ...(result.metrics as Args), ...(audio?.result.metrics as Args) };
      const proof = {
        origin: audio?.origin ?? (current?.kind === "master" ? "saved_project_events" : "midi_file"),
        audioDigest: audio?.candidateHash,
        referenceStart: audio?.start,
        comparisonDigest: events?.comparisonDigest,
      };
      cells.push({
        id: t.id,
        weight: t.weight,
        metrics,
        issues,
        proof,
        notes: events ? notesSummary(result) : undefined,
      });
    }
    this.check(s, signal);
    const row = cells[0];
    const partial = fidelityScore({ ...options(s, p), sections: cells });
    const extra = audio
      ? { ...fields(audio.result, "measurements alignment unavailable timeline"), ...blind(audio) }
      : {};
    if (spot) {
      const keys = Object.keys(row.metrics).sort();
      const focus = keys.length
        ? fidelityScore({
            ...options(s, p),
            profile: "focus",
            weights: Object.fromEntries(keys.map((k) => [k, partial.weights[k]])),
            sections: cells,
          })
        : undefined;
      const key = sha(
        stable([
          row.id,
          a.tier,
          a.offset,
          a.seconds,
          a.fromTick,
          a.toTick,
          a.candidateStart,
          row.proof.origin,
          current?.route,
          audio?.solo,
          keys,
        ]),
      );
      let delta: number | undefined;
      if (focus?.score !== undefined && focus.eligible) {
        const before = s.spots.get(key);
        if (before) delta = focus.score - before.score;
        if (s.spots.size >= 128) s.spots.delete(s.spots.keys().next().value!);
        s.spots.set(key, { score: focus.score, checks: s.checks + 1 });
      }
      s.checks++;
      return {
        status: "observed",
        ...extra,
        tier: a.tier,
        diagnosticOnly: true,
        countsTowardDelivery: false,
        delta,
        section: row,
        focus: focus ? publicPass(focus) : undefined,
        candidateClip: audio?.preview?.candidate,
        checks: s.checks,
        stopReason: limits(s),
      };
    }
    insist(current, "Candidate missing.");
    const earlier = s.best ?? s.last;
    if (earlier && remake)
      insist(
        earlier.candidate.pid === current.pid && earlier.candidate.route === current.route,
        "The host or output route changed across rounds. Restore the route or start a new baseline.",
      );
    if (s.active.candidate)
      insist(
        sameRound(s.active.candidate, current),
        "Candidate, project or route changed. Discard the unfinished round and remeasure.",
      );
    const ticket = audio?.preview ? token("ab") : undefined;
    if (ticket && audio?.preview) {
      for (const old of s.tickets.values()) if (old.section === row.id) s.tickets.delete(old.id);
      s.tickets.set(ticket, {
        id: ticket,
        section: row.id,
        candidate: audio.preview.candidate,
        start: audio.preview.listenAt,
        seconds: audio.preview.seconds,
        round: s.round,
        until: Date.now() + 300000,
      });
    }
    s.active.candidate = current;
    for (const item of cells) s.active.cells.set(item.id, item);
    s.checks++;
    return {
      status: "verified",
      ...extra,
      ticket,
      round: s.round,
      candidate: current.key,
      measured: cells.map((r) => r.id),
      section: cells.length === 1 ? row : undefined,
      objective: publicPass(partial),
      provisional: true,
      checks: s.checks,
      next: ticket
        ? "Listen to A and B. Return a time-specific review before revealing the order."
        : remake
          ? "A listening review needs includeAudio=true. Use a new paired preview."
          : "Continue with remaining sections or decide.",
    };
  }

  private review(s: State, a: Args): Outcome {
    const ticket = s.tickets.get(String(a.ticket));
    insist(
      ticket && ticket.round === s.round && ticket.until > Date.now(),
      "Request a fresh matched pair for this exact round and section.",
    );
    const row = s.active.cells.get(ticket.section);
    insist(row && !row.listening, "Review each measured section once.");
    const observations = list(a.observations);
    for (const cue of observations)
      insist(
        Number(cue.at) < ticket.seconds && String(cue.comment).trim(),
        "Use a timestamp in the returned listening window and a concrete observation.",
      );
    row.metrics.listening = {
      score: a.rating,
      confidence: a.confidence,
      details: { listener: a.listener, source: "declared", listenAt: ticket.start, seconds: ticket.seconds },
    };
    row.listening = { listener: a.listener, candidate: ticket.candidate, observations, listenAt: ticket.start };
    for (const cue of observations)
      if (Number(cue.severity) > 0)
        row.issues.push({
          dimension: cue.dimension ?? "listening",
          at: ticket.start + Number(cue.at),
          severity: cue.severity,
          code: "listening_difference",
          comment: cue.comment,
        });
    s.tickets.delete(ticket.id);
    return {
      status: "verified",
      section: row.id,
      listener: a.listener,
      order: { candidate: ticket.candidate, reference: ticket.candidate === "A" ? "B" : "A" },
      recorded: true,
      listenerVerified: false,
      next: s.active.cells.size === s.plan!.sections.length ? "decide" : "measure",
    };
  }
  private async decide(s: State, p: Plan, a: Args, signal?: AbortSignal): Promise<Outcome> {
    const r = s.active,
      previous = s.best;
    insist(r.candidate && r.cells.size === p.sections.length, "Complete the planned sections before deciding.");
    const c = r.candidate;
    const report = fidelityScore({ ...options(s, p), sections: p.sections.map((t) => r.cells.get(t.id)) });
    const d = iterationDecision({
      current: report,
      best: previous?.report ?? (report.partial ? s.last?.report : undefined),
      round: s.round,
      stale: s.stale,
      maxRounds: p.maxRounds,
      patience: p.patience,
      minGain: p.minGain,
    });
    await verifyFiles(p, signal);
    const { candidate } = await bind(
      p,
      this.now(),
      { ...a, division: a.division ?? c.division, midiPath: c.kind === "midi" ? c.path : undefined },
      s.scope === "remake",
      signal,
    );
    insist(
      sameVersion(c, candidate) && candidate.project === c.project,
      "The measured candidate changed. Discard the stale round and retest.",
    );
    this.check(s, signal);
    const entry: Entry = {
      report,
      round: s.round,
      candidate: { ...c, digest: candidate.digest },
      at: Date.now(),
      cells: [...r.cells.values()],
    };
    if (d.decision === "keep") {
      if (c.kind === "midi") {
        const bytes = await readLocal(c.path, [".midi", ".mid"], 16 << 20, signal);
        insist(sha(bytes) === c.key, "Read back the exact MIDI candidate.");
        entry.midi = bytes;
      } else {
        const saved = await pinBest(c.path, candidate.digest, signal);
        insist(saved.core === c.core, "Check the saved best version.");
        entry.recovery = saved.id;
      }
      previous?.midi?.fill(0);
      s.best = entry;
    }
    s.stale = d.stale;
    s.last = entry;
    s.delivery = undefined;
    s.stop = d.stopReason ?? limits(s);
    const next = nextStep(report, d.decision, s.stop);
    const item = rounded({
      round: s.round,
      candidate: c.key,
      when: new Date(entry.at).toISOString(),
      ...small(report),
      ...d,
      stop: !!s.stop,
      stopReason: s.stop,
      dimensions: Object.fromEntries(Object.entries(report.metrics).map(([k, v]) => [k, v.score])),
      priorities: priorities(report).slice(0, 3),
    });
    s.history.push(item);
    if (!s.stop) s.round++;
    s.active = newRound();
    s.tickets.clear();
    return {
      status: "verified",
      ...item,
      best: rounded(compactEntry(s.best) ?? null),
      report: publicPass(report),
      next,
      nextRound: s.stop ? undefined : s.round,
      restoreSuggested: d.decision === "revert" ? s.best?.recovery : undefined,
      restored: false,
      technicalCertificationSeparate: true,
      deliveryRequired: p.requireBounce,
    };
  }
  async call(a: Args, signal?: AbortSignal): Promise<Outcome> {
    const op = String(a.action);
    try {
      if (op === "route") return verificationRoute(String(a.change));
      const session = this.now(),
        s = this.state;
      if (op === "offer") {
        insist(!session.job, "Complete the existing task before a new choice.");
        return this.offer(a.scope as Scope);
      }
      if (op === "status")
        return { status: "observed", active: !!s && session.job === s.job, ...this.status() };
      insist(
        s && session.job === s.job && s.mode === "iterative",
        "Only a user-selected iterative transcription or remake can use this action.",
      );
      if (op === "history")
        return {
          status: "observed",
          total: s.history.length,
          rounds: s.history.slice(Number(a.offset ?? 0), Number(a.offset ?? 0) + Number(a.limit ?? 12)),
          best: rounded(compactEntry(s.best) ?? null),
        };
      if (op === "detail") {
        const saved = [s.last, s.best].find((r) => r && r.round === a.round);
        const row =
          saved?.cells.find((t) => t.id === a.section) ??
          (!a.round || a.round === s.round ? s.active.cells.get(String(a.section)) : undefined);
        insist(row, "Choose a measured section in the current, latest or best round.");
        return { status: "observed", section: row };
      }
      if (op === "stop") {
        s.stop ??= "user_stop";
        s.tickets.clear();
        return {
          status: "verified",
          ...summary(s),
          next: "Keep the best version. Use handoff=true if incomplete.",
        };
      }
      this.check(s, signal);
      if (op === "plan") {
        insist(!s.plan && !s.stop, "The reference and budget are fixed for this task.");
        const plan = await makePlan(structuredClone(a), s.scope, signal);
        this.check(s, signal);
        s.plan = plan;
        return {
          status: "verified",
          ...summary(s),
          target: plan.target,
          floor: plan.floor,
          comparisonId: sha(stable(plan)),
          requireBounce: plan.requireBounce,
          strictNotes: plan.strictNotes,
          sections: plan.sections.length,
          referenceNotes: plan.notes.referenceMidi
            ? "midi"
            : plan.notes.anchors
              ? "independent_anchors"
              : "unverified",
          next: "Start with a difficult representative phrase. Use spot for diagnosis or measure each section in this round.",
        };
      }
      const p = s.plan;
      insist(p, "First plan the fixed comparison and its budget.");
      if (op === "export") {
        const dir = await folderPath(a.directory);
        const data = {
          format: "logic-pilot-fidelity/1",
          summary: summary(s),
          history: s.history,
          best: s.best ? { report: publicPass(s.best.report), evidence: s.best.cells } : undefined,
          latest:
            s.last && s.last !== s.best
              ? { report: publicPass(s.last.report), evidence: s.last.cells }
              : undefined,
          references: {
            audio: p.referenceDigest,
            midi: p.referenceMidiDigest,
            notes: p.anchorsDigest ?? (p.notes.anchors ? sha(stable(p.notes.anchors)) : undefined),
          },
          sections: p.sections,
          delivery: s.delivery ? fields(s.delivery, "bounceId candidateDigest checks fileVerified") : undefined,
          technicalCertificationSeparate: true,
        };
        const body = JSON.stringify(data, null, 2);
        insist(Buffer.byteLength(body) <= 32 * 1024 ** 2, "Use detail to inspect this large report.");
        this.check(s, signal);
        await makeDir(dir);
        const midi = s.best?.midi ? join(dir, "Best.mid") : undefined;
        if (midi) await saveNew(midi, s.best!.midi!);
        const path = join(dir, "Fidelity.json");
        const digest = await saveNew(path, body);
        return { status: "verified", path, digest, midi, reportOnly: true };
      }
      if (op === "delivery") {
        const b = s.best;
        insist(
          s.scope === "remake" &&
            s.stop === "target" &&
            b &&
            b.report.metTarget &&
            a.project === session.project,
          "Use the accepted, saved remake before checking its final bounce.",
        );
        const { candidate } = await bind(
          p,
          session,
          { ...a, division: a.division ?? b.candidate.division },
          true,
          signal,
        );
        insist(
          sameVersion(b.candidate, candidate) && a.expectedDigest === candidate.digest,
          "Refresh the exact version before checking the bounce.",
        );
        const out = await verifyDelivery(
          { ...audioRef(p), bounceId: a.bounceId, sections: p.sections, afterMs: b.at },
          signal,
        );
        if (out.status === "verified") {
          const after = await bind(
            p,
            this.now(),
            { ...a, division: a.division ?? b.candidate.division },
            true,
            signal,
          );
          this.check(s, signal);
          insist(sameVersion(candidate, after.candidate), "Master changed during file verification.");
          s.delivery = { ...out, key: candidate.key };
        }
        return out;
      }
      insist(!s.stop, "The loop is stopped. Use status, detail, history or export.");
      if (a.round !== undefined) insist(s.round === a.round, "Refresh the round identifier.");
      if (op === "discard") {
        s.active = newRound();
        s.tickets.clear();
        return { status: "verified", ...summary(s), changedProject: false };
      }
      if (op === "review") return this.review(s, a);
      if (op === "decide") return await this.decide(s, p, a, signal);
      insist(!limits(s), "Iteration budget reached. Decide a completed round or stop and hand off.");
      return await this.measure(s, p, a, signal);
    } catch (e) {
      return problem("transcription_check", String(e).slice(0, 480));
    }
  }
}
