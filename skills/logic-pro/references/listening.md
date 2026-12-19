# 取音和试听

## 工程实听

- 对当前工程用 logic_hear status 核对 project、document、pid、独奏和位置。给 durationMs，临时试听给 bar。使用同一连接的计划。
- 在任务允许范围内自主安排播放、取音和对照。用新 plan、expectedPID、allowCapture、allowSystemPrompt、confirm 和 includeAudio。listen 取已有播放，audition 用 allowSound 临时播放并恢复位置。请求静音取音仍可能发声。系统权限提示留给用户。
- 收到后核对 sourceVerified、audioOrigin、receipt、sha256、走带位置和恢复状态。只有模型实际收到 WAV 并听过才能陈述听感。模型可能无法分辨声道宽度，结合相关度和中侧能量另查。取音包含整个 Logic 进程的声音，包括独奏、发送及任何混入的声音。
- 只有用户需要比对或分析时在 status 和取音两步都给 retain=true，同一连接保留 5 分钟，可用 forget 清除。将 project 和 receipt 用于 logic_reference、logic_match 或 logic_listen，过期时不自动补录。用 blind 比较多个真实版本时保持相同的工程、起点和时长。原版与候选可以同时保留，不按单次偏好覆盖工程。

## 低开销分析与来源

- 优先用 `logic_reference` 或 `logic_match` 直接读取本次留存凭据。用户允许取音和本地分析、无需听感时，在 status 和 listen 或 audition 两步都设 `retain=true, localOnly=true`，不传 includeAudio。其余取音、声音和系统提示授权照常。此凭据不能读取音频给模型。
- 本地 Python 分析需要临时文件时，在允许落盘的范围内用同一连接、工程和 receipt 调用 logic_hear localFile，给 allowFile、confirm。核对摘要、帧数和采样率后原地分析，只回传小型结果，完成即 forget。
- 原始参考直接读取原文件。工程里的独奏参考可能仍过发送和母带。分别标明原文件、实际 Logic 进程、插件、系统输出、离线渲染。用户指定系统输出时不得偷偷换来源。盲听须实际听完、选择、揭晓，按票据去重，未判断或未揭晓单列。
- 多段取音只在 planSet 传 reviewDirty。试听中断先查播放、录音、弹窗和恢复位置。保留用户正在控制的部分，按实际状态安排后续。

## 音频判断

- `logic_match recommend` 提供三款合成器与本机预设候选，fit 只适合明确的单音，返回离线 Vital 配方。分析不同来源时明确标识。遇到复音、噪声或不稳定音高不强制拟合。
- `logic_mix suggest` 给出实测原版和可选方案，确认映射后才用 workspace 应用其中的相对增益，恢复另行预览。不要将效果器链自动当作已写入。logic_ear 是合成信号听辨校验，日常制作无需跑测试。
- 用 logic_reference inspect/compare 看响度、频段、相位、节奏及和声候选。弱证据保留疑问。在可比电平下听差异，再决定如何改配器、EQ 与动态。
- 用 logic_listen preview 带 clips、seconds 和 includeAudio 获取 WAV。blind 对照后按片内时间给观察和取舍，用 reveal 核对票据。客户端收不到声音时报告测量结果与待听位置，或生成本地试听页。
- 旧工程的 logic_sample 用 instance、宿主 PID、非零 Bridge ID、时长、allowCapture 与 confirm 读取已在播放的通道，来源是插件所在总线。
- `logic_mix preview` 在已核实的离线时间线上检查增益、动态、空间和峰值。需要试听时再带 includeAudio。确认结果时分别报告实际响度、估算真峰值、withinHalfLU 和限制幅度。用户需要文件时，带返回的 recipe 各字段、plan 和 confirm=true 渲染到新目录。Stems 为可选的母带前分轨，不能将其报告为已导入或已保存的 Logic 工程。

## 多段、分轨与参考

- `logic_hear planSet` 指定 project 与 clips，每段选 bar、可选 beat 和 absoluteTick、durationMs，若仅听目标轨同时给 soloTrack 和 expectedName。1 至 6 段，总时长不超过 30 秒。检查每段及原独奏状态，`auditionSet` 用返回的 plan、project、expectedPID、confirm、includeAudio、allowSound、allowCapture、allowSystemPrompt。临时切独奏还须 allowSolo。独奏可能改变保存指示，恢复后核实现场，制作任务按需要保存。发送和返回仍会经过实际工程输出。
- 单段连续 12 秒以上用 status 和 audition 或 listen，明确 `retain=true` 才能获取。最长 60 秒，另受 576 万帧上限限制。首段给 nextFrame。按其值使用 readTake 的 firstFrame、project、receipt、includeAudio、confirm 获取后续 WAV，直至 nextFrame 为 null。逐段核对帧位置和哈希，完整摘要在 fullTake 中。读取不会再播放。
- 参考对照用 `logic_listen preview`，指定 project 和两段 clips。一段给 path 并标记 origin 为 reference_file 或 offline_render，另一段使用同项目的 retained receipt。先检查 sources 的各段来源和 matched。混合来源只作明示对照，不可把参考音频标作实际工程。

