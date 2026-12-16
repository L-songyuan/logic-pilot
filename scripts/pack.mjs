import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  lstatSync,
  copyFileSync,
  chmodSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const product = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const name = "Logic-Pilot-" + product.version + "-macOS-" + process.arch;
const release = join(root, "release");
const tmp = mkdtempSync(join(tmpdir(), "logic-pilot-pack-"));
const stage = join(tmp, name);
const base = [
  "README.md",
  ".gitignore",
  ".prettierrc.json",
  ".swift-format",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "logic-pilot",
  "安装或更新.command",
  "卸载.command",
  ".codex-plugin/plugin.json",
  ".mcp.json",
  "dist/main.mjs",
  "dist/logic-bridge",
  "dist/THIRD-PARTY.txt",
  "docs/操作手册.html",
  "docs/开源调研.md",
  "docs/开发与接口.md",
  "docs/参数映射.md",
  "docs/验收与限制.md",
  "docs/验收数据.json",
  "assets/PilotTargets.js",
  "skills/logic-pro/SKILL.md",
  "skills/logic-pro/agents/openai.yaml",
  "examples/pilot.mid.json",
  "examples/自动化曲线.json",
  "examples/Pilot-Glass.mid",
  "examples/Pilot-Keys-事件重建.mid",
  "examples/Pilot-Targets.mid",
  "examples/Logic-Pilot-实机并轨.wav",
];
for (const folder of ["scripts", "native", "src", "test"]) {
  for (const entry of readdirSync(join(root, folder))) {
    if (entry.startsWith(".") || !/\.(?:ts|swift|mjs|sh|html)$/.test(entry)) continue;
    base.push(folder + "/" + entry);
  }
}
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const run = (file, args, opts = {}) => execFileSync(file, args, { encoding: "utf8", ...opts });
try {
  const header = run(process.execPath, [join(root, "dist/main.mjs"), "--version"]).trim();
  if (header !== product.version) throw Error("Rebuild before packaging.");
  const signature = JSON.parse(readFileSync(join(root, ".codex-plugin/plugin.json")));
  if (signature.version !== product.version) throw Error("Package version mismatch.");
  mkdirSync(stage, { mode: 0o755 });
  const sums = [];
  for (const item of base.sort()) {
    const from = join(root, item),
      to = join(stage, item);
    const info = lstatSync(from);
    if (!info.isFile()) throw Error("Unexpected non-file: " + item);
    if (!/\.(?:wav|mid)$/.test(item) && item !== "dist/logic-bridge") {
      const content = readFileSync(from, "utf8");
      if (/\/Users\/[^/ "'\n]+\//.test(content)) throw Error("Machine-specific path in " + item);
    }
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    chmodSync(to, info.mode & 0o111 ? 0o755 : 0o644);
    sums.push(digest(to) + "  " + item);
  }
  writeFileSync(join(stage, "SHA256SUMS"), sums.join("\n") + "\n");
  run("/usr/bin/codesign", ["--verify", "--strict", join(stage, "dist/logic-bridge")]);
  mkdirSync(release, { recursive: true });
  const out = join(release, name + ".zip");
  const building = join(release, ".staging-" + process.pid + ".zip");
  try {
    run("/usr/bin/ditto", ["-c", "-k", "--keepParent", "--norsrc", "--noextattr", stage, building]);
    const extracted = join(tmp, "check");
    mkdirSync(extracted);
    run("/usr/bin/ditto", ["-x", "-k", building, extracted]);
    const result = join(extracted, name);
    for (const item of base) {
      if (digest(join(stage, item)) !== digest(join(result, item))) throw Error("Archive changed " + item);
    }
    const tools = JSON.parse(run(join(result, "logic-pilot"), ["tools"], { cwd: extracted }));
    run("/usr/bin/codesign", ["--verify", "--strict", join(result, "dist/logic-bridge")]);
    renameSync(building, out);
    const hash = digest(out);
    writeFileSync(out + ".sha256", hash + "  " + name + ".zip\n");
    console.log(
      JSON.stringify(
        {
          file: relative(root, out),
          entries: base.length + 1,
          bytes: lstatSync(out).size,
          sha256: hash,
          tools: tools.length,
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(building, { force: true });
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
