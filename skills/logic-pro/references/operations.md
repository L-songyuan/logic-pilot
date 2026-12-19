# Logic 操作地图

先明确要改变的声音或演奏。选最直接的接口，现场信息足够时立即做，遇到不适用的控件换路径。地图列的是制作手段。具体可执行动作按本机返回的 read、direct、interactive 区分。这里的工具名省略 logic_ 前缀。

## 快速查找

| 我需要 | 路径 |
| --- | --- |
| 本机所有可用动作 | dictionary operations 给 limit=100。按 query 检索，或给 tool=tracks 等名称读完整输入定义、模式和动作表。nativeEdits 给出全部工程记录操作 |
| 具体插件 | dictionary effects 用 query、offset、limit。给确切名称调 dictionary logic，用 view=surface、editor、smart 找控制名、分组和交叉核验，savedRanges 是独立的工程数值范围。presets 找本机预设，units 列 AU。下一页使用 nextOffset |
| 音色与采样 | synth list、presets、inspectPreset、comparePresets、parameters、bindings，library search、audioUnits。用采样器、乐器模板、Patch、音色库或已有通道实例 |
| 当前窗口与命令 | doctor、state、snapshot、inspect、dialog、screen、find、menu list、commands cached/search。先按语义或中文名称找动作，再查本机绑定与菜单 |
| 同一对象持续操作 | session open 取 @t、@r、@s 短引用。delta 更新、page 翻页、read 批读、preview 与 commit 交替执行，detail 按 ref 和 path 读细项。checkpoint 与 resume 接续，close 释放 |

## 工程、轨道与编排

- 工程设置。project 处理文档与保存，template 找直连起始工程，package 看工程包、媒体与备选。用 master prepare、preview、stage、apply、restorePreview、discard、recover 管理同一路径。workspace 管理持续关联、人工修改、历史和接续。项目设置、同步、调音、节拍器、节拍格式、录音、项目音频格式和资源整合可从设置、资源管理和本机命令发现。
- 速度和拍号。score inspect 查看 tempos、meters、markers，传 bar、beat、subTick 换算绝对 Tick。master preview 可整组更新速度图、拍号图、标记和结束点。按段积分变速图。transport 支持 get、play、stop、tempo、seek、seekTick、locators、range、cycle、countIn、metronome、panel。surface 支持标记前后跳与创建。交互路径有录音、替换、穿入穿出、节拍适配、速度操作、Smart Tempo 与全局轨。
- 轨道。tracks list、select、volume、pan、mute、solo、freeze、protect、power、arm、monitor、stack。batch 合并多路推子、声像和开关。原生记录用 cloneTrack 独立复制通道，可选空白、复制片段与自动化。shareChannel 创建共用通道的编排轨，removeLane 移除共用轨，trackName、order、removeTrack、restoreTrack 管理布局。交互可新建不同种类轨道、复制设置、分组、颜色、图标、隐藏、轨道备选、折叠堆栈与求和堆栈。给轨道起自然中文名。
- 音频与片段。regions 查可见区域、选择与移动。edit 检查可用映射，预览并应用拆分、复制与左右裁剪，保留恢复数据。原生记录可用 addAudio、audioFile、trimAudio、regionName、move、resize、duplicate、split、join、loop、delete、recoverRegion、restoreRegion。交互路径补充交叉淡化、片段增益、移调、微调、倒放、锚点、瞬态、音频编辑器、Flex Time 模式与标记、Flex Pitch 音高漂移和颤音、节拍切片、Take Folder 与合成选段。把原录音和衍生编辑保留在同一工程。
- MIDI。notes capture、compare、previewSync、applySync、previewPatch、applyPatch、rebuild。events 读事件表、插入、删除、设值、试听与小批量序列。大量演奏优先走 score 的 create、replace、append、patch、perform、split、join、merge、restoreNotes。按事件编辑力度、音高、Gate、时值、位置、通道、弯音、程序、控制器、踏板、通道/复音压力。用琴卷、事件表、乐谱、步进音序器或 MIDI Transform 编辑和弦、分解、连奏、复音、量化、力度曲线、摆动、节奏模板、随机与人性化。鼓件与独立表情按音区或通道分开。
- 创作工具。Live Loops 的单元格、场景、启动量化与录入编排，Pattern 的步长、概率、循环方向与子步，Session Players 的和弦、段落、力度、复杂度、加花与跟随，Chord Track、Arrangement、全局调号及速度变化，均可通过已暴露界面或本机命令选用。用实际编排轨和发声链承接交付。

## 混音与插件

