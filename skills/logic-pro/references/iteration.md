# 扒谱与忠实重制的自主迭代

## 先让用户选择

仅在新接扒谱或忠实重制任务时使用。原创、风格参考、单独调音色和一般编辑直接按原流程工作。接续已有任务先查进度和当前轮次。

1. 开工前调用 `logic_transcription offer`。扒谱用 `scope=score`，忠实扒带用 `scope=remake`。保留返回的 choiceId。
2. 在对话中询问用户，等用户选择后再开始。可直接问「这次选普通制作，还是自主迭代？普通模式按要求制作并核对。自主迭代会反复对照、修改和复查，重制还会多轮试听，花费的额度和时间会更多。」
3. 在同一连接调用 `logic_progress begin`，给 choiceId、用户选择的 iterationMode、中文 title 和 total。扒谱用 `goal=transcription`，忠实重制用 `goal=remake`。已确认目标工程时带 project。若从离线任务接入工程，再用 begin 给 project、title、total，沿用原任务的范围与选择。普通模式用 `standard`，按[扒谱](transcription.md)或[制作与验收](production.md)完成。仅 `iterative` 进入下列循环。

在用户授权的作品、交付物、播放、取音和文件范围内自主推进，每轮沿用本次选择。用户接手、暂停或调整范围时及时响应。切换工程按[跨工程切换](projects.md#跨工程切换)处理。

## 固定参照，先试最难的乐句

先收起旧稿，从原曲独立标记拍点、进出、和声内声、低音和过门，再对照现有工程。挑一个最难听清的短句试做，保留相邻乐句作复核。可将听辨、演奏、音色、复核分别进行。分工时各自提出证据和替代解释，主控统一操作工程与走带。模型决定配器、奏法、音源和修改顺序。

用 `logic_transcription plan` 固定以下项目。下文未注明工具的动作均属 `logic_transcription`。

- **音符依据**　从 referenceMidi、anchors、anchorPath 三者选一。参考 MIDI 或锚点须独立于候选演奏。anchorPath 指向只含锚点数组的 JSON 文件。单个锚点如 `{"track":"Bass","tick":1920,"pitch":38,"duration":480}`。用 trackMap 一对一映射声部，如 `[{"reference":"Bass","candidate":"midi:2"}]`，MIDI 从第一轨计入指挥轨，工程轨可用 UUID。
- **完整性**　仅当参考覆盖约定范围内的全部声部和起音，才声明 `completeReference=true`。只核了几个落点时给 false。稀疏锚点可定位偏差，未核对的音和声部仍需独立补听。不要从候选稿反向生成标准答案。
- **段落**　sections 按每四分音符 960 Tick 连续排列，起点计入，终点归下一段。每段给唯一 id、fromTick、toTick。重制另给原录音起点 referenceStart 和时长 seconds，单位为秒。两条时间轴都要连续，按工程速度图核对 Tick 和秒数。正式重制从 Tick 0 覆盖到技术验收的末段终点，预留尾音。每段 0.4–60 秒，建议按乐句取 4–16 秒。计划中用 source 指定已保存工程，重制还需 referencePath 指向原曲。纯 MIDI 扒谱省略 source。
- **目标与预算**　按要求设置 target、floor、weights 和 maxRounds、patience、minGain、maxMinutes、maxChecks。尽量给全局复核留足时间。重制交付并轨时保留默认 `requireBounce=true`，仅交工程时可给 false。

### 分数与预算

- pitch、rhythm、voices、timbre、dynamics、bass、space、master、listening 的默认相对权重依次为 15、10、15、20、10、10、10、5、5。纯谱只取前三项。纯谱对完整独立参考默认 strictNotes=true，明确错音、漏音、多音与声部错配须复核。按听感复刻允许改变配器，默认 strictNotes=false。
- 默认总目标 90，段内各项底线 75，置信度至少 0.6，严重程度 70 起需复核。稀疏抽查的置信度上限为 0.55。分数是可核对特征的汇总，听感需要独立判断。只有音频参考时，先独立写出各声部参考事件，保留不确定项，不从候选反抄参考。没有足够证据时明确交接差异。
- 默认最多 8 轮，连续 2 轮没有有效进展就停，minGain 默认 0.5 分。maxMinutes 和 maxChecks 限定时间和检查次数。用户可指定更小预算，额度按实际服务计费，工具没有账户余额。每轮主动做出决定和修改，无需再次征求是否继续。

## 按改动范围试听

用 `route` 给 change 选择复核层级。改音色先听起音到释放，改音符听前后句，改分层听整段，改总线或母带回到全混。按需要扩大范围。

`spot` 用于局部诊断，例如 `{"action":"spot","section":"A","tier":"phrase","offset":0,"seconds":4}`，另带本次候选。offset 是段内偏移秒数。tone、phrase、section、mix 上限依次为 12、30、60、600 秒，窗口须落在计划段内。纯谱用 midiPath 和段内 fromTick、toTick 选择音符范围。工程实听用 project、receipt、allowFile=true，tone 取唯一独奏，section 和 mix 取复位后的全混。离线试音可给 candidatePath 和 candidateStart。局部检查消耗 maxChecks 次数，结果独立于全局评分。选中的声音落实到真实 Logic 工程。

## 一轮只评同一版本

1. **逐段测量**　用 status 查看 round。按计划逐段 `measure`，传 round 和 section。纯谱给候选 midiPath 或使用计划中的已保存工程。重制先保存并复位独奏，按[工程实听](listening.md#工程实听)在同一连接留存相应区间的 Logic 全混。同一次取音可覆盖多个完整段落，边界留少量余量。每段带 project、receipt、allowFile=true、includeAudio=true，取得各长 0.4–6 秒、隐藏来源顺序的等响 A/B。轮内版本发生变化时用 `discard` 加 round、confirm=true 放弃混合证据，再查 status。
2. **实听重制**　每段听完即用 `review`，给返回的 ticket、heard=true、listener=model、rating（0–100）、confidence（0–1）和 observations。at 从本次 A/B 试听窗起点算秒，先写可听差异，提交后核对来源。如 `[{"at":1.4,"dimension":"bass","comment":"B 的低音比 A 早收尾，下一拍前出现空隙"}]`。听辨有歧义时降低置信度，未收到声音时保留待听位置。
3. **决定下一步**　用 `decide` 加 round、confirm=true。扒谱看音高、节奏、声部。重制还看音色、动态、低频、声场、母带和实听。结合最低分位置、严重问题与证据覆盖决定改法。证据不足时先补听或补查。稀疏锚点只提供部分估计，局部进步可继续试。分数反映本次参照与可核实范围，不能换算成原曲还原百分比。
4. **保留与回退**　按回执保留最佳版本、回退或复核。revert 是回退建议，先核对当前编辑与最佳快照。工程需恢复时用 [主工程](projects.md#主工程) 的 bestRecovery.id 走 restorePreview、stage、apply。回读后再展开下一轮。继续时优先选一个能验证的音乐问题，复听原位置并兼查相邻段落。

## 收尾与交接

- 用 status 查当前轮次，history 看历轮趋势，detail 带 round 和 section 查看本轮、最近一轮或最佳轮次的局部问题。在 finish 前用 export 加新目录 directory、confirm=true 导出所需报告。纯谱有最佳 MIDI 时一并写出 Best.mid，便于回退。用户要求提前结束迭代时用 stop 加 confirm=true。
- 纯谱达标后保持候选文件不变，调用 `logic_progress finish`，按约定交付可检查的谱面或 MIDI。重制达标且需音频文件时，从最终保存版本做一次[连续 Logic 并轨](operations.md#长并轨与素材)。确认 completed 后用 delivery，给 project、bounceId、expectedDigest、confirm=true。正式技术验收独立进行，通过 `logic_production certify` 后再 `logic_progress finish`。
- 预算用尽或停滞且尚未达标，保留最佳版本，报告已核对区间、剩余差异和建议下一步。用 `logic_progress` 提交 `{"action":"finish","handoff":true}`，省略 delivery 里程碑。
