# Logic Pilot 3.1

让 Codex 在 macOS 上通过 MCP 操作 Logic Pro。模型负责音乐判断，Logic Pilot 负责本地读取、批量执行和结果核对。

- 使用短编号和增量通知，批量检查轨道、调整混音。操作遇到冲突会停止，已执行部分可单独核对。
- 在打开的事件列表批量增删或修改音符，按 Tick 定位。也能用本地 MIDI 文件一次写入多轨。
- 从已保存版本建立独立通道、添加 WAV、连接发送和压缩器侧链，创建或解除总和堆栈。
- 在独立工程副本里修改乐器、处理链、发送和自动化，逐项比较并恢复。
- 经授权，从 Logic 进程取回多个区间、独奏或连续音频。与参考文件等响度对照，保留来源和校验信息。
- 在 Pilot Bridge 中看任务进度、分轨和记录，随时请求暂停或接手。

[3.1 会话、批量请求与实测边界](docs/原生工程制作.md) · [下载最新版](https://github.com/L-songyuan/logic-pilot/releases/latest)

## 开始

1. 在 Apple Silicon Mac 上安装 Node.js 22.13+ 和 Codex CLI。下载并解压 [macOS 安装包](https://github.com/L-songyuan/logic-pilot/releases/latest)。
2. 双击「安装或更新.command」安装 MCP 和技能。需要全部自研组件时，保存并退出 Logic，在解压目录执行 `./安装或更新.command --studio`。Pilot Rack 还需本机 Vital AU。
3. 从 3.0.1 升级只需更新 MCP 与技能。打开一个具名 Logic 工程，在新的 Codex 本地对话里使用 `$logic-pro`。

> $logic-pro 先只读检查当前工程，找出贝斯、主奏和效果返回。为副歌准备一个保留原版的混音方案，告诉我哪些操作需要实际试听。

默认不激活 Logic，不发送全局键鼠事件。工程包写入使用新目录。首次保存、部分导入导出、原生并轨和系统提示仍需交互。**生成项目副本、在 Logic 中载入、验证实际音频、保存工程是四项独立检查。**

原生工程格式未公开。只对受支持的结构写副本，保留原件。使用其他 Logic 版本、复杂工程或不同插件组合时，先读[能力范围与实测记录](docs/原生工程制作.md)。

[制作与交付](docs/原生工程制作.md) · [安装与接口](docs/开发与接口.md) · [参数映射](docs/参数映射.md)
