<h1 align="center">Logic Pilot</h1>

<p align="center"><strong>用 Codex 编辑 Logic Pro 工程，随时接手。</strong></p>

<p align="center">
  <a href="https://github.com/L-songyuan/logic-pilot/releases/latest"><img src="https://img.shields.io/github/v/release/L-songyuan/logic-pilot?label=Release&amp;color=3b82c4" alt="最新正式版"></a>
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-414754" alt="macOS，Apple Silicon">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-36865b" alt="MIT 许可证"></a>
</p>

<p align="center">
  <a href="https://github.com/L-songyuan/logic-pilot/releases/latest"><strong>下载 Mac 版</strong></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="docs/原生工程制作.md">制作指南</a> ·
  <a href="README.en.md">English</a>
</p>

> 副歌的贝斯跟底鼓有点打架。看一下第 17 到 24 小节，把跟下一拍底鼓重叠的贝斯音符缩短一点。起音和力度都别动，给我留一份原版。

Logic Pilot 通过本地 MCP 服务把 Codex 接到 Mac 上的 Logic Pro。Codex 根据你的要求制定修改方案，Logic Pilot 读取轨道和音符、批量执行修改，再把核对结果传回来。打开新的 `.logicx` 副本，你仍能在钢琴卷帘里逐个调整音符。

<p align="center">
  <img src="docs/images/progress.png" width="590" alt="Logic Pilot 协作窗口，显示工程进度、最近操作和暂停、接手等按钮">
  <br>
  <sub>原生协作窗口，图中为示例数据 · <a href="docs/images/tracks.png">查看分轨进度</a></sub>
</p>

## 快速开始

