# 安全与隐私

[English](#security-and-privacy)

## 报告安全问题

请勿在公开 Issue 或拉取请求中粘贴漏洞细节、未脱敏日志、配置文件、工程包或音频。

如果 GitHub 的 [Security 页面](https://github.com/L-songyuan/logic-pilot/security)提供 **Report a vulnerability**，请通过该入口私下提交。若没有此入口，可在 [Issues](https://github.com/L-songyuan/logic-pilot/issues) 只留下“需要安全问题私下联系”的请求，等待维护者提供联系渠道。无需在公开请求中描述问题或附上文件。

私下报告时请提供受影响的版本、必要条件、可复现的最小示例和影响范围。尽量使用独立测试工程和合成信号。

## 本机运行记录

3.3 起默认在 `~/Library/Application Support/Logic Pilot/Diagnostics/` 保存诊断信息。工程路径通过本机密钥转换为代号。时间、操作类型、异常类别和关联代号仍可反映使用习惯。请将其视为私有数据。插件不会自动上传，查询后返回的结果仍可随对话发送给客户端或模型。不要将数据库、密钥或整份历史提交到仓库。

后台模式也会记录调用。只读模式不新增记录，仍可查询已有历史。对敏感任务，可在启动服务前设置 `LOGIC_PILOT_DIAGNOSTICS=0`，当前进程不会读写诊断库。升级和卸载保留已有诊断数据。需要删除时在卸载前使用 `./logic-pilot diagnostics clear --confirm`。此操作不影响用于恢复工程的工作目录日志和检查点。

并轨回执位于 `~/Library/Caches/local.logicpilot/bounces/`，包含本机输出路径和核验状态。素材归档与隔离清单也包含路径。它们用于接续任务，独立于诊断开关。分享归档或日志前请检查清单中的个人信息。

还原度评分读取用户选择的本地参考文件。正式比对经 allowFile 授权临时写入本地 WAV，比较后清理。所选试听片段可经 MCP 发送给模型。主工程最佳恢复点位于同目录的私有工作区。主动导出的报告可含声部名、参考事件位置和听感文字，分享前请自行检查。评分凭据仅在本连接有效。

## 使用自己的工程

- 服务通过标准输入输出连接本地客户端。客户端可以将返回的工程信息、文件路径、图像和音频传给模型。分享前请确认自己有权提供这些内容。
- 后台运行仍允许受支持的写入。需要限制写入时，在服务启动前设置 `LOGIC_PILOT_READ_ONLY=1`。只读模式仍允许读取数据。详见[权限和策略](docs/开发与接口.md#权限和策略)。
- 使用可恢复的工程副本。若看到非预期修改，请暂停任务，保留现场，核对已执行的步骤，再决定是否恢复。不要直接重试部分完成的批次。

---

# Security and privacy

Local diagnostics include timings, tool outcomes and pseudonymous identifiers. Queries may be visible to the client and model. Treat the database as private. Set `LOGIC_PILOT_DIAGNOSTICS=0` before launch to prevent that process from reading or writing diagnostic history. Read-only mode permits queries and skips recording. Use `./logic-pilot diagnostics clear --confirm` before uninstalling to remove retained events. This does not delete project recovery journals or checkpoints.

## Reporting a security issue

Keep vulnerability details, raw logs, configuration files, projects and audio out of public issues and pull requests.

If the [Security tab](https://github.com/L-songyuan/logic-pilot/security) offers **Report a vulnerability**, use it for a private report. Otherwise, open an [issue](https://github.com/L-songyuan/logic-pilot/issues) asking only for a private contact channel. Wait for the maintainer to provide one before sharing details.

In private, include affected versions, prerequisites, a minimal reproduction and the impact. Use a disposable project and synthetic signals where possible.

Bounce receipts under `~/Library/Caches/local.logicpilot/bounces/` include local output paths and verification state. Archive and quarantine manifests also contain paths. These records support resumable work independently of diagnostic settings. Review them before sharing.

Fidelity checks use local reference files. Authorized comparisons use a temporary WAV and remove it after analysis. Selected A/B excerpts may reach the model. The best master recovery point lives in the private project workspace. Exported reports can contain track names, event positions and listening notes. Review before sharing.

## Working with your projects

- The server connects to a local client over standard input and output. The client may pass project data, file paths, images and audio to the model. Share only material you have permission to provide.
- Background mode allows supported edits. To restrict writes, set `LOGIC_PILOT_READ_ONLY=1` before starting the server. Read-only mode still permits data access.
- Work on a recoverable copy. If an unexpected edit occurs, pause the task, preserve the current state and review completed operations before deciding what to restore. Avoid replaying a partially completed batch.
