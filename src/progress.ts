import { native, problem, type Outcome } from "./bridge.ts";
import { safe, type Args } from "./catalog.ts";
import { sha, stable } from "./local.ts";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
type Reader = typeof native;
type Stamp = {
  hash: string;
  active: boolean;
  ready: boolean;
  reason?: string;
  tracks: number;
  regions: number;
  edited: boolean;
};
type Log = { at: string; action: string; result: string };
const labels: Record<string, string> = {
  edit: "工程编辑",
  mapping: "控制器映射",
  synth: "合成器",
  curve: "节拍自动化",
  automation: "核对自动化",
  vital: "Vital 音色设计",
  sync: "时间线同步",
  arrange: "编排与自动化",
  tracks: "轨道",
  regions: "片段",
  batch: "批量混音",
  project: "工程",
  transport: "走带",
  plugins: "插件",
  mixer: "混音器",
  events: "音符",
  midi: "MIDI 文件",
  live_midi: "实时 MIDI",
  history: "编辑历史",
  au: "音频效果器",
  midi_fx: "MIDI 效果器",
  surface: "控制台",
  bounce: "并轨",
  transfer: "导入导出",
  notes: "音符重建",
  audio: "音频分析",
  sample: "插件输出",
  listen: "音频对比",
  mix: "分轨混音",
  reference: "参考分析",
};
const ops: Record<string, string> = {
  preview: "预检",
  stage: "整理分轨",
  commit: "生成新版本",
  inspect: "检查",
  verify: "核对",
  import: "导入",
  render: "渲染",
  refine: "优化",
  export: "导出",
  apply: "写入",
  save: "保存",
  set: "调整",
  undo: "撤销",
  redo: "重做",
  sample: "试听取样",
  blind: "盲听",
  reveal: "核对版本",
  compose: "生成",
  transform: "变换",
  checkpoint: "备份",
  compare: "对照",
  volume: "音量",
  pan: "声像",
  analyze: "分析",
  snapshot: "快照",
  parameters: "读取参数",
  presets: "检索预设",
  list: "读取",
  mute: "静音",
  solo: "独奏",
  select: "选择",
  move: "移动",
  tempo: "速度",
  seek: "定位",
};
const timestamp = () => new Date().toISOString();
export function stamp(s: Outcome, project: string): Stamp {
  const rows = s.tracks as Args[] | undefined,
    regions = s.regions as Args[] | undefined,
    t = s.transport as Args | undefined;
  const edited = !!(s.windows as Args[] | undefined)?.find((w) => w.window === s.arrangeWindow)?.edited;
  const reason =
    s.status !== "observed" || s.project !== project || s.blockingWindow
      ? "project_unavailable"
      : !Array.isArray(rows) ||
          !Array.isArray(regions) ||
          s.omittedTrackCount !== 0 ||
          s.omittedRegionCount !== 0
        ? "incomplete_snapshot"
        : t?.play !== false || t.record !== false
          ? "transport_busy"
          : s.active !== false
            ? "user_in_logic"
            : undefined;
  // Logic pulses the readout of other mute buttons during solo. The solo
  // state and every other field remain part of the collaboration check.
  const solo = rows?.some((t) => t.solo === true);
  const hash = sha(
    stable({
      project: s.project,
      rows: solo ? rows?.map((row) => (row.solo === true ? row : { ...row, mute: "masked" })) : rows,
      regions,
      edited,
      tempo: t?.tempo,
      meter: t?.meter,
      cycle: t?.cycle,
      position: t?.position,
      panels: t?.panels,
      window: s.frontWindow,
      focused: s.focus,
      selection: s.selectedRegions,
    }),
  );
  return {
    hash,
    active: s.active === true,
    ready: !reason,
    reason,
    tracks: rows?.length ?? 0,
    regions: regions?.length ?? 0,
    edited,
  };
}
export function liveCommand(op: string, action: string) {
  if ((op === "transport" && action === "stop") || (op === "live_midi" && action === "release")) return false;
  if (op === "sync") return action === "import";
  if (op === "arrange" || op === "sample") return false;
  if (
    ["vital", "midi", "audio", "notes", "library", "package", "find", "listen", "reference", "mix"].includes(op)
  )
    return false;
  if (op === "surface" && ["disconnect", "start"].includes(action)) return false;
  return !safe("logic_" + op, { action });
}
export class Progress {
  private id = "";
  private project = "";
  private title = "";
  private note = "";
  private total = 0;
  private done = 0;
  private paused = "";
  private running = "";
  private runningSince = "";
  private activity: Log[] = [];
  private baseline?: Stamp;
  private finished = false;
  private panel?: ReturnType<typeof spawn>;
  private bridge?: { instance: string; expectedTag: number };
  private displayResult?: Outcome;
  private lastTime = timestamp();
  private evidence = "pending";
  private readonly read: Reader;
  constructor(read: Reader = native) {
    this.read = read;
  }
  private async probe() {
    const s = await this.read("snapshot", { project: this.project, regions: true, mixer: false, limit: 100 });
    return stamp(s, this.project);
  }
  private packet() {
    return {
      id: this.id,
      project: this.project,
      title: this.title,
      note: this.note,
      total: this.total,
      done: this.done,
      mode: this.project ? "project" : "offline",
      paused: this.paused,
      running: this.running,
      runningSince: this.runningSince,
      updated: this.lastTime,
      evidence: this.evidence,
      recent: this.activity.slice(-10),
      finished: this.finished,
    };
  }
  private async notify(release = false) {
    this.lastTime = timestamp();
    const packet = this.packet();
    if (this.panel?.stdin?.writable) this.panel.stdin.write(JSON.stringify(packet) + "\n");
    if (this.bridge) {
      const { project, recent, ...info } = packet;
      const receipt = await this.read("progress", {
        action: "update",
        ...this.bridge,
        display: { ...info, finished: release || packet.finished },
      });
      this.displayResult = receipt;
      if (release || packet.finished || receipt.status !== "verified") this.bridge = undefined;
    }
  }
  private close() {
    const p = this.panel;
    this.panel = undefined;
    if (p?.stdin?.writable) p.stdin.end();
  }
  shutdown() {
    this.close();
    if (this.bridge) void this.notify(true).catch(() => {});
  }
  private async show() {
    if (this.panel) return;
    const cmd = fileURLToPath(new URL("../dist/logic-bridge", import.meta.url));
    const child = spawn(cmd, ["--progress-panel"], { stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.on("error", () => {});
    child.on("exit", () => {
      if (this.panel === child) this.panel = undefined;
    });
    await new Promise<void>((resolve, reject) => {
      const fail = () => {
        clearTimeout(timer);
        child.kill();
        reject(Error("The Logic-only panel was not ready."));
      };
      const timer = setTimeout(fail, 4500);
      child.once("error", fail);
      child.stdout.once("data", (buf) => {
        clearTimeout(timer);
        if (buf.toString().trim() === "ready") resolve();
        else fail();
      });
    });
    this.panel = child;
  }
  private status(): Outcome {
    return {
      status: "observed",
      attached: !!this.id && !this.finished,
      project: this.project || undefined,
      ...(this.id ? this.packet() : {}),
      panelRequested: !!this.panel,
      bridge: this.bridge,
      displayResult: this.displayResult,
      scope:
        "One MCP connection. Counts are declared milestones. Visibility and incomplete edits require a fresh Logic read. No raw screen, text of keys, or audio is monitored.",
    };
  }
  async control(a: Args): Promise<Outcome> {
    const action = String(a.action);
    if (action === "status") {
      const result = this.status(),
        binding = this.bridge;
      if (binding) {
        const observed = await this.read("au", { action: "read", instance: binding.instance });
        const delivered = this.displayResult?.revision;
        const sameTarget =
          (observed.parameters as Args | undefined)?.tag === binding.expectedTag &&
          observed.instance === binding.instance;
        result.editor = {
          available: observed.status === "observed" && observed.progressUI === true,
          sameTarget,
          received: observed.progressRevision,
          read: observed.editorReadRevision,
          upToDate:
            sameTarget &&
            typeof delivered === "number" &&
            delivered === observed.progressRevision &&
            delivered === observed.editorReadRevision,
          scope: "An editor read confirms receipt of a refresh, not screen visibility.",
        };
      }
      return result;
    }
    if (action === "begin") {
      if (this.id && !this.finished)
        return problem("job_active", "Finish the existing job before beginning another.");
      this.project = String(a.project ?? "");
      const probe = this.project ? await this.probe() : undefined;
      if (probe?.reason === "project_unavailable" || probe?.reason === "incomplete_snapshot") {
        this.project = "";
        return problem(
          "progress_target",
          "Use the exact current project with fully exposed tracks and lanes, or begin an offline job.",
        );
      }
      this.id = randomUUID();
      this.title = String(a.title).trim();
      this.note = String(a.note ?? "");
      this.total = Number(a.total);
      this.done = 0;
      this.finished = false;
      this.activity = [];
      this.displayResult = undefined;
      this.evidence = "pending";
      this.paused = probe?.reason ?? "";
      this.baseline = probe;
      await this.notify();
      return {
        ...this.status(),
        status: "verified",
        evidence: "Job attached to this connection. Showing the panel is a separate choice.",
      };
    }
    if (!this.id || this.finished)
      return problem("job_missing", "Begin a job on this persistent MCP connection.");
    if (action === "check" || action === "resume") {
      const current = this.project ? await this.probe() : undefined;
      const changed = current?.hash !== this.baseline?.hash;
      const key =
        "review_" +
        sha(stable([this.id, current?.hash, this.baseline?.hash, this.paused, this.lastTime])).slice(0, 24);
      if (action === "check") return { ...this.status(), review: key, changed, current, before: this.baseline };
      if (a.review !== key || !a.confirm || (current && !current.ready))
        return problem(
          "review_required",
          "Re-read progress check. Resume only after review with Logic inactive, transport stopped and an unchanged fingerprint.",
        );
      this.baseline = current;
      this.paused = "";
    } else if (action === "bind") {
      if (this.bridge) return problem("already_bound", "Unbind the previous Bridge first.");
      if (!a.confirm || typeof a.instance !== "string" || typeof a.expectedTag !== "number")
        return problem("display_identity", "Confirm the current Pilot Bridge ID and instance.");
      this.bridge = { instance: a.instance, expectedTag: a.expectedTag };
      await this.notify();
      if (this.displayResult?.status !== "verified")
        return this.displayResult ?? problem("display_missing", "No response.");
      return { ...this.status(), status: "verified" };
    } else if (action === "unbind") {
      await this.notify(true);
      return { ...this.status(), status: this.displayResult?.status ?? "verified" };
    } else if (action === "update") {
      if (a.done !== undefined && (Number(a.done) < this.done || Number(a.done) > this.total))
        return problem("progress_range", "Milestones must move forward, within the total.");
      if (a.done !== undefined) this.done = Number(a.done);
      if (a.note !== undefined) this.note = String(a.note);
    } else if (action === "pause") this.paused = "manual";
    else if (action === "show") {
      if (!a.confirm)
        return problem("confirmation_required", "Showing a Logic-only overlay requires confirmation.");
      try {
        await this.show();
      } catch (e) {
        return problem("panel_failed", String(e));
      }
    } else if (action === "hide") this.close();
    else if (action === "finish") {
      this.finished = true;
      this.note = String(a.note ?? this.note);
      this.close();
    } else return problem("progress_action", "Unknown job command.");
    await this.notify();
    return { ...this.status(), status: "verified" };
  }
  async around(op: string, a: Args, execute: (guard: boolean) => Promise<Outcome>): Promise<Outcome> {
    if (!this.id || this.finished) return execute(false);
    const action = String(a.action ?? "call"),
      isLive = liveCommand(op, action);
    if (
      op === "sample" &&
      action === "sample" &&
      (this.paused || (this.bridge && this.bridge.instance !== a.instance))
    )
      return problem("sample_job", "Check the paused job or the attached instance before sampling.");
    if (isLive) {
      if (!this.project)
        return problem(
          "offline_job",
          "Offline job. Finish and attach the intended Logic project before editing.",
        );
      if (a.project !== undefined && a.project !== this.project)
        return problem("wrong_job", "Another project is active in this job.");
      if (this.paused)
        return problem("job_paused", "Check and resume after reviewing the latest Logic state.", {
          reason: this.paused,
        });
      const state = await this.probe();
      if (!state.ready || state.hash !== this.baseline?.hash) {
        this.paused = state.reason ?? "user_edit";
        await this.notify();
        return problem(
          "job_paused",
          "No edit sent. Logic is in use, unavailable or changed since the last verified read.",
          { reason: this.paused },
        );
      }
    }
    if (!labels[op] || (op === "au" && ["read", "list"].includes(action))) return execute(isLive);
    const title = labels[op] + (action === "call" ? "" : " · " + (ops[action] ?? action));
    this.running = title;
    this.runningSince = timestamp();
    await this.notify();
    let outcome: Outcome = { status: "uncertain" };
    try {
      outcome = await execute(isLive);
      if (op === "arrange" && action === "commit" && outcome.status === "verified") this.evidence = "staged";
      if (op === "sync") {
        if (action === "stage" && outcome.status === "verified") this.evidence = "staged";
        if (action === "verify" || action === "import")
          this.evidence = outcome.matched === true ? "visible" : "pending";
      } else if (["midi", "vital", "mix"].includes(op) && outcome.status === "verified")
        this.evidence = "offline";
      if (isLive) {
        const next = await this.probe();
        if (outcome.status === "verified" && next.ready) this.baseline = next;
        else this.paused = next.reason ?? "readback_needed";
      }
      return outcome;
    } finally {
      if (isLive && outcome.status !== "verified" && !this.paused) this.paused = "readback_needed";
      this.activity.push({ at: timestamp(), action: title, result: outcome.status });
      this.activity = this.activity.slice(-10);
      this.running = "";
      this.runningSince = "";
      await this.notify();
    }
  }
}
