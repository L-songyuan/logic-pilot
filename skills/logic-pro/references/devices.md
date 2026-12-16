# 控制台、合成器与音频单元

- 优先使用走带、轨道、片段和混音器专用工具。片段编辑会改变选择。轨道列表仅反映已显示的轨头。设备和轨道隐藏状态可能影响输出。保存用户原先的面板、定位符、选择和参数，临时改动在完成后恢复并核验。
- 虚拟控制台用 `logic_surface status`、`compare`。两者只读。启动端口可能使 Logic 显示设备设置，须先征得同意。有双向反馈且 `linkFresh` 为真才可发送控制。轨道名截断、空白、重复、灯态闪烁、仅有选择提示时，不按序号猜测。使用已确认的轨头引用走 `logic_tracks`。
- 后台保存仅限使用者明确指定的已命名工程。确认单工程、未播放、未录音、无弹窗，先用 `logic_project checkpoint` 核验磁盘备份。带最新 project、session 和 checkpoint 调用 `logic_surface save`。核对文件内容和未保存标记。弹窗、未命名或验证失败时停止，不自动重发、另存或退出。
- 仅用于明确的旧工程维护。`logic_au` 只控制已插入的 Pilot Bridge，列表可能来自其他宿主。以当前 instance 和用户指定的 Bridge ID 确认目标，写入携带 expected、expectedTag、confirm。meter 只抽取正在渲染的电平，不能把停播或过期数据当作静音。参数回读、音频生效和工程已保存需分别核实。
- 仅用于明确的旧工程维护。`logic_midi_fx` 只处理已插入 Pilot MIDI 的通道。注册成功不保证工程已加载。先列实例核对 Bridge ID 和输出连接，用 instance、expected、expectedTag 和 confirm 调整半音或力度比例。仅后续通过的消息受影响。改写原片段要用事件列表。避免把效果器参数变化报告为音符已改写。
- `logic_patch` 可为本机 Alchemy 或 Vital 预设建立不覆盖原件的参数副本。先用 fields 读数值和边界，preview 后确认 export。它不会加载预设。
- 仅用于明确的旧工程维护。`logic_rack` 只控制已经插入的 Pilot Rack 乐器。先 list、read 核对宿主、非零编号和版本。用 logic_vital 的完整 recipe 与 snapshot 预览。只有已确认目标宿主停止、未录音且无演奏时才带 plan 和 confirm 执行。用最新状态预览回退。普通 Vital 插槽不会跟随变化。
- 对已在 IN 名称页的控制台，可以用 instrumentPage 确认两行，再按唯一参数名、显示和新票据 pageStep，最后 endPage。不要自动选层、重连或重发。显示不能证明后续渲染。
- 合成器先查 `logic_synth list`。用 parameters、presets、inspectPreset、comparePresets 核对本机可用内容。Alchemy 和 Retro Synth 的目录编号不能用于直接修改。bindings 为建议映射。真实编辑器须已暴露，先 snapshot 和 preview，确认原值及目标后再 apply，检查结果，恢复前重新预览 restoreChanges。
- `logic_vital` 在独立宿主离线设计新音色。先 render 或 refine，核实 withinTolerance 和削波。仅用户需要时返回 includeAudio。允许保存文件时，传回 recipe 的所有字段和 snapshot，使用 export 创建新目录。生成的预设并未自动加载到 Logic。用户提供 MIDI 时核对 trackIndex、通道和节拍范围。
- 后台撤销或重做先查 `logic_history list`。仅在明确授权的情况下，使用准确标题和有效的单次 ticket。标题不明确时要确认是否允许直接操作最后一步。不得切换到前台补救或自动重试。
- 混音时先查看通道条和插槽。需要修改具体参数时用 `logic_plugins` 获取实际编辑器、`stripName`、`plugin`、`ref` 和当前原始值 `expected`。按显示单位指定目标，频率统一为 Hz、时间为 ms、Q 用空单位。原始数值不能直接当作 dB。用混音器的旁通状态核验，不根据按钮颜色猜测。
- 仅在用户明确允许的交互模式中，专用工具未覆盖时查 `logic_menu`、`logic_options` 和 `logic_inspect`。必要时查当前键盘命令和实际焦点。命令没绑定时，改用菜单、控件或自绘界面的窗口截图。只截取所需的 Logic 窗口。手势坐标是窗口内逻辑点，截图裁剪、缩放后需换算。未确认的路径文本不以快捷键逐字发送。
- `logic_midi` 以 0 起始的四分音符拍表示时间，音高 60 写为 C4。Logic 小节和拍数从 1 开始。导入前核对目标工程、位置、速度图和轨道，导入后检查新增片段。MIDI 端口收到数据不保证写入了目标轨道。无指定路径时优先在“音乐”目录生成可独立打开的文件。
- 文件选择器使用 `logic_files`。并轨时明确区间和格式，避免覆盖。等输出文件稳定后用 `logic_audio` 检查时长、声道、静音、峰值和响度。只有实际收到并听过音频才描述听感。
