# 参与 Logic Pilot

[English](#contributing)

## 报告问题

先搜索 [Issues](https://github.com/L-songyuan/logic-pilot/issues)。新问题请写明 Logic Pilot、Logic Pro、macOS 和 Node.js 的版本，使用哪种安装方式，以及最短复现步骤。描述预期结果和实际结果，尤其要说明差异出现在哪一步。

- 当前工程的界面读数
- 新写出的工程副本
- Logic 的实际音频输出
- 保存并重新载入后的状态

请用测试工程、小段 MIDI 或合成信号复现。提交前移除用户名、路径、工程名和录音。涉及安全风险请先看[安全与隐私](SECURITY.md)。

## 本地开发

在装有 Git、Node.js 22.13+ 和支持 C++23 的 Xcode 工具链的 Mac 上，从仓库根目录运行以下命令。首次构建会获取固定版本的 Apple AudioUnitSDK。

```sh
npm ci --ignore-scripts
npm run check
```

只检查 TypeScript 和服务逻辑时可以运行 `npm run typecheck` 和 `npm test`。安装流程改动请在构建后运行 `npm run test:install`，它使用真实 Codex CLI 和临时用户目录。打包用 `npm run package:local`。

请在拉取请求里说明复现方法、改动和验证结果。将模拟测试、独立宿主测试和真实 Logic 工程测试分开记录。涉及工程写入时，注明如何核对目标、处理冲突和恢复。其他测试的前置条件见[构建与复验](docs/开发与接口.md#构建与复验)。

## 第三方许可

- [构建脚本](scripts/bundle.mjs)根据实际打入服务的 JavaScript 依赖生成 `dist/THIRD-PARTY.txt`。发布包和安装后的服务目录均保留这份文件。
- 可选 AU 使用 [Apple AudioUnitSDK](https://github.com/apple/AudioUnitSDK/blob/bd98b31feff57a15989fcfab4cd86dc63382b1ac/LICENSE.txt)，采用 Apache-2.0 许可。每个组件的 `Contents/Resources` 目录分别保留项目和 SDK 的许可及来源声明。
- Logic Pilot 的 [MIT 许可证](LICENSE)适用于本项目代码和文档。请勿将未获分发授权的工程、采样、预设或插件打入发布包。

---

# Contributing

Search [Issues](https://github.com/L-songyuan/logic-pilot/issues) first. Include the Logic Pilot, Logic Pro, macOS and Node.js versions, installation method, steps, expected result and what you observed. Identify the stage where the problem appeared. A live control value, a new project copy, captured audio and the saved project can differ.

Use a small test project, MIDI excerpt or synthetic signal. Remove personal paths, session names and recordings. For sensitive issues, see [Security and privacy](SECURITY.md#security-and-privacy).

## Local development

Use a Mac with Git, Node.js 22.13+ and an Xcode toolchain supporting C++23. Run the commands in the [build section above](#本地开发) from the repository root. The first build fetches a pinned Apple AudioUnitSDK revision.

- Run `npm run typecheck` and `npm test` for TypeScript and service changes.
- After a build, `npm run test:install` uses a real Codex CLI in a temporary home. Use `npm run package:local` to check the archive.
- In a pull request, include the reproduction steps, changes and results. Distinguish simulations, standalone host tests and tests inside Logic. For writes, explain target checks, conflict handling and recovery.

## Third-party licenses

The [bundler](scripts/bundle.mjs) generates `dist/THIRD-PARTY.txt` from the JavaScript dependencies included in the server. Both the distribution and the installed server retain this file.

Optional AUs use the [Apple AudioUnitSDK](https://github.com/apple/AudioUnitSDK/blob/bd98b31feff57a15989fcfab4cd86dc63382b1ac/LICENSE.txt) under Apache-2.0. Each component includes the project license, SDK license and notice in `Contents/Resources`.

The [MIT License](LICENSE) covers Logic Pilot code and documentation. Keep projects, samples, presets and plug-ins out of the distribution unless you have permission to redistribute them.
