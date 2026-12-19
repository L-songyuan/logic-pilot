<h1 align="center">Logic Pilot</h1>

<p align="center"><strong>Edit Logic Pro projects with Codex. Take over at any time.</strong></p>

<p align="center">
  <a href="https://github.com/L-songyuan/logic-pilot/releases/latest"><img src="https://img.shields.io/github/v/release/L-songyuan/logic-pilot?label=Release&amp;color=3b82c4" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-414754" alt="macOS on Apple silicon">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-36865b" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://github.com/L-songyuan/logic-pilot/releases/latest"><strong>Download</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/原生工程制作.md">Guide</a> ·
  <a href="README.md">简体中文</a>
</p>

> The bass is fighting the kick in the chorus. In bars 17–24, shorten the bass notes that overlap the next kick. Keep the note starts and velocities intact. Make a copy so I can compare it with the original.

Logic Pilot is a local Model Context Protocol (MCP) server that connects Codex to Logic Pro on your Mac. Codex interprets the musical request. Logic Pilot reads tracks and notes, applies edits in batches and checks the result. Open the new `.logicx` copy and keep editing individual notes in the Piano Roll.

<p align="center">
  <img src="docs/images/progress.png" width="590" alt="Logic Pilot’s native window showing task progress, recent operations and controls to pause or take over">
  <br>
  <sub>Native panel with sample data · <a href="docs/images/tracks.png">See individual tracks</a></sub>
</p>

## Quick start

