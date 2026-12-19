# 完整制作、扒带与正式验收

新接扒谱或忠实重制先按[模式选择](iteration.md#先让用户选择)确认普通制作或自主迭代，再开始任务。自主迭代按[逐轮复核](iteration.md#一轮只评同一版本)确定最佳版本。忠实重制完成约定的并轨检查后再做正式技术验收。原创和风格参考可以直接从节奏、音色或动机开始。用 `logic_production workflow` 取路线，可选 scope 为 production、transcription、remake、tone、mix。合并、并行、回访都可以，每一次选择应服务最终声音。

## 十二阶段

| 阶段 | 做什么、留下什么 | 如何判断与改进 |
| --- | --- | --- |
| 1 plan | 定义范围、可用素材、参考版本、目标听感与主工程。记录交付区间 | 区分完整重制、乐谱、音色、混音与母带。把用户的关键要求写成可核对的目标 |
| 2 reference | 分窗分析全曲，宽窗重叠。记录音频秒、小节、Tick、速度、拍号、弱起、重复和变奏 | 核对首中尾多个拍点。固定偏差改起点，累计漂移改速度图。plan 的参考摘要只是一个窗口 |
| 3 inventory | 建立段落 × 声部表。记录主旋律、和声内声、低音、鼓、点缀、过门、空间和尾音。分清现场演奏、循环和处理产生的重复 | 先标确认、候选和待辨。对相似段落做差，检查加花、转位、反拍、渐入和消失的层 |
| 4 rhythm | 分开底鼓、军鼓、通鼓、镲片和各层，逐击写时间、力度、时长、音高运动。比对 Bass 与 Kick | 以起音和低频连续性复核，听重拍、空拍、拖拍、幽灵音、滚奏及低音释放。保留演奏微差 |
| 5 transcription | 逐声部推断音高、和弦、音值、力度、踏板、弯音、滑音和技法。保存每段预期音符与疑点 | 用[扒谱](transcription.md)排除泛音、回声与交叉声部误判。逐项核对写入前后的事件，多余和丢失的音都要解释 |
| 6 soundDesign | 用[乐器](instruments.md)选合适的发声方式，在主工程先做最难的代表段。可比较预设、真乐器多采样和独立合成 | 比较起音、延音、力度响应、奏法、音区和空间。演奏不对先改奏法，源头不对再选乐器。换源记录 sourceChanged |
| 7 expression | 按音内动作画包络、LFO、波表运动、宏、CC、压力、推弦。跨音符和段落用自动化 | 固定音符比较动态轨迹，再跨音区和不同力度测试。控制点优先放在听得出动作变化的位置。见[声音与曲线](sound-design.md) |
| 8 audition | 同一短段等响度对比真实工程和原文件，验证关键乐器、鼓花、低音与转场 | 一次改一个因素。换音源或主要处理链后复听原段，合意才扩写。局部满意不能代替全曲 |
| 9 arrangement | 沿时间轴填完整张表，记录每段轨道 UUID、起止与预期音符。重复段按实际变化调整，补衔接、弱层、切分和释放 | 对照 MIDI、回读和实听，检查截断、漏段、音区与层次。留出尾音，按需延长工程 |
| 10 mix | 用工程内效果器、辅助通道与输出完成增益、动态、频率、相位、空间、总线和母带。见[效果](effects.md) | 检查真实输入输出声道、干湿平衡和单声道兼容。比较处理前后，保留瞬态和段落强弱。用真实响度和真峰值核实目标 |
| 11 revision | 逐段收听最终保存版本，覆盖开头到尾音。用参考重听关键位置，检查独奏、分组与全混 | 记小节、声部、听感偏差和决定。回到对应阶段重做，最后复听交界与最密集段落。用技术证据支持主观选择 |
| 12 delivery | 主工程保存、响应测试、全曲回查和正式验收。交付可继续编辑的工程、所需文件和仍有差异的小节 | 在当前主工程 certify。需要额外交付包再用 previewDelivery 和 deliver。报告实际完成范围、证据和艺术差异 |

## 执行方法

- 用阶段名作为 `logic_progress update` 的 milestone.stage。可附 method 为 pilot、localScript 或 manual，decision 为 sourceChanged、recheckPassed、recheckNeeded、keep、revise、blocked、handoff。预期和实得事件数分别用 expectedEvents、actualEvents。把完整事件表留在工作目录，跨日留一份简短的段落、声部和待处理问题清单。
- 主工程上用 `logic_master prepare` 保存当前人工与模型编辑。读 inspect 和 audit，先处理静音谱轨、长音频来源、缺件、路由、结束点与明显的声道问题。按音乐需求处理干净原声，刻意干混可给 mixIntent=dry。
- 建议在最终保存版本上连续分批核对独奏，复位后保存并短听全混，确认独奏证据。再按音乐重点逐项做单变量 probe，每次确认 restored=true 并刷新版本和引用。最后从恢复后的工程回听全曲全混。全程沿用同一具名工程和 MCP 连接，摘要取实际回执原值。一个工程只留一个工作草稿。

### 实际响应

`logic_production probe` 是一次可逆实验。用 `source, project, expectedDigest, expectedPID, bar, durationMs` 选择目标和 500–8000 ms 片段，可加 beat 和 absoluteTick。测试会用 Logic 播放并临时取音三次、同路径重载两次。确认当前任务涵盖这些操作时给 `confirm, allowReload, allowCapture, allowSound, allowSystemPrompt` 为 true。运行前让主工程处于已保存、停播、无独奏和无待应用草稿的状态。

edits 只传一次有辨识度的临时改变，可选以下方法。

- MIDI。读 events 的 key，在该窗口内选一个有代表性的音符，传 `{"op":"patch","region":"m24","patches":[{"key":"实际事件键","set":{"pitch":62}}]}`。改到同一音源可演奏的另一个音高。鼓组可改到另一鼓件。
- 插件。读活跃插槽与摘要，传 `{"op":"bypass","track":"目标轨道或 stereo-out","slot":2,"expectedPluginDigest":"当前摘要","enabled":true}`。选择持续起作用且旁通后电平可控的效果器。
- 自动化。读已有曲线，选片段内一处关键节点，传 `{"op":"patchAutomation","track":"轨道 UUID","parameter":"volume","laneDigest":"曲线摘要","nodes":[{"tick":480,"value":-9}]}`。插件或发送按实际地址附加 slot、index、expectedPluginDigest 或 send。

程序比较原始 A、改变 B 和恢复 A 的声道分频包络，返回 delta、drift 和 restored。听感合意由制作人判断。响应不明确时换更清楚的段落或更有辨识度的改动。中断时优先读取 master status、当前版本、草稿、恢复点与停播状态。每次重载后取最新 project 与引用。

固定起播偏差在 ±40 ms 内且存在唯一可靠的共同声部时，对比共同区间，保留 raw、alignment 和对齐后的结果。节奏性重复、弱相关或时差不稳定时使用原始结果，换更清楚的段落复测。实验中断先看 phase、swapped、draftReleased 和 recoveryRequired。已撤下草稿时刷新基准，已换入则按[主工程恢复](projects.md#连续工作与中断恢复)先对账。

### 全曲回听与覆盖

1. 每条主要乐器轨用 MIDI 响应测试，或核对该轨唯一独奏的真实非静音取音。至少一项 MIDI 响应必需，有活动效果和动态自动化时分别测试一个关键实例、一个关键节点。响应和试听证据关联路径、ProjectData、Logic 进程与输出设备。
2. 完成响应测试后回到已保存的完整混音，使用[真实取音](listening.md)的 status → audition 或 planSet → auditionSet，保留同一连接，retain=true 并实际收听 WAV。连续片段按 nextFrame 读完。相邻片段稍有重叠，从 Tick 0 覆盖到最后释放。用 audit 中 listening.gaps 的秒数补听。阶段复核记录只留结果，音频本身受短时保留期限管理。
3. 在 audit、certify 中提交 sections。每段列出 fromTick、toTick、tracks（应发声的音频及乐器轨 UUID）、expectedNotes（该段存储音符起点数）及可选 noteDigest。实际试听后填一张起点在段内的 receipt，result 取 accepted、revise 或 pending。相邻区间连续，尾部按需要留空乐器列表。循环和裁剪的演奏另核对实际回放。顶层 receipt 用本轮仍有效的全混取音。已保留凭据可在需要时分段读回。
4. 用 audioUses 说明音频轨。每项给 track 和 role。reference 是静音对照，alternate 是静音备用，vocal 和 recording 需确认素材使用范围并给 authorized=true，sample 用于独立素材，resample 给 sourceTrack 链接到可编辑的原乐器。优先把可演奏的单音采样装入 Sampler。明确区分录制的人声、实录演奏与外部合成分轨。
5. 读 `nativeReport.issues` 逐项修复。用 `logic_production certify` 加 source、最新 expectedDigest、project、receipt、sections、audioUses、实际 division、confirm=true 复核。目标响度明确时给 targetLUFS 与 ceilingDbTP。通过后用 `logic_progress` 提交 `{"action":"finish"}`，服务再次核验同一任务的主工程。确认 productionAccepted=true 和 completion=certified_master 后报告正式交付。

阶段性交接用 `logic_progress` 提交 `{"action":"finish","handoff":true,"note":"已完成配器，尾奏全混待复听"}`，按实际情况填写 note。省略 milestone，避免同时传入 milestone.stage=delivery。返回 completion=work_session_ended 表示本次工作会话已结束。

### 从参考到交付

- 先听原曲，按段列出主奏、内声、鼓件、低音、转折与尾音。独立标记几个关键起音，用 audit 或 certify 的 referenceNotes 传入，如 `[{"track":"轨道 UUID","tick":1920,"pitch":61,"tolerance":12,"channel":1}]`。每个标记匹配一次存储起音。expectedNotes 与 noteDigest 负责核对写入一致性，另听被遮住的音、漏音、多弹、节奏和音色差异。
- 从无独奏的已保存版本开始。用 planSet 带 retain=true、reviewDirty=true 和唯一 soloTrack、expectedName，按计划 auditionSet 并复原独奏与播放头。连续多批在同一连接完成。controlledSolos 表示复位后待最终核对的数量。保存后从干净工程实听全混，再用 audit 检查 soloPending 与 verify_voice。更换音源、改变路由或无法确认状态时补测相应声部。
- 先用 storage 核对外部采样、使用中的素材和恢复点。文件输出、主工程保存、技术验收、听感与差异分别报告。需要继续完善时在原任务更新进度，留下具体段落和下一步。
