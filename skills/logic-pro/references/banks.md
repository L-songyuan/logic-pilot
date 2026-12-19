# 本机预设库

将已验证的本机音色或立体声效果写入保存的工程。索引、预设和样本留在本机。Logic Pilot 会校验文件、已注册的 AU 标识和工程里的插槽。载入、发声和听感仍需分别验证。

## 建库

在工程包外新建目录。每个预设与 `index.json` 同级，样本留在稳定的绝对路径。键名用 1–64 位英文字母、数字、下划线或短横线。文件名以字母、数字、下划线或短横线开头，后面可加空格和点，最长 160 字符。单个预设上限 8 MiB，索引上限 4 MiB。

| 目标 | 准备与验证 |
| --- | --- |
| Apple AUSampler | 用独立 AU 宿主载入并回读 XML `.aupreset`，核对 `aumu/samp/appl`。每层的每个区都要启用，检查根音、键位、力度和 `waveform` 对应的 `file-references["Sample:编号"]`。支持本机 WAV、AIFF，每文件上限 128 MiB，禁止项目包内引用。记录全部层的采样区总数 `zones`。 |
| Vital | 选普通 Vital 1.6.4 的 `.vital` 文件，核对 `aumu/Vita/Tyte`、三个波表及音量。用独立宿主回读。已有 `recipe` 和 `snapshot` 的生成流程单独使用。 |
| Logic 立体声效果 | 用本机 `.pst`，必须与 2→2 载体的组件编号匹配。优先用已支持的原厂载体。其他效果需在索引行加 `donor`，包含本机 Logic Pro Library.bundle/Patches 下 `.cst` 的绝对 `path`、整文件 SHA-256 `sha` 和对应 v4 UCuA 记录头的字节 `offset`。载体名称和组件编号必须匹配。 |

两个 AU 都要实际完成离线回读与试音，再填写 `readback: true` 和测得的线性绝对峰值 `peak`，范围为 0 到 10，端点除外。多采样音色逐区试音，兼顾力度层和边界。索引只记录制作者声明。没有测量结果时不要编造。

下面用合成的键名和轨道示例建一行 Channel EQ 索引。从本机原厂目录读取默认设置，在当前工作目录创建独立临时目录。脚本只写索引和本机预设副本，打印可放入编辑项的字段。Logic 安装位置不同可设置 `LOGIC_APP`。

```sh
node --input-type=module <<'JS'
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const hash = b => createHash("sha256").update(b).digest("hex")
const app = process.env.LOGIC_APP || "/Applications/Logic Pro.app"
const data = readFileSync(join(app, "Contents/Resources/Plug-In Settings/Channel EQ/#default.pst"))
const root = mkdtempSync(join(process.cwd(), "local-bank-"))
const file = "test-eq.pst", plugin = "Channel EQ", preset = "TestEQ"
const presetDigest = hash(data), bankPath = join(root, "index.json")
const index = JSON.stringify({[preset]: {name: plugin, file, sha: presetDigest}})
writeFileSync(join(root, file), data, {flag: "wx"})
writeFileSync(bankPath, index, {flag: "wx"})
console.log(JSON.stringify({plugin, preset, presetDigest, bankPath, bankDigest: hash(index)}))
JS
```

多行库以同样方式计算每个文件的原始字节摘要，把各行合成一个 JSON 对象。AU 行在 `name`、`file`、`sha` 外加上表对应字段。写完后对整份索引文件重新取 SHA-256，包括换行。可以用 `shasum -a 256` 独立核对。

## 编辑并回读

1. 按[主工程流程](projects.md#主工程)取得 `editSource` 和 `editDigest`。用 `logic_score inspect` 读取编辑源，核对目标轨 UUID、插件 `digest`、声道和自动化。用 `logic_dictionary units` 查 AU 注册标识。
2. 在 `logic_master preview` 的 `edits` 中使用下列形状，替换所有示意值。首行把乐器槽换为采样器，Vital 使用相同操作并换成对应的四个库字段及插件名。第二行在立体声输入处插入效果。替换旧效果时改为 `replacePlugin` 并带当前槽的 `expectedPluginDigest`。原厂合成器的 `op=preset` 另走既有流程。

```json
[
  {"op":"replacePlugin","track":"<轨道 UUID>","slot":1,"expectedPluginDigest":"<原插件摘要>","plugin":"AUSampler","bankPath":"<索引绝对路径>","bankDigest":"<索引摘要>","preset":"TestKeys","presetDigest":"<乐器文件摘要>"},
  {"op":"insert","track":"<轨道 UUID>","slot":2,"plugin":"Channel EQ","bankPath":"<索引绝对路径>","bankDigest":"<索引摘要>","preset":"TestEQ","presetDigest":"<效果文件摘要>"}
]
```

3. 核对预览后在原连接 `stage`。从最新编辑源用 `logic_score inspect` 复核顺序和声道，`logic_score parameters` 加 `track`、`slot` 分页读采样区、Vital 基础参数或效果值。采样区只读。
4. 用 `logic_production audit` 检查缺失与异常。对比 `checkedNotes` 和 `uncoveredNotes`，后者表示在全部采样区都找不到匹配键位及力度的已保存音符数。只统计可读的原始事件，不推算 MIDI FX、转调和循环播放次数。检查外部样本位置后按主工程流程应用，在授权范围内以实际工程输出复核。
