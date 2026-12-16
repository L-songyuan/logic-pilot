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
  workspace: "工程同步",
  template: "工程模板",
  production: "制作与交付",
  score: "原生工程",
  dictionary: "参数字典",
  patch: "音色副本",
  rack: "乐器音色",
  match: "音色匹配",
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
  notes: "MIDI 音符",
  audio: "音频分析",
  sample: "插件输出",
  hear: "工程实听",
  ear: "听辨校验",
  listen: "音频对比",
  mix: "分轨混音",
  reference: "参考分析",
};
const ops: Record<string, string> = {
  catalog: "读取命令目录",
  learn: "发送学习信号",
  attest: "确认绑定",
  check: "检查状态",
  history: "历史记录",
  create: "创建",
  status: "读取状态",
  update: "更新进度",
  blueprint: "配置建议",
  capture: "采集",
  suggest: "建议关联",
  previewLinks: "核对关联",
  relink: "重新关联",
  previewInstance: "预检副本",
  instantiate: "创建副本",
  trimStart: "裁剪左边界",
  trimEnd: "裁剪右边界",
  moveToBar: "移动到小节",
  moveToPlayhead: "移到播放头",
  duplicateTrack: "复制轨道设置",
  duplicateContents: "复制轨道和片段",
  duplicate: "重复片段",
  split: "拆分",
  newInstrument: "新建乐器轨",
  newAudio: "新建音频轨",
  nameFromTrack: "按轨道命名",
  captureMIDI: "闪回采集",
  nextMarker: "下一个标记",
  previousMarker: "上一个标记",
  createMarker: "创建标记",
  read: "读取",
  arm: "录音准备",
  monitor: "输入监听",
  freeze: "冻结",
  protect: "保护",
  power: "电源",
  preview: "预检",
  stage: "整理分轨",
  previewSync: "核对音符差异",
  applySync: "同步音高与力度",
  commit: "生成新版本",
  inspect: "检查",
  verify: "核对",
  accept: "接纳当前状态",
  restore: "恢复",
  attach: "恢复进度",
  previewRestore: "核对恢复范围",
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
  if (op === "hear" && !["audition", "auditionSet"].includes(action)) return false;
  if (op === "notes" && (action === "applySync" || action === "applyPatch")) return true;
  if (op === "workspace") return action === "apply" || action === "restore";
  if (op === "sync") return action === "import";
  if (
    op === "production" ||
    op === "dictionary" ||
    op === "score" ||
    op === "arrange" ||
    op === "sample" ||
    op === "template"
  )
    return false;
  if (
    [
      "vital",
      "match",
      "patch",
      "midi",
      "audio",
      "notes",
      "library",
      "package",
      "find",
      "listen",
      "ear",
      "reference",
      "mix",
    ].includes(op)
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
  private request?: { sequence: number; command: string };
  private details: Args = {};
  private editorRequest(r: Outcome) {
    const commands = ["", "pause", "continue", "takeover", "compare", "restore"];
    const command = commands[Number(r.requestCommand)],
      sequence = Number(r.requestSequence);
    if (
      !command ||
      !Number.isSafeInteger(sequence) ||
      r.requestJob !== this.id ||
      sequence <= (this.request?.sequence ?? 0)
    )
      return;
    this.request = { command, sequence };
    this.paused = "editor_" + command;
  }
  private describe(a: Args) {
    for (const field of ["trackStatus", "listeningNote", "versionLabel"])
      if (a[field] !== undefined) this.details[field] = a[field];
  }
  private async pollEditor() {
    const b = this.bridge;
    if (!b || !this.displayResult?.requestsUI) return;
    const r = await this.read("au", { action: "read", instance: b.instance });
    if (
      r.status !== "observed" ||
      r.instance !== b.instance ||
      (r.parameters as Args)?.tag !== b.expectedTag ||
      r.requestJob !== this.id
    ) {
      this.paused = "editor_disconnected";
      return;
    }
    this.editorRequest(r);
  }
  private readonly read: Reader;
  constructor(read: Reader = native) {
    this.read = read;
  }
  private async probe() {
    const s = await this.read("snapshot", { project: this.project, regions: true, mixer: false, limit: 512 });
    return stamp(s, this.project);
  }
  private packet() {
    return {
      id: this.id,
      ...this.details,
      editorRequest: this.request,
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
  // Only internal, verified workspace records can restore history. Never
  // accept progress status tags from a public tool argument.
  restoreActivity(rows: Log[]) {
    if (!this.id || this.finished || this.bridge) return;
    this.activity = rows.slice(-10).map((r) => ({ at: r.at, action: r.action, result: r.result }));
  }
  private async notify(release = false) {
    this.lastTime = timestamp();
    const packet = this.packet();
    if (this.panel?.stdin?.writable) this.panel.stdin.write(JSON.stringify(packet) + "\n");
    if (this.bridge) {
      const { project, recent, ...info } = packet;
      // Keep the panel within the AU protocol's fixed base64 frame.
      const view: Args = info;
      if (Array.isArray(view.trackStatus)) {
        let list = view.trackStatus.slice();
        while (list.length && Buffer.byteLength(JSON.stringify({ ...view, trackStatus: list })) > 4050)
          list.pop();
        view.trackStatus = list;
        view.moreTracks =
          view.trackStatus instanceof Array ? (this.details.trackStatus as Args[]).length - list.length : 0;
      }
      const wasBound = this.displayResult?.status === "verified";
      const receipt = await this.read("progress", {
        action: "update",
        ...this.bridge,
        display: {
          ...info,
          finished: release || packet.finished,
          recent: recent.slice(-4).map((t) => ({
            ...t,
            action: Array.from(t.action.replace(/[\x00-\x1f]/g, " "))
              .slice(0, 68)
              .join(""),
          })),
        },
      });
      this.displayResult = receipt;
      if (!release && !packet.finished) {
        if (receipt.status === "verified") this.editorRequest(receipt);
        else if (wasBound) this.paused = "editor_disconnected";
      }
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
        this.editorRequest(observed);
        result.paused = this.paused;
        result.editorRequest = this.request;
        const delivered = this.displayResult?.revision;
        const sameTarget =
          (observed.parameters as Args | undefined)?.tag === binding.expectedTag &&
          observed.instance === binding.instance;
        result.editor = {
          available: observed.status === "observed" && observed.progressUI === true,
          sameTarget,
          activityUI: observed.activityUI === true,
          requestsUI: observed.requestsUI === true,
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
      this.request = undefined;
      this.details = {};
      this.describe(a);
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
      await this.pollEditor();
      const current = this.project ? await this.probe() : undefined;
      const changed = current?.hash !== this.baseline?.hash;
      const key =
        "review_" +
        sha(
          stable([this.id, current?.hash, this.baseline?.hash, this.paused, this.request, this.lastTime]),
        ).slice(0, 24);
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
      this.request = undefined;
      this.displayResult = undefined;
      this.bridge = { instance: a.instance, expectedTag: a.expectedTag };
      await this.notify();
      if ((this.displayResult as Outcome | undefined)?.status !== "verified")
        return this.displayResult ?? problem("display_missing", "No response.");
      return { ...this.status(), status: "verified" };
    } else if (action === "unbind") {
      await this.notify(true);
      return { ...this.status(), status: this.displayResult?.status ?? "verified" };
    } else if (action === "update") {
      if (a.done !== undefined && (Number(a.done) < this.done || Number(a.done) > this.total))
        return problem("progress_range", "Milestones must move forward, within the total.");
      if (a.done !== undefined && Number(a.done) > this.done && !a.restoring) {
        this.activity.push({
          at: timestamp(),
          action: String(a.done) + "/" + this.total + " · " + String(a.note || "更新进度"),
          result: "milestone",
        });
        this.activity = this.activity.slice(-10);
      }
      this.describe(a);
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
    const stateful =
      isLive ||
      (["score", "template", "production", "mix", "sync", "arrange"].includes(op) && !safe("logic_" + op, a));
    if (stateful) {
      await this.pollEditor();
      if (this.paused && this.request) {
        await this.notify();
        return problem("job_paused", "Review the editor request before continuing.", { request: this.request });
      }
    }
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
    const detail = op === "edit" && typeof a.operation === "string" ? ops[a.operation] : undefined;
    const title =
      labels[op] + (action === "call" ? "" : " · " + (ops[action] ?? "处理")) + (detail ? " · " + detail : "");
    this.running = title;
    this.runningSince = timestamp();
    await this.notify();
    let outcome: Outcome = { status: "uncertain" };
    try {
      if (stateful && this.paused)
        return problem("job_paused", "The editor or job requested a pause.", { request: this.request });
      outcome = await execute(isLive);
      if (op === "score" && outcome.status === "verified")
        this.evidence = action === "verify" ? "visible" : "package";
      if (op === "hear" && outcome.sourceVerified === true) {
        this.evidence = "captured";
        if (outcome.reviewRequired === true) this.paused = "audition_review";
      }
      if (op === "workspace" && isLive && outcome.status === "verified" && Number(outcome.steps) > 0)
        this.evidence = "visible";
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
      const suffix =
        op === "workspace" && typeof outcome.steps === "number" ? " · " + outcome.steps + " 项" : "";
      this.activity.push({ at: timestamp(), action: title + suffix, result: outcome.status });
      this.activity = this.activity.slice(-10);
      this.running = "";
      this.runningSince = "";
      await this.notify();
    }
  }
}
