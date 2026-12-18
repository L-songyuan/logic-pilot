# 设备、实例与映射

## 选择操作路径

- 先取 `logic_dictionary operations` 的动作表，再按目标用 tool 请求一个接口的实际 schema。显示名称、声音参数单位、工程索引和控制台编号各有自己的来源。核对目标实例、通道格式、范围与读数，用音频复核变化。
- 乐器。用 `logic_synth list` 查 Alchemy、Retro Synth 和 Vital。parameters 查参数，presets 找预设，bindings 给候选映射，inspectPreset 与 comparePresets 读本机预设和差异。有编辑器时用 snapshot、preview、apply。安装预设副本可用 `logic_patch fields/preview/export`，实际载入后复查。
- 效果器和 MIDI FX。用 `logic_dictionary effects` 查模块，presets 用 plugin 和 query 过滤。logic 读 surface、editor、smart 视图。优先采用 crossChecked 的名称与标识核对，savedRanges 是工程写入器认识的原值范围。具体实例的实际可写字段从 score parameters 或编辑器取得。大量字段按页取，复杂设备先找目标组。
- 插件编辑器。mixer list 定位通道与槽，plugins windows、parameters、snapshot、preview、apply。用 stripName、plugin、ref、expected 锁定原值，按界面单位给目标。频率用 Hz、时间用 ms、Q 用空单位。按 mixer 旁通状态检查是否真正进入信号链。
- 第三方 AU。dictionary units 查注册 ID、版本和厂商。按任务范围用 probe 在隔离宿主加载目标，核对地址、单位、范围、读写标志、可枚举显示与 catalog。convert 支持 raw、physical 或可往返的 display。对 dB、线性增益、Hz、kHz、秒、毫秒、比率、百分比、BPM 和拍按插件声明换算。正式修改用 Logic 内对应实例。
- 合成实验。logic_vital 用音符或 midiPath 与 trackIndex、通道和拍范围运行 render/refine。复核 withinTolerance、削波与动态变化，export 保存完整 recipe 和 snapshot。把选中的音色加载到普通 Vital，检查同段实听。音色设计见[声音与曲线](sound-design.md)。

## 控制台与后台工作

- 查看 `logic_surface status` 与 compare。端口首次连接可能触发设备设置。按任务范围启动已有配置，用 sync 查询，linkFresh、双向反馈、session、轨道、银行及完整标签一致后调 MCU。长名称或标签截断时用 tracks 引用。可控项包括播放、停止、循环、节拍器、银行、轨道选择、独奏、静音、推子、panStep、instrumentStep 和标记。
- 已在 IN 名称页时 instrumentPage 核对两行 LCD，pageStep 用新票据、参数名和显示值调编码器，endPage 返回名称页。按实际回读更新状态。
- 日常保存首选 master prepare。控制台离线且当前文档已在前台时，服务可以直接调用 Logic 的文件保存命令。底层可用 project checkpoint 后交给 surface save，附当前 project、session、checkpoint、confirm。回读 ProjectData 和保存指示。现有编辑与接手前的未保存内容一起保留。历史操作用 history list 的标题、票据和当前现场核对具体动作。
- MIDI 控制通过 `logic_live_midi` 选择真实端口与通道。演奏、CC、弯音、触后、程序变化、参数渐变与 release 走实时通道。目标学习用 mapping 学习后核实分配。要保留演奏，用实际 MIDI 事件与片段。
- 交互模式按本机菜单、可见控件与快捷键目录补充操作。后台模式优先定向 AX、命令映射、控制台与工程内参数。选区、面板、播放头和独奏临时改变后回到原状态。

## 兼容旧工程

已有 Pilot 组件的工程用实例与非零标记定位。logic_au 读 Bridge 的进度、独立电平与参数，logic_midi_fx 调后续事件的音高或力度，logic_rack 在已有实例中切换或恢复测试音色，logic_curve 维护旧曲线。新制作直接使用 Logic 乐器与普通 AU。
