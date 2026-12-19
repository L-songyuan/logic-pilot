import type { Args } from "./catalog.ts";
import type { Outcome } from "./bridge.ts";
import { insist } from "./local.ts";

// These are planning aids. Only the evidence check decides delivery readiness.
const phases = [
  ["plan", "范围与素材", "界定交付物、版本、风格、可用人声和工程路径", "需求、素材角色、目标区间"],
  [
    "reference",
    "全曲定位",
    "分窗对齐速度、拍号、弱起、变速和段落，核对首中尾漂移",
    "参考时间与小节、Tick 对照",
  ],
  ["inventory", "声部清单", "按段落追踪主次声部、空间与转场，比较重复段变化", "段落与乐器覆盖表"],
  ["rhythm", "节奏与低频", "逐击分鼓件、力度和开合，跟踪低音并核对相位", "鼓与低音演奏事件"],
  ["transcription", "音高与演奏", "分辨和弦内声、泛音、回声、滑音和独立起音", "分声部事件、候选和疑点"],
  ["soundDesign", "音源与音色", "比较原生乐器、采样器和 AU 的音区、奏法和动态", "工程内可演奏的音源与预设"],
  ["expression", "调制与自动化", "设计包络、表情、宏、节点及段落运动", "可编辑参数和曲线"],
  ["audition", "同段试听", "用实际进程输出对齐参考，换源后复听并检验参数响应", "同段对照、可逆变化与恢复"],
  ["arrangement", "全曲扩展", "逐段核对缺音、边界、过门、尾音和复音重叠", "各段声部覆盖和事件差异"],
  ["mix", "混音与母带", "搭建实际效果链、总线、发送与空间，检查电平和动态", "可调路由及母带链"],
  ["revision", "全曲复听", "逐段检查实际回放，在独奏、分组和全混之间交叉判断", "保留的选择和待修位置"],
  ["delivery", "交付检查", "核实版本、工程内发声、保存、依赖、声音证据与覆盖", "核验通过或定位下一处修改"],
];
const subsets: Record<string, number[]> = {
  transcription: [1, 2, 3, 4, 5, 9],
  tone: [1, 2, 6, 7, 8],
  mix: [1, 2, 3, 8, 10, 11, 12],
};
export function workflow(a: Args): Outcome {
  const scope = String(a.scope ?? "production");
  const stages = phases
    .map(([stage, name, actions, evidence], i) => ({ phase: i + 1, stage, name, actions, evidence }))
    .filter((x) => !subsets[scope] || subsets[scope].includes(x.phase));
  return {
    status: "observed",
    scope,
    stages,
    flexible: true,
    nativeDelivery: scope === "production" || scope === "mix" || scope === "remake",
    ...(["transcription", "remake"].includes(scope)
      ? {
          beforeStart: "logic_transcription offer",
          iterationOptional: true,
          quotaWarning:
            "Multiple rounds of listening, comparison and revision may use substantially more quota and time.",
        }
      : {}),
    next: "按音乐问题自由合并或回访阶段。全曲任务用相邻的 Tick 区间记录声部与回听覆盖，谱面和单音色任务按要求交付。",
  };
}

// A count-only comparison would let wrong notes or missing voices through.
// The expected track set and event counts come from the transcription; the
// actual values below come from the decoded project, not progress reports.
export function windows(a: Args) {
  const sections = (a.sections ?? []) as Args[];
  let end = 0;
  for (const s of sections) {
    insist(
      s.fromTick === end && Number(s.toTick) > end,
      "Use contiguous sections from tick 0 to the end of the piece.",
    );
    end = Number(s.toTick);
    const tracks = s.tracks as string[];
    insist(new Set(tracks).size === tracks.length, "One entry per voice in each section.");
  }
  return sections;
}
