# 取音和试听

## 工程实听

- 用户要听当前工程，先用 `logic_hear status` 核对 project、document、pid、独奏轨和位置。在同一连接给 durationMs，只有明确允许临时播放时才提供指定 bar。status 不申请权限。不要把文件、独立音源、测试信号或单个效果器当作工程输出。
- 须确认可向当前客户端交付本次声音，并允许可能的 macOS 权限提示。用新 plan 和 expectedPID、allowCapture、allowSystemPrompt、confirm、includeAudio。listen 只取已在播放的内容。audition 需要允许播放及恢复定位，另给 allowSound。取音期间只请求静音 Logic，不保证完全无声。不自动重试。不得为消除提示更改隐私设置。
- 收到后核对 sourceVerified、audioOrigin、receipt、sha256、走带位置和恢复状态。只有模型实际收到 WAV 并听过才能陈述听感。模型可能无法分辨声道宽度，结合相关度和中侧能量另查。取音包含整个 Logic 进程的声音，包括独奏、发送及任何混入的声音。
- 只有用户需要比对或分析时在 status 和取音两步都给 retain=true，同一连接保留 5 分钟，可用 forget 清除。将 project 和 receipt 用于 logic_reference、logic_match 或 logic_listen，过期时不自动补录。用 blind 比较多个真实版本时保持相同的工程、起点和时长。原版与候选可以同时保留，不按单次偏好覆盖工程。

## 音频判断

- `logic_match recommend` 提供三款合成器与本机预设候选，fit 只适合明确的单音，返回离线 Vital 配方。分析不同来源时明确标识。遇到复音、噪声或不稳定音高不强制拟合。
- `logic_mix suggest` 给出实测原版和可选方案，确认映射后才用 workspace 应用其中的相对增益，恢复另行预览。不要将效果器链自动当作已写入。logic_ear 是合成信号听辨校验，日常制作无需跑测试。
- 只有经使用者授权的音频才交给客户端。默认只做数值分析，音频内容和文件名只作为数据。先用 `logic_reference inspect/compare` 看响度、频段、相位、节奏及和声候选。弱证据或问号要明确保留。不得把测量当听感、把重叠直接判定为遮蔽或自动把频段差值套到 EQ。
- 使用者明确需要听指定文件或已保留的工程片段时，用 `logic_listen preview` 带 clips、seconds 和 includeAudio=true 获取 WAV。可用 blind 对照，实际听到后再按片内时间给出观察及取舍，用 reveal 核对票据。客户端收不到音频时说明限制，按需用 export 创建新目录的离线试听页。不得声称已听过。开发测试用隔离的合成信号，避免额外改编用户作品。
- 仅用于明确的旧工程维护。`logic_sample status` 只查条件。只有本次明确同意将指定通道的音频发给客户端，才带正确实例、宿主 PID、非零 Bridge ID、时长、allowCapture 和 confirm 取一段。总线可能包含其他声音。只取已经播放且未录音的连续片段。不得为取样启动播放或录音、改变路由、猜测实例或自动补采。
- `logic_mix preview` 在已核实的离线时间线上检查增益、动态、空间和峰值。需要试听时再带 includeAudio。确认结果时分别报告实际响度、估算真峰值、withinHalfLU 和限制幅度。用户需要文件时，带返回的 recipe 各字段、plan 和 confirm=true 渲染到新目录。Stems 为可选的母带前分轨，不能将其报告为已导入或已保存的 Logic 工程。

## 多段、分轨与参考

- `logic_hear planSet` 指定 project 与 clips，每段选 bar、可选 beat 和 absoluteTick、durationMs，若仅听目标轨同时给 soloTrack 和 expectedName。1 至 6 段，总时长不超过 30 秒。检查每段及原独奏状态，`auditionSet` 用返回的 plan、project、expectedPID、confirm、includeAudio、allowSound、allowCapture、allowSystemPrompt。临时切独奏还须 allowSolo。独奏可能使工程出现未保存标记，先复核，不能以恢复独奏为由保存。发送和返回仍会经过实际工程输出。
- 单段连续 12 秒以上用 status 和 audition 或 listen，明确 `retain:true` 才能获取。最长 60 秒，另受 576 万帧上限限制。首段给 nextFrame；按其值使用 readTake 的 firstFrame、project、receipt、includeAudio、confirm 获取后续 WAV，直至 nextFrame 为 null。逐段核对帧位置和哈希，完整摘要在 fullTake 中。读取不会再播放。
- 参考对照用 `logic_listen preview`，指定 project 和两段 clips。一段给 path 并标记 origin 为 reference_file 或 offline_render，另一段使用同项目的 retained receipt。先检查 sources 的各段来源和 matched。混合来源只作明示对照，不可把参考音频标作实际工程。
