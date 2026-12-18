# Logic 效果器与控制手册

本表按听觉目的列选项。具体型号、参数名、开关、单位、菜单和可写范围取自本机版本、当前通道格式和实际实例。参阅 [Apple 效果器指南](https://support.apple.com/guide/logicpro/lgcea77399b4/mac)。乐器及 MIDI FX 见[乐器与演奏](instruments.md)。

## 从需求到控件

1. 找处理位置。音源内部、轨道插槽、MIDI FX、分组、并行返回、输出有不同作用。先看单声道/立体声/双单声道/多输出、上游声道、推子前后、侧链、已有自动化。需要独立干湿比时优先保留原轨，发送到全湿返回。
2. 找模块。用 `logic_dictionary effects`、`units` 与 `presets` 搜索本机目录、注册 AU 和预设。读取 `logic_dictionary logic` 的 surface、editor、smart 三个视图，按 query 搜索或按 nextOffset 翻完。目录列出可见参数标签与分组。savedFactory 表示工程写入器有该模块的工厂配置适配。savedRanges 给已验证的工程数值索引和范围。其余通过已有实例、编辑器、控制器分配或菜单选择。踏板、老模块及宿主专属功能按当前界面判断。
3. 改链路。目标为普通轨、辅助返回、堆栈或 stereo-out。用 score inspect 确定 UUID、插槽、通道数、摘要与旁通。master preview 可合并 insert、replacePlugin、orderPlugin、removePlugin、bypass、restorePlugin、parameters、preset、sidechain。软件乐器槽为 1，音频效果从 2 起，MIDI FX 单独编号。实时路径用 mixer、plugins、synth，精确操作见[操作地图](operations.md)。
4. 改参数。打开预设、保存副本、切换型号、比较、恢复默认、复制粘贴设置、链接左右、调数值、拨开关、选模式、改矩阵、拖控制点、画曲线、设侧链、映射 Smart Controls 和 MIDI、写自动化。用插件显示单位，保存值从 score parameters 取得，当前实例从编辑器读取。AU 地址、控制台编号、编辑器 ID 和工程索引各自匹配。用参数摘要和实听验证改变。
5. 做对比。保持可比响度，分别听前后级、干湿、独奏、整组和全混。注意增益、往返延迟、过采样、相位、折叠单声道、混响尾部与旁通电平。选择最合适的组合与顺序。验收用一个清楚可辨且旁通后音量安全的实例。

## 均衡、滤波与频谱运动

| 模块 | 调整动作与听感方向 |
| --- | --- |
| Channel EQ | 逐段开关，低切/高切频率、斜率和共振，低架/高架频率、增益和 Q，四个峰形段的中心、增益和 Q，整体输出增益。开频谱分析，选前后级、分辨率与范围。扫频定位窄峰，宽 Q 调平衡，画截止、峰值和增益运动 |
| Linear Phase EQ | 分段控制同类频率、斜率、增益和 Q，比较并联相位、瞬态前振铃与延迟，再选线性或普通 EQ |
| Match EQ | 分别学习目标与当前频谱，设匹配量、平滑、渐变、低高频作用区间，局部调整曲线与通道链接。参考曲只提供测量依据 |
| Single Band EQ | 选滤波类型，扫中心频率、斜率、增益和 Q。可做自动化扫频与窄带处理 |
| Vintage Console EQ | 输入驱动、高通、低架与中频选点、增减、高架、输出级与电平，比较染色和清晰度 |
| Vintage Graphic EQ、Graphic EQ | 分频段推拉，适合宽带塑形、箱体和鼓总线。调驱动或电平，对照单段与整体增益 |
| Vintage Tube EQ | 比较低频同时提升和衰减，选高频提升点、带宽、衰减及中频段，控制输出级和谐波 |
| AutoFilter | 设低通/带通/高通等类型、截止、共振、斜率、包络跟随、阈值和响应、LFO 波形/速度/同步/深度、失真位置与干湿 |
| EVOC 20 Filterbank | 用频带电平、上下边界、共振、共振峰位移和展宽做元音与机械变形 |
| EVOC 20 TrackOscillator | 跟踪输入音高、选分析与载波源、调整频带、跟踪速度、振荡器、非浊音补偿和调制 |
| Fuzz-Wah | 比较先滤波或先失真，选踏板型号、位置、自动跟随、强度和驱动 |
| Spectral Gate | 调中心与带宽、阈值、强弱频带增益、动态平滑、调制与混合，保留突出部分或提取背景纹理 |

## 动态、瞬态与母带

| 模块 | 调整动作与听感方向 |
| --- | --- |
| Compressor | 比较 Platinum Digital、Studio VCA/FET、Classic VCA、Vintage VCA/FET/Opto。调输入、阈值、比率、Attack、Release、自动释放、Knee、补偿增益与输出。用峰值或 RMS、立体声检测、侧链源与检测滤波及监听，比较并行 Mix、失真与限幅。看增益衰减与节奏回弹 |
| Multipressor | 调三处分频点。逐带独奏、旁通、压缩阈值与比率、扩展阈值与比率、起落、补偿、检测与前瞻。检查跨带瞬态、相位和输出 |
| Noise Gate | 设阈值、衰减、迟滞、Attack、Hold、Release、前瞻。用侧链滤波和监听排除误触发，可做节奏门控 |
| Expander | 阈值、比率、拐点、起落和增益，保留微动态或拉开鼓击与底噪 |
| Enveloper | 起音与释放时间、各自增益、阈值、前瞻和输出。分别处理鼓头和尾部 |
| DeEsser 2 | 选中心与滤波形状、检测模式、阈值、最大衰减、宽带或分频处理和监听。检查咬字与高频残响 |
| Limiter | 输入增益、前瞻、释放、软拐点、输出上限、采样间峰值检测，比较瞬态压扁程度 |
| Adaptive Limiter | 调输入标定、增益、输出上限、模式、前瞻与直流处理。结合真峰值、短时响度和最响片段复听 |
| Surround Compressor | 选通道组与链接、各组动态、低频效果通道和输出平衡，检查各布局的动态一致性 |
| Mastering Assistant | 分析代表性或完整混音，试听不同风格，调均衡幅度、自定义 EQ、响度、宽度及可用的色彩控制，做响度补偿旁通。与手工输出链择优 |

## 延迟、空间与混响

| 模块 | 调整动作与听感方向 |
| --- | --- |
| Delay Designer | 增删或拖动多抽头，编辑时间网格、摆动、音量、声像、移调、滤波、静音和反馈抽头。构造节奏回答 |
| Echo | 时间、重复次数、色彩、干湿，适合简洁的节拍回声 |
| Sample Delay | 以采样或毫秒分别设左右延时，链接或独立调整，做相位补偿、Haas 与单声道核验 |
| Stereo Delay | 左右时值、同步、偏移、通道链接、反馈、交叉反馈、滤波、相位与混合。做 Ping-Pong、宽度或交错节拍 |
| Tape Delay | 同步、时间、摆动、反馈、低高切、磁带色彩、饱和、LFO 与 Flutter、干湿。分开自动化反馈与发送 |
| ChromaVerb | 房型、距离、起音、预延迟、房间尺寸、密度、衰减、阻尼 EQ、早晚反射比例、调制、宽度、输出 EQ、干湿、冻结等。立体声通道核对 2 入 2 出 |
| Space Designer | 选择或合成 IR，调整长度、采样率、起点、反转、预延迟、尺寸、音量/滤波/密度包络、EQ、声道布局及干湿。检查 IR 依赖 |
| EnVerb | 设干声延时、预延迟、起音、衰减、保持、延音、释放、密度、扩散、高切和低频分区，做门混响与反向感 |
| Quantec Room Simulator | 选 QRS 或 Yardstick 模型，调空间、反射、混响时间、分频衰减和声道输出。比较早期空间与乐器纵深 |
| SilverVerb | 预延迟、反射、尺寸、滤波、密度、调制速率、相位与干湿。适合轻量空间 |
| 侧链空间 | 用共享返回接混响或延迟，再用 Compressor 接干声键源，调起落与回弹。也可在发送和返回上做曲线控制 |

## 失真、箱体与复合处理

| 模块 | 调整动作与听感方向 |
| --- | --- |
| Amp Designer | 选组合或独立匹配放大器、箱体和麦克风。调拾音位置、增益、低中高频、临场感、Master、弹簧混响、颤音与输出 |
| Bass Amp Designer | 组合前级、箱体、麦克风，调 DI 比例和路径、增益、压缩、音调、图示或参量均衡与输出。保留低频基音 |
| Pedalboard | 选踏板、重排串联顺序、分支、混合、旁通、宏、导入设置。用分路器和混合器建立干湿并联，逐块检查电平 |
| ChromaGlow | 选择饱和模型、风格与驱动，设置旁通低频、滤波位置和范围、干湿及输出。听基音厚度和高频毛刺 |
| Bitcrusher | Drive、削波电平与模式、位深、降采样、干湿。适合数字颗粒和转场 |
| Clip Distortion | 输入驱动、前置滤波、对称性、削波滤波、干湿和后级高架/输出。分开处理低频与高频失真 |
| Distortion、Distortion II、Overdrive | 推动量、色调、输出。第二型可选失真类型与前级增益。比较软硬度与谐波增长 |
| Phase Distortion | 截止、共振、检测监听、最大调制、强度、相位与混合 |
| Phat FX | 串联并重排多级失真、分频、压缩、低频增强、滤波、调制与输出。设 XY、包络跟随、LFO 和各级干湿 |
| Step FX | 设置步序长度、速度、步值、平滑、循环与调制目标。驱动滤波、门控、失真、延迟和混响 |
| Beat Breaker | 在时间、速度、音量等视图编辑切片、反转、重复、移位、速率和电平，切换模式、同步与干湿 |
| Remix FX | 表演式 XY、滤波、重复、反转、刮擦、停带等动作，可用宿主可见的自动化记录手势 |
| Exciter | 选择开始激励的频率、色彩、谐波量和输入混合，检查齿音与瞬态 |
| SubBass | 高低两组中心、宽度与合成比率，调频带比例和干湿。与真实低音的音高及相位一起复核 |

## 调制、音高与立体声

| 模块 | 调整动作与听感方向 |
| --- | --- |
| Chorus、Retro Chorus、Ensemble | 调速率、强度、深度、干湿。多声合唱再调声部、不同 LFO、随机量与立体声范围 |
| Flanger、Microphaser | 调速率、强度、反馈及可见的混合参数，检查梳状滤波和低频抵消 |
| Modulation Delay | 时间、同步、调制强度、LFO 速率与形状、相位、反馈、左右通道和混合 |
| Phaser | 相移级数、扫频上下界、反馈、LFO、相位与干湿。切换缓慢展宽和明显扫动 |
| Ringshifter | 选环调或频移、振荡器频率、外部侧链、延迟与反馈、包络跟随和 LFO |
| Rotor Cabinet | 选择箱体、转速、快慢切换与加减速、马达、高音反射件和麦克风位置，检查立体声稳定性 |
| Scanner Vibrato、Spreader、Tremolo | 分别控制扫描颤音与合唱、左右延时与调制、振幅深度与对称性。用相位和偏移调节声像运动 |
| Pitch Correction | 调根音、音阶与允许音、响应、容差、音域、检测方式与旁通，保留表情 |
| Pitch Shifter | 半音、音分、移调算法、时序、混合。听瞬态、复音与延迟。Vocal Transformer 调音高、共振峰、机器人效果和混合 |
| Direction Mixer | 设 LR 或 MS 输入、方向、扩散，按版本使用分频控制。核对居中、单声道和旁路 |
| Stereo Spread | 选择低高频界线、上下强度和阶数。检查交替频带展开后的单声道相容 |
| Binaural Post Processing、Surround Panner、Surround Balancer | 调监听格式、定位、角度、距离、通道分配与平衡。空间音频项目另查当前输出格式、对象、渲染器与下混 |

## Pedalboard 单块踏板速查

- 过载与法兹。Candy Fuzz、Happy Face Fuzz 调驱动和电平。Fuzz Machine 加音调。Monster Fuzz 调重失真层次，OctaFuzz 调八度法兹与输出，并核对音头清晰度。Grit 调失真、滤波、音量。Grinder 选 Full/Scoop、磨削、滤波与电平。Hi-Drive 调提升模式。Rawk! Distortion 调 Crunch、色调、电平。Vintage Drive 可加 Fat。Double Dragon 比较 Drive、Squash、Contour、输入、模式与混合。Tube Burner 按可见增益与音调塑形。
- 滤波与动态。Auto-Funk 调截止、灵敏度、滤波类型、扫动方向与音域。Classic Wah 调踏板位置。Modern Wah 加模式与 Q。Squash Compressor 调延音、起音和电平。Graphic EQ 分带平衡。
- 延时与空间。Blue Echo 调时间、重复、同步、色调与电平。Tie Dye Delay 调类型、反馈、色调、混合和输入监听。Tru-Tape Delay 调高低切、磁带污染、抖动与模式。Spring Box 调弹簧风格、时长、音色与干湿。
- 调制。Heavenly Chorus、Retro Chorus 调速率、深度与同步，前者可变反馈、密度和亮度。Flange Factory、Robo Flanger 调速率、手动范围、深度和反馈。Phase Tripper 调速率、深度、反馈。Phaze 2 分别调整两级速率、阶数、上下限和色调。Roto Phase、The Vibe 调类型与强度。Spin Box 调快慢、响应、驱动、箱体。Total Tremolo、Trem-O-Tone 调速率、深度与电平，前者加波形、平滑和速度切换。
- 音高。Dr. Octave 调直达、两层低八度和驱动。Wham 调踏板位置、音程和混合。Roswell Ringer 调类型、粗细频率、反馈与混合。

## 测量、工具与旧工程

- Level Meter 看峰值及平均电平，Loudness Meter 看瞬时、短时、综合响度与响度范围，BPM Counter 辅助速度判断。MultiMeter、Surround MultiMeter 用频谱、声像示波、相关度、峰值、真峰值与响度视图交叉核对。可按实际界面切换量程、保持、重置、声道和测量位置。
- Gain、Multichannel Gain 调增益、平衡、反相、声道互换、单声道及各通道电平。Down Mixer 调下混，I/O 对接外部处理并测延时，Test Oscillator 选择信号、频率和电平，Auto Sampler 对自有乐器设音域、力度层、时长与释放。Loopback、Playback 等资源按宿主可用性处理。
- 旧工程可遇到 AVerb、GoldVerb、PlatinumVerb 的反射与混响，Bass Amp、Guitar Amp Pro 的音箱，DeEsser、Denoiser、Ducker、Silver Compressor、Silver Gate 的检测、滤波与动态，DJ EQ、Fat EQ、Single-Band EQ、Silver EQ 的频段，Grooveshifter 的节奏处理和 Speech Enhancer 的语音增强。先回读旧设置再做替换对照。
- 第三方 AU。用单位类型、厂商、子类型、名称和版本精确匹配。按真实参数树选地址，读最小值、最大值、单位、可读写与显示字符串。通过已加载的 Logic 实例、可用参数映射和自动化完成正式修改。
