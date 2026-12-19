import { native, problem, type Outcome } from "./bridge.ts";
import { safe, type Args } from "./catalog.ts";
import { sha, stable } from "./local.ts";
import { randomUUID } from "node:crypto";
import { TaskWindow } from "./task-window.ts";
import {
  SavedTrackNames,
  activityTracks,
  trackLabel,
  isProject,
  logicDisplay,
  startsProduction,
  type Binding,
} from "./task-routing.ts";
type Reader = typeof native;
type Stamp = {
  hash: string;
  selection: string;
  inputBusy?: string;
  active: boolean;
  ready: boolean;
  reason?: string;
  tracks: number;
  regions: number;
  edited: boolean;
};
type Log = { at: string; action: string; result: string };
const labels: Record<string, string> = {
  master: "主工程",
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
  restorePreview: "核对恢复点",
  discard: "丢弃暂存",
  authorize: "确认授权",
  recover: "核对中断",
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
  seekTick: "按 Tick 定位",
  range: "调整循环范围",
  applySequence: "批量增删音符",
  previewSequence: "核对音符批次",
  previewPatch: "核对音符",
  applyPatch: "修改音符",
  bypass: "切换旁通",
  level: "调整发送",
  insert: "添加音符",
  delete: "删除",
  previewInsert: "核对插入位置",
  previewDelete: "核对删除目标",
  audition: "区间试听",
  auditionSet: "分轨试听",
  planSet: "核对试听范围",
  build: "生成工程版本",
  loadVersion: "载入版本",
  verifyVersion: "检查保存差异",
  audit: "交付核对",
  deliver: "交付",
  certify: "核验主工程",
  workflow: "制作路线",
  operations: "操作目录",
  powerOn: "开启",
  order: "调整顺序",
  rename: "重命名",
};
const timestamp = () => new Date().toISOString();
export function stamp(s: Outcome, project: string): Stamp {
  const rows = s.tracks as Args[] | undefined,
    regions = s.regions as Args[] | undefined,
    t = s.transport as Args | undefined;
  const arrange = (s.windows as Args[] | undefined)?.find((w) => w.window === s.arrangeWindow);
  const edited = !!arrange?.edited;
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
          : undefined;
  // Logic pulses the readout of other mute buttons during solo. The solo
  // state remains protected. A focus change or looking at a different
  // selection is not an edit. Selection-sensitive commands check it below.
  const solo = rows?.some((t) => t.solo === true);
  const selection = sha(
    stable([
      rows?.filter((t) => t.selected).map((t) => t.track),
      regions?.filter((r) => r.selected).map((r) => r.region),
      s.selectedRegions,
    ]),
  );
  const { panels, ...transport } = t ?? {};
  const hash = sha(
    stable({
      project: s.project,
      pid: s.pid,
      window: s.arrangeWindow,
      document: arrange?.document,
      rows: rows?.map(({ selected, ...row }) => (solo && row.solo !== true ? { ...row, mute: "masked" } : row)),
      regions: regions?.map(({ selected, ...row }) => row),
      edited,
      transport,
    }),
  );
  return {
    hash,
    selection,
    inputBusy: typeof s.inputBusy === "string" ? s.inputBusy : undefined,
    active: s.active === true,
    ready: !reason,
    reason,
    tracks: rows?.length ?? 0,
    regions: regions?.length ?? 0,
    edited,
  };
}
// A foreground user (or a linked channel) may have touched another fader
// during a verified operation. Never silently accept it as the next baseline.
function faderConflict(before: Outcome | undefined, after: Outcome | undefined, op: string, args: Args) {
  if (!before || !after || !Array.isArray(before.tracks) || !Array.isArray(after.tracks)) return false;
  const moves: Args[] =
    op === "tracks"
      ? [{ track: args.track, field: args.action, target: args.value }]
      : op === "batch" && Array.isArray(args.changes)
        ? args.changes
        : [];
  if (
    !moves.length ||
    !moves.every((m) => typeof m.track === "string" && ["pan", "volume"].includes(String(m.field)))
  )
    return false;
  const expected = new Map<string, Set<string>>();
  for (const move of moves) {
    const ref = String(move.track),
      volume = move.field === "volume";
    const targets = after.tracks.filter((t) => t.track === ref);
    if (targets.length !== 1) return true;
    const value = targets[0][volume ? "volumeDb" : "pan"];
    if (
      typeof move.target === "number" &&
      (typeof value !== "number" || Math.abs(value - move.target) > (volume ? 0.051 : 0))
    )
      return true;
    const skip = expected.get(ref) ?? new Set<string>();
    for (const key of volume ? ["volume", "volumeDb"] : ["pan", "panDisplay"]) skip.add(key);
    expected.set(ref, skip);
  }
  const remainder = (rows: Args[]) => {
    const solo = rows.some((v) => v.solo);
    return stable(
      rows.map((t) => {
        const skip = expected.get(String(t.track));
        return Object.fromEntries(
          Object.entries(t).filter(
            ([key]) => key !== "selected" && !skip?.has(key) && !(key === "mute" && t.solo !== true && solo),
          ),
        );
      }),
    );
  };
  return remainder(before.tracks) !== remainder(after.tracks);
}
// Compare every protected field on the exact targets. A different
// channel's level may change while the operator monitors this task.
function independentUpdate(
  before: Outcome | undefined,
  after: Outcome | undefined,
  project: string,
  baseline: Stamp | undefined,
  op: string,
  a: Args,
) {
  if (
    !before ||
    !after ||
    !baseline ||
    stamp(before, project).hash !== baseline.hash ||
    !Array.isArray(before.tracks) ||
    !Array.isArray(after.tracks)
  )
    return false;
  const prior = before.tracks;
  const refs =
    op === "tracks" && ["pan", "volume"].includes(String(a.action))
      ? [a.track]
      : op === "batch" &&
          Array.isArray(a.changes) &&
          a.changes.every((v) => ["pan", "volume"].includes(v.field))
        ? a.changes.map((v) => v.track)
        : [];
  const prepare = op === "master" && a.action === "prepare";
  if (
    !prepare &&
    (!refs.length ||
      refs.some((id) => typeof id !== "string" || prior.filter((t) => t.track === id).length !== 1))
  )
    return false;
  let changed = false;
  const rows = after.tracks.map((t, i) => {
    const old = prior[i];
    if (!old || old.track !== t.track || refs.includes(t.track)) return t;
    const row = { ...t };
    for (const field of ["pan", "panDisplay", "volume", "volumeDb"]) {
      if (row[field] !== old[field]) changed = true;
      row[field] = old[field];
    }
    return row;
  });
  if (!changed && !prepare) return false;
  const windows = (after.windows as Args[]).map((w) =>
    w.window === after.arrangeWindow ? { ...w, edited: baseline.edited } : w,
  );
  return stamp({ ...after, windows, tracks: rows }, project).hash === baseline.hash;
}
export function liveCommand(op: string, action: string) {
  if (op === "master") return action === "apply" || action === "prepare";
  if (op === "project" && ["switchStatus", "authorizeSwitch", "revokeSwitch"].includes(action)) return false;
  if (
    (["surface", "transport"].includes(op) && action === "stop") ||
    (op === "live_midi" && action === "release")
  )
    return false;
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
  private bridge?: Binding;
  private snapshot?: Outcome;
  private automatic = false;
  private dismissed = false;
  private implicit = false;
  private operations = 0;
  private autoBinding?: string;
  private lastRequest = 0;
  private byTrack = new Map<string, string>();
  private trackNumbers = new Map<string, number>();
  private diskNames = new SavedTrackNames();
  private idle?: NodeJS.Timeout;
  private recentlyActive = new Set<string>();
  private unresolvedTracks: string[] = [];
  // A pending permission prompt can outlive the start of a write. The
  // engine rechecks this flag at the point of dispatch on its private pipe.
  onUserStop?: () => void;
  onPanelRequest?: () => void;
  get diagnosticScope() {
    return this.id && !this.finished ? { job: this.id, project: this.project, pause: this.paused } : {};
  }
  get attachedProject() {
    return this.id && !this.finished ? this.project : "";
  }
  get blockingWrites() {
    return !!this.paused && !this.finished;
  }
  private readonly window: Pick<TaskWindow, "open" | "update" | "close" | "status" | "active">;
  private onRequest = (id: string, command: number, sequence: number) => {
    if (this.finished || id !== this.id) return;
    const name = ["", "pause", "continue", "takeover", "compare", "restore"][command];
    if (!name) return;
    this.request = { command: name, sequence };
    this.reviewEpoch++;
    this.ownedPlayback = undefined;
    this.paused = "editor_" + name;
    if (name === "pause" || name === "takeover") this.onUserStop?.();
    this.onPanelRequest?.();
    this.window.update(this.packet());
  };
  private displayResult?: Outcome;
  private lastTime = timestamp();
  private reviewEpoch = 0;
  private reviewExpires = 0;
  private ownedPlayback?: string;
  private playbackKey(s: Outcome) {
    const rest = Object.fromEntries(
      Object.entries((s.transport ?? {}) as Args).filter(
        ([k]) => k !== "play" && k !== "position" && !k.startsWith("position."),
      ),
    );
    const current = stamp({ ...s, transport: rest }, this.project);
    return sha(stable([current.hash, current.selection]));
  }
  private evidence = "pending";
  private request?: { sequence: number; command: string };
  private details: Args = {};
  private editorRequest(r: Outcome) {
    const commands = ["", "pause", "continue", "takeover", "compare", "restore"];
    const command = commands[Number(r.requestCommand)],
      sequence = Number(r.requestSequence);
    if (!command || !Number.isSafeInteger(sequence) || r.requestJob !== this.id || sequence <= this.lastRequest)
      return;
    this.lastRequest = sequence;
    this.request = { command, sequence };
    this.reviewEpoch++;
    this.ownedPlayback = undefined;
    this.paused = "editor_" + command;
    if (command === "pause" || command === "takeover") this.onUserStop?.();
    this.onPanelRequest?.();
  }
  private describe(a: Args) {
    if (Array.isArray(a.trackStatus)) {
      if (!a.trackStatus.length) this.byTrack.clear();
      const visible = (this.snapshot?.tracks ?? []) as Args[];
      this.unresolvedTracks = [];
      const touched = new Set<string>();
      for (const row of a.trackStatus) {
        const matches = visible.filter((t) => t.name === row.name && (!row.track || t.track === row.track));
        if (matches.length > 1 || (row.track && matches.length !== 1)) {
          this.unresolvedTracks.push(String(row.name));
          continue;
        }
        const name = matches.length === 1 ? trackLabel(matches[0], visible) : String(row.name);
        touched.add(name);
        this.annotate([name], String(row.note));
      }
      this.recentlyActive = touched;
    }
    for (const field of ["listeningNote", "versionLabel"])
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
  constructor(
    read: Reader = native,
    windowFactory?: (
      request: (id: string, command: number, sequence: number) => void,
    ) => Pick<TaskWindow, "open" | "update" | "close" | "status" | "active">,
  ) {
    this.read = read;
    this.window = windowFactory ? windowFactory(this.onRequest) : new TaskWindow(this.onRequest);
  }
  private async probe() {
    const s = await this.read("snapshot", { project: this.project, regions: true, mixer: false, limit: 5000 });
    this.snapshot = s;
    return stamp(s, this.project);
  }
  private packet(limit = 512) {
    const active = [...this.byTrack].sort(
      ([a], [b]) => Number(this.recentlyActive.has(b)) - Number(this.recentlyActive.has(a)),
    );
    return {
      id: this.id,
      ...(this.byTrack.size
        ? {
            trackStatus: active.slice(0, limit).map(([name, note]) => {
              const index = this.trackNumbers.get(name);
              return index ? { name, note, index } : { name, note };
            }),
          }
        : {}),
      ...(active.length > limit ? { moreTracks: active.length - limit } : {}),
      ...this.details,
      implicit: this.implicit,
      operations: this.operations,
      bridgeBound: !!this.bridge,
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
    this.window.update(packet);
    if (this.bridge) {
      const { project, recent, trackStatus, ...info } = packet;
      // Budget the whole mirror frame, including multibyte action labels.
      // The independent task window retains every visible track.
      const view: Args = {
        ...info,
        finished: release || packet.finished,
        recent: recent.slice(-4).map((t) => ({
          ...t,
          action: Array.from(t.action.replace(/[\x00-\x1f]/g, " "))
            .slice(0, 68)
            .join(""),
        })),
      };
      if (trackStatus?.length) {
        const list = [];
        let free = 6020 - Buffer.byteLength(JSON.stringify(view));
        for (const row of trackStatus) {
          free -= Buffer.byteLength(JSON.stringify(row)) + 1;
          if (free < 0) break;
          list.push(row);
        }
        view.trackStatus = list;
        view.moreTracks = trackStatus.length - list.length;
      }
      const wasBound = this.displayResult?.status === "verified";
      const receipt = await this.read("progress", {
        action: "update",
        ...this.bridge,
        display: view,
      });
      this.displayResult = receipt;
      if (!release && !packet.finished) {
        if (receipt.status === "verified") this.editorRequest(receipt);
        else if (wasBound) this.paused = "editor_disconnected";
      }
      if (release || packet.finished || receipt.status !== "verified") {
        this.bridge = undefined;
        if (this.automatic && !packet.finished) this.autoBinding = "window_only";
        this.window.update(this.packet());
      }
    }
  }
  private close() {
    this.window.close();
  }
  shutdown() {
    clearTimeout(this.idle);
    this.close();
    if (this.bridge) void this.notify(true).catch(() => {});
    this.finished = true;
  }
  private async show() {
    if (this.window.active) return this.window.update(this.packet());
    await this.window.open(this.packet(), !!this.project);
  }
  private async present() {
    if (!this.automatic || !this.snapshot || !isProject(this.snapshot, this.project)) return;
    // The collaboration view has no signal path. A confirmed legacy Bridge
    // only mirrors the same messages and returns review requests.
    try {
      const units = await this.read("au", { action: "list" });
      this.bridge = logicDisplay(this.snapshot, units, this.project);
      if (this.bridge) {
        await this.notify();
        this.autoBinding = this.bridge ? "mirrored" : String(this.displayResult?.code ?? "unavailable");
      } else this.autoBinding = "window_only";
    } catch {
      this.bridge = undefined;
      this.autoBinding = "window_only";
    }
    if (this.dismissed) return;
    try {
      await this.show();
    } catch {
      this.autoBinding = "window_failed";
    }
  }
  private trackNames(a: Args): string[] {
    return this.snapshot ? activityTracks(a, this.snapshot) : [];
  }
  // A verified rename or insertion invalidates every track token. Carry
  // notes only when the receipt and the complete new layout agree.
  private refreshLayout(before: Args[], names: string[], op: string, a: Args, result: Outcome) {
    const after = (this.snapshot?.tracks ?? []) as Args[];
    if (before.length === after.length && before.every((t, i) => t.name === after[i].name)) return;
    const target = (op === "tracks" && a.action === "rename" ? result.track : undefined) as Args | undefined;
    const created = (op === "edit" ? result.result : undefined) as Args | undefined;
    const renamed = before.findIndex(
      (t, i) =>
        t.track === a.track &&
        t.name === result.previous &&
        target?.track &&
        after[i]?.track === target.track &&
        target.name === after[i].name,
    );
    const added = after.findIndex(
      (t) => t.index === created?.newTrackIndex && t.name === created?.newTrackName,
    );
    const insertion = added >= 0 && before.length + 1 === after.length;
    const destination = (i: number) => (insertion && i >= added ? i + 1 : i);
    const matched =
      (insertion || (renamed >= 0 && before.length === after.length)) &&
      before.every((row, i) => i === renamed || row.name === after[destination(i)].name);
    const previous = new Map(this.byTrack);
    for (const label of this.trackNumbers.keys()) this.byTrack.delete(label);
    names.length = 0;
    if (matched) {
      for (const [i, row] of before.entries()) {
        const note = previous.get(trackLabel(row, before));
        const label = trackLabel(after[destination(i)], after);
        if (note && !note.endsWith(" · 处理中")) this.annotate([label], note);
      }
      names.push(trackLabel(after[insertion ? added : renamed], after));
    }
    this.recentlyActive = new Set(names);
    this.resetVisibleTracks();
  }
  private resetVisibleTracks() {
    this.unresolvedTracks = [];
    this.trackNumbers.clear();
    if (this.project && this.snapshot?.project === this.project) {
      const visible = (this.snapshot.tracks ?? []) as Args[];
      for (const row of visible.slice(0, 512)) {
        const label = trackLabel(row, visible);
        if (!label) continue;
        if (Number.isSafeInteger(row.index)) this.trackNumbers.set(label, Number(row.index));
        if (!this.byTrack.has(label)) this.annotate([label], "尚无操作");
      }
    }
  }
  private annotate(names: string[], note: string) {
    for (const value of names) {
      const name = Array.from(value).slice(0, 48).join("");
      this.byTrack.delete(name);
      this.byTrack.set(name, Array.from(note).slice(0, 64).join(""));
    }
    while (this.byTrack.size > 512) this.byTrack.delete(this.byTrack.keys().next().value!);
  }
  private status(): Outcome {
    return {
      status: "observed",
      attached: !!this.id && !this.finished,
      project: this.project || undefined,
      ...(this.id ? this.packet(64) : {}),
      panelRequested: this.window.active,
      window: this.window.status,
      automatic: this.automatic,
      autoBinding: this.autoBinding,
      unresolvedTrackNames: this.unresolvedTracks.length ? [...new Set(this.unresolvedTracks)] : undefined,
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
      if (this.id && !this.finished) {
        // Keep the same job and milestones when an offline transcription
        // reaches its named Logic document. A bound job cannot change paths.
        if (!this.project && typeof a.project === "string" && a.project && !this.paused && !this.bridge) {
          const snapshot = await this.read("snapshot", {
            project: a.project,
            regions: true,
            mixer: false,
            limit: 5000,
          });
          const current = stamp(snapshot, a.project);
          if (
            current.reason === "project_unavailable" ||
            current.reason === "incomplete_snapshot" ||
            snapshot.temporaryProject
          )
            return problem("progress_target", "Select the intended named project with visible lanes.");
          this.project = a.project;
          this.snapshot = snapshot;
          this.baseline = current;
          this.reviewEpoch++;
          this.reviewExpires = 0;
          this.paused = current.reason ?? "";
          this.automatic = a.display !== "manual" && process.env.LOGIC_PILOT_AUTO_PANEL !== "0";
          this.title = String(a.title).trim();
          this.total = Math.max(this.done, Number(a.total));
          this.resetVisibleTracks();
          this.describe(a);
          await this.present();
          return { ...this.status(), status: "verified", attachedFromPlan: true };
        }
        if (this.implicit && a.project === this.project && !this.paused) {
          this.implicit = false;
          this.title = String(a.title).trim();
          this.note = String(a.note ?? "");
          this.total = Number(a.total);
          this.done = 0;
          this.describe(a);
          await this.notify();
          return { ...this.status(), status: "verified" };
        }
        return problem("job_active", "Finish the existing job before beginning another.");
      }
      this.project = String(a.project ?? "");
      this.snapshot = undefined;
      const probe = this.project ? await this.probe() : undefined;
      if (probe?.reason === "project_unavailable" || probe?.reason === "incomplete_snapshot") {
        this.project = "";
        return problem(
          "progress_target",
          "Use the exact current project with fully exposed tracks and lanes, or begin an offline job.",
        );
      }
      this.id = randomUUID();
      this.dismissed = false;
      this.automatic = !!this.project && a.display !== "manual" && process.env.LOGIC_PILOT_AUTO_PANEL !== "0";
      this.autoBinding = undefined;
      this.implicit = a._implicit === true;
      clearTimeout(this.idle);
      this.diskNames.clear();
      this.recentlyActive.clear();
      this.byTrack.clear();
      this.resetVisibleTracks();
      this.lastRequest = 0;
      this.operations = 0;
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
      this.ownedPlayback = undefined;
      this.reviewExpires = 0;
      this.baseline = probe;
      await this.present();
      if (!this.automatic) await this.notify();
      return {
        ...this.status(),
        status: "verified",
        evidence:
          "Task attached. Check window.visible for the collaboration window and displayResult for optional Bridge delivery.",
      };
    }
    if (!this.id || this.finished)
      return problem("job_missing", "Begin a job on this persistent MCP connection.");
    if (action === "check" || action === "resume") {
      await this.pollEditor();
      const current = this.project ? await this.probe() : undefined;
      const changed = current?.hash !== this.baseline?.hash;
      const selectionChanged = current?.selection !== this.baseline?.selection;
      if (action === "check" && Date.now() >= this.reviewExpires) this.reviewEpoch++;
      const key =
        "review_" +
        sha(
          stable([
            this.id,
            current?.hash,
            current?.selection,
            this.baseline?.hash,
            this.paused,
            this.request,
            this.reviewEpoch,
          ]),
        ).slice(0, 24);
      if (action === "check") {
        this.reviewExpires = Date.now() + 120000;
        return {
          ...this.status(),
          review: key,
          expiresInSeconds: 120,
          changed,
          selectionChanged,
          current,
          before: this.baseline,
        };
      }
      if (
        a.review !== key ||
        Date.now() >= this.reviewExpires ||
        !a.confirm ||
        (current && (!current.ready || current.inputBusy))
      )
        return problem(
          "review_required",
          "Re-read progress check. Resume after review with the transport stopped, no active input and an unchanged fingerprint.",
        );
      this.reviewEpoch++;
      this.ownedPlayback = undefined;
      this.baseline = current;
      this.paused = "";
      this.request = undefined;
    } else if (action === "bind") {
      if (this.bridge?.instance === a.instance && this.bridge?.expectedTag === a.expectedTag && a.confirm)
        return { ...this.status(), status: "verified" };
      if (this.bridge) return problem("already_bound", "Unbind the previous Bridge first.");
      if (!a.confirm || typeof a.instance !== "string" || typeof a.expectedTag !== "number")
        return problem("display_identity", "Confirm the current Pilot Bridge ID and instance.");
      this.request = undefined;
      this.displayResult = undefined;
      this.lastRequest = 0;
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
    } else if (action === "pause") {
      this.reviewEpoch++;
      this.ownedPlayback = undefined;
      this.paused = "manual";
      this.onUserStop?.();
    } else if (action === "show") {
      if (!a.confirm)
        return problem("confirmation_required", "Showing a Logic-only overlay requires confirmation.");
      try {
        await this.show();
        this.dismissed = false;
      } catch (e) {
        return problem("panel_failed", String(e));
      }
    } else if (action === "hide") {
      this.dismissed = true;
      this.close();
    } else if (action === "finish") {
      this.finished = true;
      this.onUserStop?.();
      this.note = String(a.note ?? this.note);
      this.close();
    } else return problem("progress_action", "Unknown job command.");
    await this.notify();
    return { ...this.status(), status: "verified" };
  }
  async around(op: string, a: Args, execute: (guard: boolean) => Promise<Outcome>): Promise<Outcome> {
    if (op === "bounce" && a.action === "status") return execute(false);
    if (op === "master" && a.action === "recover" && this.id && !this.finished) {
      if (this.request || this.paused === "manual" || this.paused.startsWith("editor_"))
        return problem("job_paused", "Resume after takeover.");
      const result = await execute(false);
      if (
        result.status === "verified" &&
        result.inLogic &&
        result.originalProject === this.project &&
        result.project &&
        !this.request &&
        !this.finished
      ) {
        this.project = String(result.project);
        this.ownedPlayback = undefined;
        this.reviewEpoch++;
        this.baseline = await this.probe();
        this.resetVisibleTracks();
        if (!this.request && this.paused !== "manual")
          this.paused = this.baseline.reason ?? (result.edited || this.baseline.edited ? "user_edit" : "");
        await this.notify();
      }
      return result;
    }
    if ((!this.id || this.finished) && startsProduction(op, a) && process.env.LOGIC_PILOT_AUTO_PANEL !== "0") {
      const started = await this.control({
        action: "begin",
        project: a.project,
        title: "工程协作",
        total: 1,
        _implicit: true,
      });
      if (started.status !== "verified") return started;
    }
    if (!this.id || this.finished) return execute(false);
    // Cancellation and permission queries remain reachable even if the
    // named project has been closed or the user has taken over.
    if (
      (op === "master" && a.action === "status") ||
      (op === "project" && ["revokeSwitch", "switchStatus"].includes(String(a.action)))
    )
      return execute(false);
    if (
      this.project &&
      ((op === "rack" && ["apply", "restore"].includes(String(a.action))) ||
        (["au", "midi_fx"].includes(op) && a.action === "set") ||
        (op === "curve" && a.action === "apply"))
    )
      return problem(
        "display_only",
        "Use a direct instrument, effect or native automation. Pilot components only relay task progress in production.",
      );
    const action = String(a.action ?? "call");
    if (op === "project" && action === "authorizeSwitch" && this.project !== a.project)
      return problem("wrong_job", "Attach to the named source before authorizing its switch.");
    const offlineApply = op === "master" && action === "apply" && a.closedOnly === true;
    if (op === "master" && action === "apply" && this.project && (offlineApply || a.project !== this.project))
      return problem(
        "wrong_job",
        "Finish the attached live job before a closed-project apply, or use its exact live project token.",
      );
    const isLive = !offlineApply && liveCommand(op, action);
    const usesSelection =
      ["edit", "events", "notes", "regions", "history", "live_midi", "workspace"].includes(op) ||
      (op === "tracks" && action === "select") ||
      (op === "surface" && ["select", "instrumentStep", "instrumentPage", "pageStep"].includes(action));
    if (
      op === "sample" &&
      action === "sample" &&
      (this.paused || (this.bridge && this.bridge.instance !== a.instance))
    )
      return problem("sample_job", "Check the paused job or the attached instance before sampling.");
    const stateful =
      isLive ||
      (op === "project" && action === "authorizeSwitch") ||
      (op === "master" && !["preview", "restorePreview"].includes(action)) ||
      (["score", "template", "production", "mix", "sync", "arrange"].includes(op) && !safe("logic_" + op, a));
    if (stateful) {
      await this.pollEditor();
      if (this.paused) {
        await this.notify();
        return problem("job_paused", "Review and resume the task before continuing.", {
          reason: this.paused,
          request: this.request,
        });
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
      const before = this.snapshot;
      const state = await this.probe();
      if (
        state.ready &&
        !state.inputBusy &&
        state.hash !== this.baseline?.hash &&
        independentUpdate(before, this.snapshot, this.project, this.baseline, op, a)
      ) {
        this.baseline = { ...state, selection: this.baseline!.selection };
      }
      if (!state.ready || state.hash !== this.baseline?.hash) {
        this.paused = state.reason ?? "user_edit";
        await this.notify();
        return problem(
          "job_paused",
          "No edit sent. The project or transport is unavailable or changed since the last verified read.",
          { reason: this.paused },
        );
      }
      if (state.inputBusy && !(op === "project" && action === "checkpoint"))
        return problem("user_input", "No edit sent. Finish the current gesture or text edit, then refresh.", {
          reason: state.inputBusy,
        });
      if (state.selection !== this.baseline?.selection && usesSelection)
        return problem(
          "selection_changed",
          "Review the current selection with progress check and resume before editing it.",
        );
    }
    if (!labels[op] || (op === "au" && ["read", "list"].includes(action))) return execute(isLive);
    const detail = op === "edit" && typeof a.operation === "string" ? ops[a.operation] : undefined;
    const masterLabel =
      op === "master"
        ? ({ stage: "暂存修改", apply: "更新主工程", prepare: "保存当前编辑" } as Record<string, string>)[
            action
          ]
        : undefined;
    const title =
      labels[op] +
      (action === "call" ? "" : " · " + (masterLabel ?? ops[action] ?? "处理")) +
      (detail ? " · " + detail : "");
    const names = this.trackNames(a);
    clearTimeout(this.idle);
    if (isLive && names.length) {
      this.recentlyActive = new Set(names);
      this.annotate(names, title + " · 处理中");
    }
    if (this.implicit && isLive) this.done = 0;
    this.running = title;
    this.runningSince = timestamp();
    await this.notify();
    let outcome: Outcome = { status: "uncertain" };
    let cleanRefusal = false;
    try {
      if (stateful && this.paused)
        return problem("job_paused", "The editor or job requested a pause.", { request: this.request });
      const transport = op === "transport" || op === "surface";
      if (stateful || (transport && action === "stop")) this.reviewEpoch++;
      if (isLive && transport && action === "play" && this.snapshot)
        this.ownedPlayback = this.playbackKey(this.snapshot);
      outcome = await execute(isLive);
      if (transport && action === "play" && outcome.status !== "verified") this.ownedPlayback = undefined;
      if (transport && action === "stop" && this.ownedPlayback) {
        const owned = this.ownedPlayback;
        this.ownedPlayback = undefined;
        if (
          outcome.status === "verified" &&
          this.paused === "transport_busy" &&
          !this.request &&
          (!a.project || a.project === this.project)
        ) {
          await this.pollEditor();
          const stopped = await this.probe();
          if (
            stopped.ready &&
            !stopped.inputBusy &&
            this.snapshot &&
            this.paused === "transport_busy" &&
            !this.request &&
            this.playbackKey(this.snapshot) === owned
          ) {
            this.baseline = stopped;
            this.paused = "";
            outcome = { ...outcome, taskPlaybackStopped: true };
          }
        }
      }
      const saved = this.diskNames.collect(op, outcome);
      if (saved.length) {
        this.recentlyActive = new Set(saved);
        this.annotate(saved, "已写入副本 · 待载入");
        names.push(...saved);
      }
      if ((op === "score" || op === "production") && outcome.status === "verified")
        this.evidence = action === "verify" ? "visible" : "package";
      if (op === "master" && outcome.status === "verified") {
        if (action === "stage") this.evidence = "masterPending";
        if (action === "discard" || action === "recover") this.evidence = "pending";
        if (action === "apply") this.evidence = outcome.inLogic === true ? "masterReloaded" : "masterApplied";
      }
      if (op === "hear" && outcome.sourceVerified === true) {
        this.evidence = "captured";
        const verifiedRestoration =
          outcome.status === "verified" &&
          outcome.soloRestored === true &&
          outcome.playheadRestored === true &&
          outcome.soloPending === 0 &&
          Number(outcome.controlledSolos) > 0 &&
          outcome.controlledSolos === outcome.audioCount;
        if (outcome.reviewRequired === true && !verifiedRestoration) this.paused = "audition_review";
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
      if (
        isLive &&
        ((op === "project" && action === "loadVersion") ||
          (op === "master" && action === "apply" && outcome.inLogic === true)) &&
        outcome.status === "verified" &&
        typeof outcome.project === "string" &&
        (outcome.project !== this.project || op === "master")
      ) {
        if (this.bridge) await this.notify(true);
        if (this.window.status?.reason === "dismissed") this.dismissed = true;
        if (this.automatic && op !== "master") this.close();
        this.project = outcome.project;
        this.displayResult = undefined;
        this.lastRequest = 0;
        this.byTrack.clear();
        this.recentlyActive.clear();
        this.baseline = await this.probe();
        this.resetVisibleTracks();
        if (!this.baseline.ready) this.paused = this.baseline.reason ?? "readback_needed";
        if (this.automatic) await this.present();
      }
      if (isLive) {
        const original = this.snapshot;
        const before = (original?.tracks ?? []) as Args[];
        const next = await this.probe();
        if (outcome.status === "verified" && next.ready && faderConflict(original, this.snapshot, op, a)) {
          this.paused = "user_edit";
          outcome = {
            status: "uncertain",
            code: "concurrent_edit",
            message: "Track state diverged during the write. Inspect before continuing.",
            retryWithoutInspection: false,
            readback: outcome,
          };
          return outcome;
        }
        if (outcome.status === "verified" && next.ready) {
          // An unrelated fader change cannot silently accept a user's new
          // MIDI/region selection as the target of a subsequent operation.
          this.baseline =
            this.baseline && !usesSelection ? { ...next, selection: this.baseline.selection } : next;
          this.refreshLayout(before, names, op, a, outcome);
        } else {
          // A refused permission or an unfinished gesture is recoverable
          // only with affirmative evidence of no dispatch and no drift.
          cleanRefusal =
            outcome.status === "refused" &&
            (outcome.code === "user_input" ||
              (op === "master" &&
                (action === "apply" || (action === "prepare" && outcome.saveSent === false))) ||
              (op === "project" && action === "loadVersion")) &&
            Array.isArray(outcome.dispatched) &&
            !outcome.dispatched.length &&
            !outcome.closeSent &&
            !outcome.openSent &&
            !outcome.swapped &&
            !outcome.recoveryRequired &&
            next.ready &&
            next.hash === this.baseline?.hash;
          if (!cleanRefusal && !this.paused) this.paused = next.reason ?? "readback_needed";
        }
      }
      return outcome;
    } finally {
      if (isLive && outcome.status !== "verified" && !this.paused && !cleanRefusal)
        this.paused = "readback_needed";
      const suffix =
        op === "workspace" && typeof outcome.steps === "number" ? " · " + outcome.steps + " 项" : "";
      const label =
        title +
        (names.length === 1 ? " · " + names[0] : names.length > 1 ? " · " + names.length + " 轨" : "") +
        suffix;
      this.activity.push({ at: timestamp(), action: label, result: outcome.status });
      if (isLive) {
        this.operations++;
        if (this.implicit) {
          this.done = outcome.status === "verified" ? 1 : 0;
          this.note = label;
        }
        if (outcome.status === "verified" && op === "project" && action === "save") this.evidence = "saved";
        else if (outcome.status === "verified" && op !== "hear" && op !== "master") this.evidence = "visible";
        this.annotate(
          names,
          title +
            (outcome.status === "verified"
              ? " · 已核对"
              : outcome.status === "refused"
                ? " · 未执行"
                : " · 待复查"),
        );
      }
      this.activity = this.activity.slice(-10);
      this.running = "";
      this.runningSince = "";
      await this.notify();
      if (this.implicit && !this.paused && !this.finished) {
        const current = this.id;
        this.idle = setTimeout(() => {
          if (this.implicit && this.id === current && !this.paused && !this.finished && !this.running)
            void this.control({ action: "finish", note: "本次操作结束" }).catch(() => {});
        }, 90000);
        this.idle.unref();
      }
    }
  }
}
