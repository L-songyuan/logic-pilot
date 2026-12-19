// Use real Codex CLI registration inside an ephemeral home. Never install an
// AU into the user's plug-in folder or touch an existing Codex configuration.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const home = mkdtempSync(join(tmpdir(), "lp-安装 test-"));
const codex = join(home, ".codex");
const env = {
  ...process.env,
  HOME: home,
  CODEX_HOME: codex,
  LOGIC_PILOT_INTERACTIVE: "0",
  LOGIC_PILOT_READ_ONLY: "1",
};
const check = (command, args, ok = true) => {
  const child = spawnSync(command, args, { cwd: root, env, encoding: "utf8", timeout: 40000 });
  assert.equal(child.status === 0, ok, String(child.error || child.stderr || child.stdout).slice(0, 500));
  return child.stdout;
};
const invoke = (script, ...args) => check(process.execPath, ["scripts/" + script + ".mjs", ...args]);
const setup = (...args) => JSON.parse(invoke("setup", ...args));
const component = (...args) => JSON.parse(invoke("component", ...args));
try {
  mkdirSync(codex, { mode: 0o700 });
  const config = join(codex, "config.toml");
  writeFileSync(config, '[mcp_servers.fixture]\ncommand = "/usr/bin/true"\n');
  const base = join(home, "Library/Application Support/Logic Pilot");
  const server = join(base, "server");
  const tool = join(server, "logic-pilot");
  const skill = join(codex, "skills/logic-pro");
  const au = join(home, "Library/Audio/Plug-Ins/Components/Logic Pilot Bridge.component");
  const midi = join(home, "Library/Audio/Plug-Ins/Components/Logic Pilot MIDI.component");
  assert.equal(check(process.execPath, ["-p", 'require("node:os").homedir()']).trim(), home);
  const plan = setup("install", "--dry-run");
  assert.equal(plan.launch, tool);
  assert.equal(plan.skill, skill);
  assert.equal(component("install", "--dry-run").location, au);
  assert.equal(component("install", "--midi", "--dry-run").location, midi);
  assert.ok(!existsSync(server) && !existsSync(au));
  const install = setup("install");
  assert.equal(install.enabled, true);
  const license = readFileSync(join(root, "LICENSE"), "utf8");
  assert.equal(readFileSync(join(server, "LICENSE"), "utf8"), license);
  assert.equal(readFileSync(join(skill, "LICENSE"), "utf8"), license);
  assert.equal(
    readFileSync(join(server, "dist/THIRD-PARTY.txt"), "utf8"),
    readFileSync(join(root, "dist/THIRD-PARTY.txt"), "utf8"),
  );
  const inventory = JSON.parse(check(tool, ["tools"]));
  assert.equal(install.toolCount, inventory.length);
  assert.ok(inventory.find((t) => t.name === "logic_surface"));
  assert.ok(inventory.find((t) => t.name === "logic_master"));
  assert.ok(inventory.find((t) => t.name === "logic_au"));
  assert.ok(inventory.find((t) => t.name === "logic_midi_fx"));
  assert.ok(inventory.find((t) => t.name === "logic_synth"));
  assert.ok(inventory.find((t) => t.name === "logic_vital"));
  assert.ok(inventory.find((t) => t.name === "logic_progress"));
  for (const name of [
    "logic_automation",
    "logic_curve",
    "logic_arrange",
    "logic_sample",
    "logic_listen",
    "logic_reference",
    "logic_mix",
    "logic_edit",
    "logic_mapping",
    "logic_template",
    "logic_workspace",
  ])
    assert.ok(inventory.find((t) => t.name === name));
  assert.ok(inventory.find((t) => t.name === "logic_sync"));
  assert.ok(existsSync(join(skill, "SKILL.md")));
  for (const name of [
    "devices",
    "projects",
    "listening",
    "transcription",
    "iteration",
    "sound-design",
    "effects",
    "instruments",
    "operations",
    "production",
    "banks",
  ]) {
    const doc = readFileSync(join(skill, "references", name + ".md"), "utf8");
    assert.equal(doc, readFileSync(join(root, "skills/logic-pro/references", name + ".md"), "utf8"));
    assert.match(doc, /^# /);
    if (name === "production")
      for (const heading of ["十二阶段", "实际响应", "全曲回听与覆盖", "从参考到交付"])
        assert(doc.includes("# " + heading));
    if (name === "operations")
      for (const heading of ["工程、轨道与编排", "混音与插件", "长并轨与素材"])
        assert(doc.includes("# " + heading));
  }
  for (const name of ["contour.py", "compare.py"]) {
    assert.deepEqual(
      readFileSync(join(skill, "scripts", name)),
      readFileSync(join(root, "skills/logic-pro/scripts", name)),
    );
  }
  assert(!existsSync(join(skill, "scripts", "__pycache__")));
  const originalSkill = readFileSync(join(root, "skills/logic-pro/SKILL.md"), "utf8");
  assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), originalSkill);
  mkdirSync(join(base, "Local"), { mode: 0o700 });
  const privateFile = join(base, "Local/skill.md");
  writeFileSync(privateFile, "private-fixture-only", { mode: 0o600 });
  const previous = setup("install");
  assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), originalSkill + "\nprivate-fixture-only\n");
  assert.equal(readFileSync(join(root, "skills/logic-pro/SKILL.md"), "utf8"), originalSkill);
  assert.ok(existsSync(join(previous.backup, "previous/server/logic-pilot")));
  assert.ok(existsSync(join(previous.backup, "previous/skill/SKILL.md")));
  assert.equal(JSON.parse(check(tool, ["call", "mode", "{}"])).canActivate, false);
  assert.equal(component("install", "--skip-validation").installed, true);
  assert.equal(component("install", "--skip-validation").changed, false);
  assert.equal(component("status").installed, true);
  assert.equal(component("install", "--midi", "--skip-validation").installed, true);
  assert.equal(component("install", "--midi", "--skip-validation").changed, false);
  assert.equal(component("status", "--midi").installed, true);
  for (const plugin of [au, midi]) {
    const resources = join(plugin, "Contents/Resources");
    assert.equal(readFileSync(join(resources, "LogicPilot-LICENSE.txt"), "utf8"), license);
    assert.ok(existsSync(join(resources, "AudioUnitSDK-LICENSE.txt")));
  }
  const mf = component("uninstall", "--midi");
  assert.ok(existsSync(au) && !existsSync(midi) && existsSync(mf.previous));
  const removed = component("uninstall");
  assert.ok(!existsSync(au) && existsSync(removed.previous));
  assert.equal(component("uninstall").changed, false);
  mkdirSync(au);
  const marker = join(au, "unrelated");
  writeFileSync(marker, "keep");
  for (const action of ["install", "uninstall"])
    check(process.execPath, ["scripts/component.mjs", action, "--skip-validation"], false);
  assert.equal(readFileSync(marker, "utf8"), "keep");
  // Introduce a foreign skill at the target. A failed preflight cannot remove it.
  renameSync(skill, join(home, "old-skill"));
  mkdirSync(skill);
  writeFileSync(join(skill, "SKILL.md"), "custom");
  for (const action of ["install", "uninstall"]) check(process.execPath, ["scripts/setup.mjs", action], false);
  assert.ok(existsSync(tool));
  assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), "custom");
  renameSync(skill, join(home, "foreign-skill"));
  renameSync(join(home, "old-skill"), skill);
  // Simulate a failure after deployment, when "codex mcp add" would run.
  // The previous runtime and skill must both return to their original paths.
  const fake = join(home, "fixture-bin");
  mkdirSync(fake);
  writeFileSync(
    join(fake, "codex"),
    '#!/bin/sh\nif [ "$1" = "mcp" ] && [ "$2" = "get" ]; then echo "No MCP server named logic-pilot" >&2; exit 1; fi\necho "mock registration failure" >&2\nexit 33\n',
    { mode: 0o700 },
  );
  const savedPath = env.PATH;
  const custom = join(server, "rollback-marker");
  writeFileSync(custom, "old");
  env.PATH = fake + ":" + savedPath;
  try {
    check(process.execPath, ["scripts/setup.mjs", "install"], false);
  } finally {
    env.PATH = savedPath;
  }
  assert.equal(readFileSync(custom, "utf8"), "old");
  assert.ok(existsSync(join(skill, "SKILL.md")));
  assert.ok(existsSync(tool) && !existsSync(join(base, "setup.lock")));
  assert.equal(setup("uninstall").installed, false);
  assert.ok(!existsSync(tool) && !existsSync(skill));
  assert.match(invoke("setup", "uninstall"), /already removed/);
  const content = readFileSync(config, "utf8");
  assert.ok(content.includes("fixture") && !content.includes("logic-pilot"));
  console.log(
    "Isolated home passed. Real Codex registration, update, backups, rollback, collision checks, optional AU placement, removal and unrelated configuration verified.",
  );
} finally {
  rmSync(home, { recursive: true, force: true });
}
