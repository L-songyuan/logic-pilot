# 取音和试听

## 工程实听

- 用户要听当前工程，先用 `logic_hear status` 核对 project、document、pid、独奏轨和位置。在同一连接给 durationMs，只有明确允许临时播放时才提供指定 bar。status 不申请权限。不要把文件、独立音源、测试信号或单个效果器当作工程输出。
- 须确认可向当前客户端交付本次声音，并允许可能的 macOS 权限提示。用新 plan 和 expectedPID、allowCapture、allowSystemPrompt、confirm、includeAudio。listen 只取已在播放的内容。audition 需要允许播放及恢复定位，另给 allowSound。取音期间只请求静音 Logic，不保证完全无声。不自动重试。不得为消除提示更改隐私设置。
- 收到后核对 sourceVerified、audioOrigin、receipt、sha256、走带位置和恢复状态。只有模型实际收到 WAV 并听过才能陈述听感。模型可能无法分辨声道宽度，结合相关度和中侧能量另查。取音包含整个 Logic 进程的声音，包括独奏、发送及任何混入的声音。
- 只有用户需要比对或分析时在 status 和取音两步都给 retain=true，同一连接保留 5 分钟，可用 forget 清除。将 project 和 receipt 用于 logic_reference、logic_match 或 logic_listen，过期时不自动补录。用 blind 比较多个真实版本时保持相同的工程、起点和时长。原版与候选可以同时保留，不按单次偏好覆盖工程。

## 低开销分析与来源

- 优先用 `logic_reference` 或 `logic_match` 直接读取本次留存凭据。用户允许取音和本地分析、无需听感时，在 status 和 listen 或 audition 两步都设 `retain=true, localOnly=true`，不传 includeAudio。其余取音、声音和系统提示授权照常。此凭据不能读取音频给模型。
- 确需本机 Python 且获准临时落盘时，以同一连接、工程和 receipt 调用 `logic_hear localFile`，附 `allowFile=true, confirm=true`。验证 SHA-256、帧数与采样率后在原路径分析，仅回传小型结果。禁止复制、上传或把 Base64 写进命令、日志和提示词。完成即 forget。文件随凭据到期，异常退出时检查受保护的临时目录。
- 原始参考直接读取原文件。工程里的独奏参考可能仍过发送和母带。分别标明原文件、实际 Logic 进程、插件、系统输出、离线渲染。用户指定系统输出时不得偷偷换来源。盲听须实际听完、选择、揭晓，按票据去重，未判断或未揭晓单列。
- 多段取音只在 planSet 传 reviewDirty。长段能拆时优先用短段。需要连续数据时遵守时长限制。出现中断先读取走带状态，确认本任务启动的播放已停止、播放头已恢复。弹窗、录音、外部播放或归属不明时停止写入，报告未确认项，禁止自动重放。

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

## 参考对齐与候选复核

仅在复刻、音色匹配、混音或母带对比时展开。选择相同音乐位置，记录各自起点、时长、速度图和来源。做单变量对照，先核对独奏与分组，再判断全混和母带。修改后在授权范围内复听同一区间，保留能回退的版本。

- 先核对干声、湿声、发送、返回、总线和输出的实际声道。检查 `logic_score inspect` 的输入输出声道数与 `stereoConflicts`。未暴露的插件或隐藏路由保留未知。比较 M/S 能量、左右相关性、延时、相位和折叠单声道后的低频与主体。避免为了追求侧声道比例而机械加宽。必要时单独核对频段宽度、Haas 延时、微调制与早期反射。
- 通过混响衰减、频段阻尼、回声节奏与闪避曲线区分空间和延音。对遮蔽问题先检查音量与编排，再决定是否用动态 EQ、并行或多频段压缩。母带比较使用短时和综合响度、峰均比、真峰值与瞬态保持情况，软削波、饱和及限制器逐个旁通核对。
- 对已获准在本地分析的两个短文件，可选 [compare.py](../scripts/compare.py)。从技能目录运行 `python3 -B scripts/compare.py "A.wav" "B.wav" --start-a 0 --start-b 0 --seconds 2`。需 NumPy、SciPy、SoundFile。已有缓存时也可把解释器替换为 `uv run --offline --no-project --python 3.12 --with numpy --with scipy --with soundfile python -B`。不要求将工程取音另存文件；仅有保留凭据时直接使用 MCP。脚本不播放、不输出音频，无法凭文件验证 Logic 来源。
- 两个文件采用相同采样率，单或双声道，每段 0.1–20 秒且 4096–1500000 帧。默认不移动信号。相同演奏的时延排查可加 `--max-lag-ms 25`。正的 `lagSamples` 表示 B 较晚，`appliedShiftSamples` 才是实际对齐量。弱相关、周期性歧义或搜索边界会标为 `alignment=uncertain` 并保留原时序。跨音色时优先用起音对齐。DTW 可辅助定位局部偏差，保留未拉伸的试听对照，避免掩盖节奏错误。
- `a`、`b` 是对齐区间原始电平与声场指标。立体声的 `sideFractionByHz` 按频段给出侧声道能量占比，能量过低时返回空值。多分辨率 STFT 频谱收敛度、对数幅度与 Mel 误差、振幅包络和正向起音误差在整体 RMS 归一化后计算。数值小只说明对应特征更近，不能替代 LUFS 等响试听、真峰值检查或音乐判断。大量候选可在一个本地 Python 进程内复用 `compare(a,b,rate)` 与 `envelope(x,rate)`，传入形如（帧，声道）的浮点数组。按需另查谱余弦、泛音、共振峰和瞬时音高轨迹。
- 复核正常速度、慢放、循环以及分频段、左右、Mid、Side 听感。最后重新载入与检查保存版本仍需用户相应授权。按实际完成的层级说明 MIDI、音源、自动化、监听及保存状态。
