#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  lstatSync,
  statSync,
  chmodSync,
  copyFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { skillFiles } from "./skill-files.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const action = process.argv[2],
  dry = process.argv.includes("--dry-run");
const base = join(homedir(), "Library/Application Support/Logic Pilot");
const codexHome = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
const skill = join(codexHome, "skills/logic-pro"),
  runtime = join(base, "server");
const launch = join(runtime, "logic-pilot");
const name = "logic-pilot",
  owner = "local.logicpilot.mcp.v1";
const cfg = join(codexHome, "config.toml");
const stamp = new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 8);
const backup = join(base, "Backups", stamp);
const manifest = ".logic-pilot-owner.json";
// Optional user-owned notes live outside the checkout and the portable
// distribution. Only the installed skill receives them, including on upgrade.
function appendLocalInstructions(staged) {
  const parent = join(base, "Local");
  const file = join(parent, "skill.md");
  if (!existsSync(file)) return;
  const d = lstatSync(parent),
    f = lstatSync(file);
  insist(
    d.isDirectory() &&
      f.isFile() &&
      f.nlink === 1 &&
      f.size <= 32768 &&
      [d, f].every((s) => s.uid === process.getuid() && !(s.mode & 0o077)),
    "Local skill notes must be a private, owned file in a private directory.",
  );
  writeFileSync(join(staged, "SKILL.md"), "\n" + readFileSync(file, "utf8").trim() + "\n", { flag: "a" });
}
const files = ["logic-pilot", "LICENSE", "dist/main.mjs", "dist/logic-bridge", "dist/THIRD-PARTY.txt"];
function insist(ok, why) {
  if (!ok) throw new Error(why);
}
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 30000, ...opts });
  if (r.error) throw r.error;
  return r;
}
function codex(...args) {
  const r = run("codex", args);
  insist(r.status === 0, r.stderr || "Codex CLI returned " + r.status);
  return r.stdout;
}
function registration() {
  const r = run("codex", ["mcp", "get", name, "--json"]);
  if (r.status === 0) return JSON.parse(r.stdout);
  if (/no mcp server named/i.test(r.stderr + r.stdout)) return null;
  throw new Error("Cannot read existing MCP registration. " + r.stderr);
}
function isOurs(dir) {
  if (!existsSync(dir)) return false;
  try {
    return (
      lstatSync(dir).isDirectory() && JSON.parse(readFileSync(join(dir, manifest), "utf8")).owner === owner
    );
  } catch {
    return false;
  }
}
function mkdir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}
function fingerprint(f) {
  return createHash("sha256").update(readFileSync(f)).digest("hex");
}
function own(dir, files) {
  writeFileSync(
    join(dir, manifest),
    JSON.stringify(
      {
        owner,
        version: JSON.parse(readFileSync(join(root, "package.json"))).version,
        files: Object.fromEntries(files.map((p) => [p, fingerprint(join(dir, p))])),
      },
      null,
      2,
    ),
    { mode: 0o600, flag: "wx" },
  );
}
function preflight() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  insist(
    process.platform === "darwin" && (major > 22 || (major === 22 && minor >= 13)),
    "Requires macOS and Node.js 22.13+.",
  );
  insist(action === "install" || action === "uninstall", "Use install or uninstall, optionally --dry-run.");
  insist(!existsSync(base) || lstatSync(base).isDirectory(), "Unexpected Logic Pilot support directory.");
  const config = registration();
  if (config)
    insist(
      config.transport?.type === "stdio" &&
        config.transport.command === launch &&
        (!config.transport.args?.length || JSON.stringify(config.transport.args) === '["--stdio"]'),
      "A different logic-pilot server is already registered. Left unchanged.",
    );
  for (const dir of [runtime, skill])
    insist(!existsSync(dir) || isOurs(dir), "Name collision. Left unchanged: " + dir);
  if (action === "install") {
    for (const f of [...files, ...skillFiles.map((f) => "skills/logic-pro/" + f)]) {
      insist(statSync(join(root, f)).isFile(), "Missing " + f + ". Build from source first.");
    }
    const json = JSON.parse(readFileSync(join(root, "package.json")));
    const ver = run(process.execPath, [join(root, "dist/main.mjs"), "--version"]);
    insist(ver.status === 0 && ver.stdout.trim() === json.version, "MCP server version mismatch.");
    const code = run("/usr/bin/codesign", ["--verify", "--strict", join(root, "dist/logic-bridge")]);
    insist(code.status === 0, "Native bridge signature invalid. Rebuild before installing.");
    const check = run(join(root, "dist/logic-bridge"), [], {
      input: '{"op":"live_midi","args":{"action":"ports"}}',
    });
    insist(
      check.status === 0 && JSON.parse(check.stdout).status === "observed",
      "Cannot run this native bridge. Rebuild for your Mac.",
    );
  }
  return config;
}