1. mixer list 核对轨道、乐器槽、MIDI FX、音频 FX、输入输出、自动化、发送和辅助通道。通道可调 trim、推子、平衡或立体声声像、声像宽度、声像规则、静音、独奏、独奏安全、编组、VCA、输入、输出与监听。注意区分单声道、立体声、双单声道、多输出和环绕格式。
2. 插槽可用以下动作。定位通道与槽位，打开或关闭编辑器，选择插件类别和声道版本，调出或切换预设，初始化、保存、复制、粘贴、比较、复原、替换、移动、重排、删除、临时旁通、侧链选择、参数学习和自动化。已识别的保存工程直接用 insert、replacePlugin、orderPlugin、removePlugin、bypass、repairStereo、restorePlugin、preset、parameters。其余走 mixer options → choose、插件菜单与编辑器或带正确配置的同工程通道。
3. 调参。plugins windows、parameters、snapshot、preview、set、apply；synth snapshot、preview、apply。逐实例查显示值、原值和可写范围，面板开放时能做开关、连续值、枚举、输入框、增减、下拉、步进、拖动、自绘 XY、频点、包络和矩阵路径。关闭编辑器后可用验证过的工程参数、控制台、Smart Controls、学习映射或自动化。详情见[设备与映射](devices.md)。
4. 总线。mix、restoreMix 调基础混音，newReturn、send、removeSend 建辅助通道、发送和并行返回。summingStack 与 unstack 管理求和关系。sidechain 选择可验证键源。可设计发送前后位置、独立声像、共享房间、干湿并联、多级压缩、分频、并行失真、总线闪避、耳返、分组母带与参考直通。用 audit 追踪物理通道、发送、总线、输出和探测信号。
5. 自动化。读 score automation 的地址、节点与摘要，用 automation 替换整条、patchAutomation 局部增删改移、restoreLane 恢复。覆盖音量、静音、声像、发送和有映射的乐器/效果器参数。按音乐动作选择轨道或片段自动化、Read、Touch、Latch、Write、Trim、Relative、快照、平滑、曲率、缩放、复制、反转和重复。需要复杂弧线见[曲线](sound-design.md)。
6. 版本与试听。独奏目标，临时旁通，切换预设或分支配方，等响度比较，恢复优选状态。history list、undo、redo 用实际标题和票据。关键改动后按[验收方法](production.md)检查。

## 其他操作路径

- Live MIDI 的 notes、cc、bend、pressure、program、target、targetRamp、release 用于演奏和试控。mapping 管理可复用分配。surface 覆盖 MCU 状态、握手、银行、选择、通道、时间、标记、乐器编码器、存储与反馈。用当前轨道与数值回读确认结果。
- 当前 MCP 未直接封装的动作，在已有的交互范围内可用菜单、命令搜索、按键绑定、窗口控件、插件自绘界面和手势。menu invoke、commands refresh/invoke、ui 的读写、选取、按下、展开、增减、显示菜单、窗口控制、执行辅助功能动作，options 枚举和选择，key、gesture 的点按、双击、三击、右键、悬停、拖动、滚动与按住。后台制作同时可用受支持的 AX 定向设值、原生工程编辑和控制台。选择当前会话能执行的路径。
- 文件与音频。files 与 transfer 做文件选择、导入导出、首次保存和独立副本。bounce 支持检查、设置和原生并轨。确认定位区、循环、尾音、离线或实时、采样率、位深、格式、归一化与抖动。audio 检查文件、测量和预听。reference、match、listen、hear、mix 用于分析、候选实验、工程回听和交付检查。独立 MIDI、XML、音频与混音文件可在制作中作为交换材料，最终声音回到 Logic。
- 旧工程里已有的 Pilot Bridge、Pilot MIDI、Pilot Rack 及 curve 通过对应旧版接口维护。正式制作直接插入选定音源与效果，进度通过独立协作面板显示。

## 长并轨与素材

- 在已获准的交互流程中用 logic_bounce render 或 logic_files save 提交音频。实时并轨传 allowSound=true。已知长度可给 expectedFrames，deadlineSeconds 默认 3600。收到 bounceId 后用 `logic_bounce status` 查同一任务，允许跨连接继续。accepted、rendering、stable、completed 分别表示已受理、渲染中、文件稳定、最终解码核验通过。超时或结果不明先核对原文件和面板，避免重复提交。
- 用 logic_production storage 传 source，可加 workDir。归档会选取工程所在目录和 workDir 内可验证的外部音频，采样库在工程目录外时把 workDir 指向该库。检查 copies 和 reviewCount。归档用 previewArchive → archive，给目录和最新 expectedDigest，在新目录保存副本并复核 Archive.json。清理插件生成的试听副本用 previewCleanup → cleanup，恢复用 previewRestore → restore。指定 workDir 下的相对 files，恢复时附 quarantine。执行时交回 plan 和 confirm=true。隔离保留数据，占用空间不变。
