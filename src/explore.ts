import { native, type Outcome } from "./bridge.ts";
import { descriptors, safe, type Args } from "./catalog.ts";

// Never execute a fuzzy or translated match. Results are discovery hints.
export async function discover(args: Args, signal?: AbortSignal): Promise<Outcome> {
  const query = String(args.query || "").trim();
  if (!query)
    return {
      status: "refused",
      code: "empty_query",
      message: "Use one or two words from the desired control.",
    };
  const limit = Number(args.limit || 8);
  const normalized = query.normalize("NFKC").toLowerCase();
  const compact = normalized.replace(/[\s_\-]+/g, "");
  const specialized: [RegExp, string][] = [
    [/(诊断|埋点|运行日志|操作日志|异常日志|故障排查|diagnostics|telemetry)/i, "diagnostics"],
    [/(工作目录|接续工程|恢复进度|跨会话|跨对话|增量同步|重绑|手动冲突)/, "workspace"],
    [/(工程模板|复制模板|模板配置|模板复用|工程蓝图)/, "template"],
    [/(音符同步|力度同步|同步音高|同步音符)/, "notes"],
    [/(具名映射|控制器命令|命令映射|midi映射|学习分配)/, "mapping"],
    [
      /(后台拆分|原生片段|复制轨道|复制设置|裁剪片段|裁切片段|移动片段|片段边界|工程内编辑|闪回采集|恢复片段)/,
      "edit",
    ],
    [/(标记导航|上一个标记|下一个标记|创建标记)/, "surface"],
    [
      /(工程实听|实听工程|听当前工程|实际工程|监听工程|逻辑输出|logic输出|工程取音|真实输出|当前工程的声音)/,
      "hear",
    ],
    [/(听辨|听力测试|听觉测试|听感校验)/, "ear"],
    [/(音色匹配|匹配音色|参考音色|音色反推|自动选音色|推荐预设|乐器推荐)/, "match"],
    [/(自动混音|混音建议|分轨建议)/, "mix"],
    [/(插件取样|插件输出|通道取样|播放取样|bridge取样)/, "sample"],
    [/(盲听|等响|音频对比|版本对比|试听对比|ab试听|听感笔记)/, "listen"],
    [/(参考曲|和弦识别|调性分析|调性识别|频谱|节拍分析|节拍检测)/, "reference"],
    [/(离线混音|分轨混音|响度目标|目标响度|导出分轨|离线母带|频率遮蔽)/, "mix"],
    [/(插件节拍|插件自动化|bridge曲线|增益曲线|宽度曲线)/, "curve"],
    [/(核对自动化|读取自动化|比较自动化|关键帧)/, "automation"],
    [/(编排|时间线剪辑|片段拆分|声像曲线|音量曲线|分轨自动化)/, "arrange"],
    [/(进度|协作|接手|暂停写入|任务面板)/, "progress"],
    [/(工程同步|分轨导入|多轨时间线|fcpxml|分轨整理)/, "sync"],
    [/(pilot(rack|机架)|音色机架|工程内vital|载入合成音色|恢复音色)/, "rack"],
    [/(预设变体|修改预设|编辑预设|预设副本|音色副本)/, "patch"],
    [/(vital.*(设计|调音|渲染|生成|优化|试听)|离线音色|音色设计|合成器试听)/, "vital"],
    [/(合成器|alchemy|retrosynth|vital|截止频率|滤波器|音色快照|包络)/, "synth"],
    [/另存|saveas|保存副本|备份|检查点|checkpoint/, "project"],
    [
      /(?:后台|静默|无界面).{0,8}保存|保存.{0,6}(?:后台|静默)|控制台|硬件通道|mackie|mcu|backgroundsave|配对|指示灯/,
      "surface",
    ],
    [/pilotmidi|midifx|midi效果|实时移调|实时力度|力度比例|移调效果器|现场移调/, "midi_fx"],
    [/pilotbridge|音频桥|实时电平|峰值保持|立体声宽度|声道相关|增益微调|渲染电平/, "au"],
    [/midi文件|文件移调|生成midi|写入midi|离线移调/, "midi"],
    [/后台模式|静默模式|抢焦点|交互模式/, "mode"],
    [/并轨|bounce/, "bounce"],
    [/自动化曲线|控制器曲线/, "midi"],
    [/预览混音|批量修改|批量调节/, "batch"],
    [/事件列表|音符力度|音符时长/, "events"],
  ];
  const prioritized = specialized.filter(([pattern]) => pattern.test(compact)).map(([, key]) => "logic_" + key);
  const routes: Record<string, string> = {
    轨道: "tracks",
    音轨: "tracks",
    选轨: "tracks",
    分轨: "transfer",
    静音: "tracks",
    独奏: "tracks",
    声像: "tracks",
    音量: "tracks",
    推子: "mixer",
    速度: "transport",
    拍号: "transport",
    节拍: "transport",
    循环: "transport",
    播放: "transport",
    录音: "transport",
    走带: "transport",
    定位符: "transport",
    插件: "plugins",
    均衡: "plugins",
    混音: "mixer",
    自动化: "mixer",
    总线: "mixer",
    发送: "mixer",
    声道: "mixer",
    音色: "library",
    钢琴: "library",
    和弦: "midi",
    鼓组: "library",
    总谱: "menu",
    钢琴卷帘: "commands",
    电平: "mixer",
    回听: "audio",
    混响: "mixer",
    压缩: "mixer",
    拍速: "transport",
    片段: "regions",
    区域: "regions",
    量化: "regions",
    剪辑: "regions",
    音符: "midi",
    乐器: "tracks",
    移调: "midi",
    力度: "midi",
    并轨: "bounce",
    实时电平: "au",
    电平表: "au",
    效果器: "plugins",
    控制台: "surface",
    后台: "mode",
    静默: "mode",
    交互: "mode",
    导入: "transfer",
    导出: "transfer",
    工程: "project",
    项目: "project",
    保存: "project",
    响度: "audio",
    采样率: "package",
    恢复: "history",
    重做: "history",
    撤销: "history",
    快捷键: "commands",
    键盘: "commands",
    菜单: "menu",
    弹窗: "dialog",
    查找: "inspect",
    识别: "screen",
  };
  const targets = new Set(
    Object.entries(routes)
      .filter(([key]) => query.includes(key))
      .map((pair) => "logic_" + pair[1]),
  );
  const rank = (name: string) => {
    if (name === normalized || name === "logic_" + normalized) return -1;
    const specific = prioritized.indexOf(name);
    if (specific >= 0) return specific;
    return prioritized.length + (targets.has(name) ? 0 : 1);
  };
  const hits = descriptors.filter(
    (t) =>
      prioritized.includes(t.name) ||
      targets.has(t.name) ||
      t.name.includes(normalized) ||
      t.description?.toLowerCase().includes(normalized) ||
      (t.inputSchema.properties?.action as { enum?: string[] } | undefined)?.enum?.some((a) =>
        a.toLowerCase().includes(normalized),
      ),
  );
  hits.sort((left, right) => rank(left.name) - rank(right.name));
  const result: Outcome = {
    status: "observed",
    query,
    tools: hits.slice(0, limit).map((t) => ({
      name: t.name,
      actions: (t.inputSchema.properties?.action as Args | undefined)?.enum ?? [],
      readActions: (
        (t.inputSchema.properties?.action as { enum?: string[] } | undefined)?.enum ?? ["call"]
      ).filter((action) => safe(t.name, { action })),
    })),
    guidance: "Suggestions only. Re-check context before executing an exact item.",
  };
  if (args.toolsOnly)
    return {
      ...result,
      scope:
        "Catalog only. No Logic window, menu, keyboard configuration, library, audio unit or MIDI endpoint queried.",
    };
  const fields: [string, Args][] = [
    ["menu", { action: "list", query, limit }],
    ["commands", { action: "search", query, limit }],
  ];
  if (args.visible) fields.push(["inspect", { query, depth: 16, limit, budget: 1600 }]);
  if (args.includeLibrary) fields.push(["library", { action: "search", query, limit }]);
  for (const [op, p] of fields) {
    if (signal?.aborted) break;
    const blocked = Boolean((result.menu as Args | undefined)?.code);
    if (op === "inspect" && blocked) {
      result.inspect = result.menu;
      continue;
    }
    let x = await native(op, op === "commands" && blocked ? { ...p, action: "cached" } : p, signal);
    if (op === "commands" && x.code === "refresh_required" && !blocked)
      x = await native(op, { ...p, action: "cached" }, signal);
    result[op] =
      x.status === "observed"
        ? {
            items: x.items,
            matched: x.matched ?? x.count,
            visited: x.visited,
            budgetReached: x.budgetReached,
            live: x.live,
            warning: x.warning,
          }
        : { code: x.code, message: x.message };
  }
  return result;
}
