import { native, type Outcome } from "./bridge.ts";
import { descriptors, type Args } from "./catalog.ts";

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
  const normalized = query.toLowerCase();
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
    并轨: "project",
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
  const hits = descriptors.filter(
    (t) =>
      targets.has(t.name) ||
      t.name.includes(normalized) ||
      t.description?.toLowerCase().includes(normalized) ||
      (t.inputSchema.properties?.action as { enum?: string[] } | undefined)?.enum?.some((a) =>
        a.toLowerCase().includes(normalized),
      ),
  );
  const result: Outcome = {
    status: "observed",
    query,
    tools: hits
      .slice(0, limit)
      .map((t) => ({
        name: t.name,
        actions: (t.inputSchema.properties?.action as Args | undefined)?.enum ?? [],
      })),
    guidance: "Suggestions only. Re-check context before executing an exact item.",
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