## 全曲回听怎么记

- **音乐段落**　例如全曲有 20 个段落，可按乐句边界逐段记声部、参考位置、实际听到的差异和决定。过门跨录音边界时，另听带前后文的短段。
- **连续录音**　把同一版本全混回录的起点和时长放回时间轴，合并重叠，检查开头到尾音的空隙。五段长录音可以覆盖 20 个段落。录音分块只用于传输，逐段听过的范围另记。
- **验收区间**　每个 `sections` 区间关联一张起点落在区间内的全混回执。这项检查只核对取音起点。若按 20 个段落提交 20 个区间，逐一核对起点，补听缺少凭据的位置。
- **分组**　按实际输出、总线和返回确认听到的成员。标清独奏、真实分组或离线合成。只有单轨录音时，组压缩、侧链和共享混响仍待工程实听。

## 参考对齐与候选复核

仅在复刻、音色匹配、混音或母带对比时展开。选择相同音乐位置，记录各自起点、时长、速度图和来源。做单变量对照，先核对独奏与分组，再判断全混和母带。修改后在授权范围内复听同一区间，保留能回退的版本。

- **先查起播时差。** 重录同一演奏时，用未改动声部的多个清晰起音核对首、中、尾。若各处相差近似固定且相关峰唯一，整段只平移一次，比较共同区间，保留原始与对齐后的结果。若差值逐渐增大，查采样率和速度图。只有个别音抢拍或拖拍时，听声部间的律动再决定是否改 MIDI。
- **等响 A/B 与交付响度分开。** 同一乐句先用固定监听增益补偿两版响度差，交替听起音、层次和空间。撤去补偿后听实际输出，比较段落动态。记录目标 LUFS 和真峰值上限，再列最终全曲实测综合响度、真峰值与限制器动作。目标未定时按音乐需要取舍。逐窗追平 RMS 容易抹掉强弱变化。
- 先核对干声、湿声、发送、返回、总线和输出的实际声道。检查 `logic_score inspect` 的输入输出声道数与 `stereoConflicts`。未暴露的插件或隐藏路由保留未知。比较 M/S 能量、左右相关性、延时、相位和折叠单声道后的低频与主体。避免为了追求侧声道比例而机械加宽。必要时单独核对频段宽度、Haas 延时、微调制与早期反射。
- 通过混响衰减、频段阻尼、回声节奏与闪避曲线区分空间和延音。对遮蔽问题先检查音量与编排，再决定是否用动态 EQ、并行或多频段压缩。母带比较使用短时和综合响度、峰均比、真峰值与瞬态保持情况，软削波、饱和及限制器逐个旁通核对。
- 对已获准在本地分析的两个短文件，可选 [compare.py](../scripts/compare.py)。从技能目录运行 `python3 -B scripts/compare.py "A.wav" "B.wav" --start-a 0 --start-b 0 --seconds 2`。需 NumPy、SciPy、SoundFile。已有缓存时也可把解释器替换为 `uv run --offline --no-project --python 3.12 --with numpy --with scipy --with soundfile python -B`。只有保留凭据时直接使用 MCP。脚本不播放、不输出音频，无法凭文件验证 Logic 来源。
- 两个文件采用相同采样率，单或双声道，每段 0.1–20 秒且 4096–1500000 帧。默认不移动信号。相同演奏的时延排查可加 `--max-lag-ms 25`。正的 `lagSamples` 表示 B 较晚，`appliedShiftSamples` 才是实际对齐量。弱相关、周期性歧义或搜索边界会标为 `alignment=uncertain` 并保留原时序。跨音色时优先用起音对齐。DTW 可辅助定位局部偏差，保留未拉伸的试听对照，避免掩盖节奏错误。
- `a`、`b` 是对齐区间原始电平与声场指标。立体声的 `sideFractionByHz` 按频段给出侧声道能量占比，能量过低时返回空值。多分辨率 STFT 频谱收敛度、对数幅度与 Mel 误差、振幅包络和正向起音误差在整体 RMS 归一化后计算。数值小只说明对应特征更近，不能替代 LUFS 等响试听、真峰值检查或音乐判断。大量候选可在一个本地 Python 进程内复用 `compare(a,b,rate)` 与 `envelope(x,rate)`，传入形如（帧，声道）的浮点数组。按需另查谱余弦、泛音、共振峰和瞬时音高轨迹。
- 复核正常速度、慢放、循环以及分频段、左右、Mid、Side 听感。按主工程流程保存、同路径重载及回读。正式交付先做[响应测试与全曲回查](production.md)。