需要一台装有 Logic Pro 的 Apple Silicon Mac（macOS 14 或更高版本）、[Node.js 22.13 或更高版本](https://nodejs.org/en/download) 和 [Codex CLI](https://developers.openai.com/codex/cli/)。原生工程写入已在 **Logic Pro 13.0.1** 的部分工程结构上验证。

1. 从 [Releases](https://github.com/L-songyuan/logic-pilot/releases/latest) 下载文件名以 `macOS-arm64.zip` 结尾的安装包，解压后双击 **安装或更新.command**。安装器会注册 MCP 服务和 `$logic-pro` 技能。
2. 在 Logic 中打开一个已命名、已保存的测试工程。读取窗口需要 macOS [辅助功能权限](https://support.apple.com/zh-cn/guide/mac-help/mh43185/mac)，请自行核对系统提示里的应用。
3. 新建一个本地 Codex 对话，粘贴下面的指令。

```text
$logic-pro 只读检查当前工程。
不播放、不取音、不修改。
列出工程名、速度、拍号和可见轨道。
检查未保存状态，标出读不到的内容。
```

将返回的工程名和轨道与 Logic 对照。**只读检查不会弹出协作窗口。** 开始制作任务后，窗口会自动显示进度。你可以随时请求暂停或接手，无需添加测试轨道或插入自研音频单元。

## 扒谱与忠实复刻

3.5 在开始一项新的扒谱或忠实复刻任务前，会先让你选择**普通模式**或**自主迭代**。多轮试听、比较和修改可能花费更多时间与额度。原创、风格参考和一般编辑沿用原来的流程。

纯谱对照音高与和声、节奏与演奏、声部完整性。完整复刻还会检查音色、动态与调制、鼓与低频、混音与空间、母带及听感。先用原曲独立建立依据，再按乐句和段落定位偏差。局部改动只做必要的短时复核。正式重制评分使用已保存工程的真实回录，文件交付可复用完成的并轨回执。

可以这样发起任务。

> 我要忠实复刻这首曲子。先让我选择制作模式。开启迭代后，先攻克最难的八小节，给我看差距最大的乐句和你保留这版的理由。

分数衡量已提供证据的吻合程度。稀疏抽查只给出部分估计，技术验收和艺术判断分开报告。详见[分级验证与迭代指南](skills/logic-pro/references/iteration.md)。

## 一个工程持续制作

3.4 起，制作任务可保留并保存具名工程中已有的手动编辑。结构修改先合并到一个私有草稿，在已绑定的任务内自动重载同一路径，保留最近两个恢复点。查看 Logic 时制作照常进行，协作窗继续显示进度。切换工程前，请在对话中明确允许单次切换，或说明本次任务可切换的工程范围。详见[主工程操作与恢复](docs/原生工程制作.md#同一个主工程)。

## 原生制作与验收

[十二阶段工作流](skills/logic-pro/references/production.md)按实际交付目标选用。正式制作保留由 MIDI 驱动的乐器、实际效果器、自动化、发送、总线和母带。可以直接问「这份工程里的 MIDI 真的在发声吗，还有哪些段落没听过」。audit 给出待核实项，probe 在同一工程中对照修改前、临时改动后与恢复后的真实输出，certify 检查正式交付证据。技术验收与音乐判断分别记录。

[操作地图](skills/logic-pro/references/operations.md) · [音源与奏法](skills/logic-pro/references/instruments.md) · [效果器与参数](skills/logic-pro/references/effects.md)

分批回听时，Logic Pilot 会核对独奏复位、主工程版本和受影响的乐器。用[预设库](skills/logic-pro/references/banks.md)载入 AUSampler、Vital 和原厂效果器，用 `logic_production storage` 清点外部采样。长并轨按任务编号查询，文件关闭后再核对实际帧数。详见[持续制作与交付](docs/原生工程制作.md#持续制作与交付)。

## 从检查到试听

| 想做什么 | 可以这样告诉 Codex | 怎么确认 |
| --- | --- | --- |
| 对照参考曲 | 对照我提供的参考音频和当前工程的副歌，分开列出听到的差异和还需确认的声部。 | 每段音频标明来源。参考曲、离线渲染和 Logic 输出分开判断。 |
| 编辑 MIDI | 只改选中片段里最后一个和弦的力度。列出修改前后的音符，等我确认再写。 | 支持的实时修改可在 Logic 事件列表回读。复杂批次可写入新副本。 |
| 调整音色 | 保留原版，在副本里让 Vital 主奏的滤波器稍微打开一些。 | 先核对目标实例和可写参数，再比较原版与副本的参数值。音色变化还需试听。 |
| 准备混音版本 | 在副本里把铺底合成器的混响发送降低 2 dB，保留原始推子和其他发送。 | 对照两个版本的路由与参数，核对实际变化。 |
| 试听并选版 | 允许播放并取回当前工程第 17 小节起的 8 秒。结束后停止并核对播放头位置。 | 支持音频输入的模型可收到来自 Logic 进程的 WAV。需要比较时可做等响度盲听。 |

**写出副本、在 Logic 里载入、听到实际输出、保存修改是四个独立步骤。** 拿到新文件后，先确认 Logic 打开的是目标版本。进程取音可能包含同时发声的其他轨道和效果返回。

<details>
<summary><strong>同样两次调用，精简回执省了多少 token？</strong></summary>

用同一份 MIDI 文件写入 4 轨共 128 个音符。第一次调用预览整批修改，第二次只发送计划编号和确认信息，省去重复传输的编辑内容。

| 方式 | 请求与回执 | 耗时中位数 |
| --- | ---: | ---: |
| 3.0.1 完整请求 | 约 3,203 token | 92.4 ms |
| 3.1.0 精简回执 | 约 913 token | 57.5 ms |

[3.1.0 对照测试](https://github.com/L-songyuan/logic-pilot/releases/tag/v3.1.0)在同一台 Apple Silicon Mac 上交错运行，每种方式 12 轮，输出的工程数据摘要一致。文本量按 `o200k_base` 估算，统计请求和一份回执，不含制作 MIDI、模型推理或试听。实际开销随工程而变。

</details>

## 本机诊断

遇到异常时，可以直接问 Codex「检查 Logic Pilot 过去一天的失败和重复操作，找出需要复核的步骤」。3.3 起，`logic_diagnostics` 可跨连接查询工具耗时、回执、制作阶段和异常。首次运行后默认在本机保留最近 30 天内的至多 30,000 条记录。不会自动上传。日志不保存聊天、原始参数、工程路径、音频、截图或 MIDI 内容。独立脚本和手工操作只在明确上报时留下阶段记录。

用 `./logic-pilot diagnostics status` 查看状态。停用用 `./logic-pilot diagnostics disable --confirm`，清空用 `./logic-pilot diagnostics clear --confirm`。详见[查询与隐私设置](docs/开发与接口.md#本机诊断)。

## 使用边界

- **后台控制。** 默认不激活 Logic、不发送全局键鼠操作。后台仍能修改工程。先用副本试验，出现冲突或部分执行时，先核对已完成的步骤。
- **工程兼容性。** 原生工程格式未公开，仅对可识别的结构生成经验证的草稿或独立副本。首次保存、部分导入导出、原生并轨和系统提示仍需手动完成。正式工程可直接使用 Alchemy、Retro Synth 和普通 Vital 等乐器，所需插件和素材由你提供。
- **音频和隐私。** MCP 服务在本机运行。工程信息和经授权返回的音频会进入所用客户端，可能随对话发送给模型。取回 Logic 输出需要 macOS 14.2 或更高版本及相应的系统权限。请只使用有权分享的素材。

<details>
<summary><strong>排查连接、更新与卸载</strong></summary>

在安装包解压目录打开终端，检查 MCP 注册和本机状态。以下命令不会播放或修改工程。

```sh
codex mcp get logic-pilot --json
./logic-pilot doctor
```

- **找不到工具**　确认服务已启用，然后新建本地 Codex 对话。若 `accessibility` 为 `false`，检查启动服务的应用是否有辅助功能权限。
- **读不到轨道**　确认已打开正确工程、轨道区可见且没有阻塞对话框。隐藏或折叠的轨道可能不在结果里。
- **更新或卸载**　更新时运行新版的 **安装或更新.command**。运行 **卸载.command** 会移除 MCP 和技能，保留工程、备份和单独安装的 AU。旧工程里的 Bridge、MIDI 或 Rack 参见[可选组件说明](docs/开发与接口.md#可选组件)。

</details>

## 文档与参与

- [原生工程制作与交付](docs/原生工程制作.md) · 批量编辑、版本恢复、取音和实机验证范围
- [安装、开发与接口](docs/开发与接口.md) · 只读模式、源码构建、工具调用和测试
- [参数映射](docs/参数映射.md) · 用 Logic 的 Scripter 将 MIDI CC 映射到插件参数
- [报告问题](https://github.com/L-songyuan/logic-pilot/issues) · [贡献指南](CONTRIBUTING.md) · [安全与隐私](SECURITY.md)

## 许可证

Logic Pilot 采用 [MIT 许可证](LICENSE)。Copyright © 2026 L-songyuan。第三方依赖保留各自的许可，详见[随包许可说明](CONTRIBUTING.md#第三方许可)。Logic Pro、第三方插件及其音色库需独立授权。

本项目由社区独立开发，与 Apple 或 OpenAI 无隶属关系。