function setup() {
  const previous = preflight();
  const plan = { action, dry, server: name, launch, skill, backup };
  if (dry) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  if (action === "uninstall" && !previous && !existsSync(runtime) && !existsSync(skill)) {
    console.log("Logic Pilot is already removed.");
    return;
  }
  mkdir(base);
  const lock = join(base, "setup.lock");
  mkdirSync(lock, { mode: 0o700 });
  const stage = join(base, ".staging-" + stamp);
  const archive = join(backup, "previous");
  const moved = [],
    deployed = [];
  let registered = false,
    removed = false;
  try {
    mkdir(backup);
    mkdir(archive);
    mkdir(dirname(skill));
    if (existsSync(cfg)) {
      copyFileSync(cfg, join(backup, "config.toml.before"));
      chmodSync(join(backup, "config.toml.before"), 0o600);
    }
    if (action === "install") {
      mkdir(stage);
      for (const f of files) {
        const to = join(stage, "server", f);
        mkdir(dirname(to));
        copyFileSync(join(root, f), to);
      }
      for (const f of ["logic-pilot", "dist/logic-bridge"]) chmodSync(join(stage, "server", f), 0o700);
      const ss = join(stage, "skill");
      for (const f of skillFiles) {
        mkdir(dirname(join(ss, f)));
        copyFileSync(join(root, "skills/logic-pro", f), join(ss, f));
      }
      copyFileSync(join(root, "LICENSE"), join(ss, "LICENSE"));
      appendLocalInstructions(ss);
      own(join(stage, "server"), files);
      own(ss, [...skillFiles, "LICENSE"]);
      const check = run(join(stage, "server/logic-pilot"), ["tools"]);
      insist(
        check.status === 0 && JSON.parse(check.stdout).some((x) => x.name === "logic_state"),
        "Staged server failed to load.",
      );
    } else if (previous) {
      codex("mcp", "remove", name);
      removed = true;
    }
    for (const [key, target] of [
      ["server", runtime],
      ["skill", skill],
    ]) {
      if (existsSync(target)) {
        insist(isOurs(target), "Installation changed while updating.");
        const old = join(archive, key);
        renameSync(target, old);
        moved.push([old, target]);
      }
      if (action === "install") {
        renameSync(join(stage, key), target);
        deployed.push(target);
      }
    }
    if (action === "install") {
      if (!previous) {
        codex("mcp", "add", name, "--", launch);
        registered = true;
      }
      const next = registration();
      insist(next?.transport?.command === launch, "Post-install registration mismatch.");
      const check = run(launch, ["tools"]);
      insist(check.status === 0, "Installed CLI failed.");
      const result = {
        ...plan,
        installed: true,
        enabled: next.enabled,
        toolCount: JSON.parse(check.stdout).length,
      };
      console.log(JSON.stringify(result, null, 2));
    } else {
      insist(registration() === null, "Registration still present.");
      console.log(JSON.stringify({ ...plan, installed: false }, null, 2));
    }
  } catch (error) {
    if (registered && registration()?.transport?.command === launch) codex("mcp", "remove", name);
    for (const path of deployed.reverse())
      if (isOurs(path)) renameSync(path, join(backup, "incomplete-" + (path === skill ? "skill" : "server")));
    for (const [saved, path] of moved.reverse()) if (!existsSync(path)) renameSync(saved, path);
    if (removed && !registration()) codex("mcp", "add", name, "--", launch);
    throw error;
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(lock, { recursive: true, force: true });
  }
}
try {
  setup();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