Use an Apple silicon Mac running macOS 14 or later with Logic Pro, [Node.js 22.13 or later](https://nodejs.org/en/download) and the [Codex CLI](https://developers.openai.com/codex/cli/). Native project writes have been tested on specific **Logic Pro 13.0.1** project structures.

1. Download the file ending in `macOS-arm64.zip` from [Releases](https://github.com/L-songyuan/logic-pilot/releases/latest). Extract it and double-click **安装或更新.command** (Install or Update). This registers the MCP server and installs the `$logic-pro` skill.
2. Open a named, saved test project in Logic. Reading its windows requires macOS [Accessibility permission](https://support.apple.com/guide/mac-help/mh43185/mac). Check which app is requesting access before granting it.
3. Start a new local Codex conversation and paste this prompt.

```text
$logic-pro Inspect this project.
No playback, capture or edits.
List its name, tempo, time signature
and visible tracks. Check for unsaved
changes. Flag anything unreadable.
```

Check the project name and tracks against Logic. **Read-only checks leave the collaboration window closed.** It opens automatically for production tasks, with controls to pause or take over. No extra track or custom Audio Unit is required.

## Transcription and faithful remakes

Starting in 3.5, the assistant asks before a new transcription or faithful remake whether to work normally or iterate. Repeated comparisons, listening and revisions can use substantially more quota and time. Original composition, style references and routine edits keep their existing workflow.

Score work compares pitch and harmony, performance timing and voice coverage. Full remakes add timbre, dynamics, low end, stereo mix, mastering and listening. Verify local changes with short excerpts. A full evaluation uses saved Logic performances, matched listening pairs and independently supplied reference evidence. The agent chooses edits, checks regressions and preserves the best candidate.

An incomplete comparison is marked as such. The result describes agreement with the available evidence. It does not estimate the probability of a perfect reconstruction. See the [iteration guide](skills/logic-pro/references/iteration.md).

## Working in one project

In 3.4 an attached production job can save existing manual edits in the named document, stage changes in a private draft and reload the same path with two recovery points. Use the [production workflow](skills/logic-pro/references/production.md) for real Logic A/B/A response checks and evidence-based delivery. You can watch Logic and follow the progress window while work continues. To switch projects, explicitly approve one switch in chat or specify which projects the agent may switch between during this task. See [the master project guide](docs/原生工程制作.md#同一个主工程) in Chinese.

Use a [local preset bank](skills/logic-pro/references/banks.md) for AUSampler, Vital and stock effects. Check sample dependencies with `logic_production storage`. The service reconciles restored solo auditions against the saved project and checks response trials for a shared timing offset. Long bounces have a persistent job ID and a final decoded frame check.

## From inspection to playback

| Task | Try asking Codex | What to verify |
| --- | --- | --- |
| Compare a reference | Compare my reference with the chorus in this project. Separate audible differences from parts that need a closer listen. | Check the source of each excerpt. Keep reference files, offline renders and Logic output distinct. |
| Edit MIDI | Change the velocities of the last chord in the selected region. Show me the proposed changes and wait for approval. | Supported live edits can be checked in Logic’s Event List. Larger batches can go into a new project copy. |
| Shape a sound | Keep the original and open up the filter on the Vital lead a little in a copy. | Check the instance and writable parameters, compare values and audition the result. |
| Make a mix variant | In a copy, lower the pad’s reverb send by 2 dB. Leave the fader and other sends alone. | Compare routing and parameter values across the two versions. |
| Review actual audio | You may play and capture eight seconds from bar 17 of this project. Stop afterwards and check the playhead position. | Audio-capable clients and models can receive a WAV from the Logic process. Loudness-matched blind comparisons are available. |

**Writing a copy, loading it in Logic, hearing its output and saving changes are separate checks.** Verify which version Logic has open before listening. Process audio can include other sounding tracks and effect returns.

<details>
<summary><strong>How many tokens can two compact calls save?</strong></summary>

A single preview covered four tracks and 128 notes from an existing MIDI file. The compact workflow sent the plan ID and confirmation on commit, avoiding a repeat of the edit payload.

| Mode | Request and response | Median time |
| --- | ---: | ---: |
| 3.0.1 full request | ~3,203 tokens | 92.4 ms |
| 3.1.0 compact response | ~913 tokens | 57.5 ms |

The [3.1.0 benchmark](https://github.com/L-songyuan/logic-pilot/releases/tag/v3.1.0) alternated 12 runs per mode on one Apple silicon Mac. The resulting project data had identical hashes. Token estimates use `o200k_base` and count each request and one copy of each response. Timing excludes MIDI preparation, model inference and listening. Results vary by project.

</details>

## Operating limits

- **Background control.** The default mode leaves Logic in the background and sends no global mouse or keyboard input. It can still change a project. Test on a copy and inspect any completed steps before retrying a partial operation.
- **Compatibility.** Logic’s project format is undocumented. The writer handles recognized structures in new directories. First saves, some imports and exports, native bounces and system prompts still require interaction. Projects can use Alchemy, Retro Synth and ordinary Vital instances directly. Supply the necessary plug-ins and samples separately.
- **Audio and privacy.** The MCP server runs locally. Project details and authorized audio returned to the client may be sent to the model with your conversation. Capturing Logic output requires macOS 14.2 or later and the appropriate system permissions. Use material you have permission to share.

<details>
<summary><strong>Troubleshooting, updates and removal</strong></summary>

From 3.3, ask Codex to inspect `logic_diagnostics` for slow calls, failed actions and recovery evidence across connections. Local diagnostics are enabled by default and retain up to 30,000 events within 30 days. They exclude conversation text, raw arguments, paths, audio, images and MIDI contents. No automatic uploads. Queried results go to the client. Run `./logic-pilot diagnostics status` to check, `./logic-pilot diagnostics disable --confirm` to stop recording and `./logic-pilot diagnostics clear --confirm` to delete history. Use `enable --confirm` to resume.

Open Terminal in the extracted folder to check the MCP registration and local setup. Neither command plays or edits the project.

```sh
codex mcp get logic-pilot --json
./logic-pilot doctor
```

- **No tools in Codex?** Check that the server is enabled, then open a new local conversation. If `accessibility` is `false`, check the permissions of the app that launched the server.
- **Missing tracks?** Check the active project, expose the Tracks area and close any blocking dialogs yourself. Folded or hidden tracks may be absent.
- **Updating or removing?** Run **安装或更新.command** from the new package to update. **卸载.command** removes the MCP registration and skill, keeping projects, backups and separately installed AUs. See [optional components](docs/开发与接口.md#可选组件) for older Bridge, MIDI or Rack setups.

</details>

## Documentation and participation

The detailed guides are in Chinese.

- [Project editing and delivery](docs/原生工程制作.md) · Batch edits, recovery, capture and tested scenarios
- [Installation, development and API](docs/开发与接口.md) · Read-only mode, source builds, tool calls and tests
- [Parameter mapping](docs/参数映射.md) · MIDI CC targets in Logic’s Scripter
- [Report an issue](https://github.com/L-songyuan/logic-pilot/issues) · [Contributing](CONTRIBUTING.md#contributing) · [Security and privacy](SECURITY.md#security-and-privacy)

## License

Logic Pilot is available under the [MIT License](LICENSE). Copyright © 2026 L-songyuan. Dependencies retain their [respective licenses](CONTRIBUTING.md#third-party-licenses). Logic Pro, third-party plug-ins and sound libraries require separate licenses.

Logic Pilot is an independent project and is not affiliated with Apple or OpenAI.
