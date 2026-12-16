# Logic Pilot 3

在 macOS 上用 Codex 操作 Logic Pro。可以一起编辑打开的工程，也可以从已保存的工程生成新的、能继续在 Logic 里编辑的版本。

- 在事件列表增删音符，按 Tick 定位，编排 MIDI 与音频片段。
- 在独立工程副本里修改乐器、处理链、发送和自动化，逐项比较并恢复。
- 经授权，把 Logic 进程实际输出的短片段送给支持音频的模型，做等响度盲听。
- 在 Pilot Bridge 中看任务进度、分轨和记录，随时请求暂停或接手。

## 开始

1. 在 Apple Silicon Mac 上安装 Node.js 22.13+ 和 Codex CLI。下载并解压 [macOS 安装包](https://github.com/L-songyuan/logic-pilot/releases/latest)。
2. 双击「安装或更新.command」安装 MCP 和技能。需要全部自研组件时，保存并退出 Logic，在解压目录执行 `./安装或更新.command --studio`。Pilot Rack 还需本机 Vital AU。
3. 打开一个具名 Logic 工程，在新的 Codex 本地对话里使用 `$logic-pro`。

> $logic-pro 先只读检查当前工程，找出贝斯、主奏和效果返回。为副歌准备一个保留原版的混音方案，告诉我哪些操作需要实际试听。

默认不激活 Logic，不发送全局键鼠事件。工程包写入使用新目录。首次保存、部分导入导出、原生并轨和系统提示仍需交互。**生成项目副本、在 Logic 中载入、验证实际音频、保存工程是四项独立检查。**

原生工程格式未公开。只对受支持的结构写副本，保留原件。使用其他 Logic 版本、复杂工程或不同插件组合时，先读[能力范围与实测记录](docs/原生工程制作.md)。

[制作与交付](docs/原生工程制作.md) · [安装与接口](docs/开发与接口.md) · [参数映射](docs/参数映射.md)
