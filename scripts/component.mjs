#!/usr/bin/env node
// Explicit, per-user installation only. No restart, cache deletion or administrator privileges.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, cpSync, readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const midi = process.argv.includes("--midi");
const rack = process.argv.includes("--rack");
const executable = rack ? "PilotRack" : midi ? "PilotMIDI" : "PilotBridge";
const subtype = rack ? "PlRk" : midi ? "Plm2" : "Plb2",
  type = rack ? "aumu" : midi ? "aumi" : "aufx";
const name = rack
    ? "Logic Pilot Rack.component"
    : midi
      ? "Logic Pilot MIDI.component"
      : "Logic Pilot Bridge.component",
  source = join(root, "dist", name);
const parent = join(homedir(), "Library/Audio/Plug-Ins/Components"),
  dest = join(parent, name);
const backup = join(homedir(), "Library/Application Support/Logic Pilot/Backups", "audio-unit-" + randomUUID());
const action = process.argv[2],
  dry = process.argv.includes("--dry-run");
function check(condition, why) {
  if (!condition) throw Error(why);
}
function inspect(path) {
  const stat = lstatSync(path);
  check(stat.isDirectory() && !stat.isSymbolicLink(), "Unexpected component path.");
  const info = spawnSync(
    "/usr/bin/plutil",
    ["-convert", "json", "-o", "-", join(path, "Contents/Info.plist")],
    { encoding: "utf8" },
  );
  check(info.status === 0, "Cannot read component identifier.");
  const pl = JSON.parse(info.stdout),
    au = pl.AudioComponents?.[0];
  check(
    pl.CFBundleIdentifier === "local.logicpilot." + executable &&
      pl.CFBundleExecutable === executable &&
      au?.manufacturer === "LPil" &&
      au?.subtype === subtype &&
      au?.type === type,
    "Component name collision. Left unchanged.",
  );
  check(
    spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", path]).status === 0,
    "Invalid component signature.",
  );
  // The host can ship a new editor without changing the DSP binary.
  // Include the signed resource seal and version when comparing installations.
  const hash = createHash("sha256")
    .update(readFileSync(join(path, "Contents/MacOS", executable)))
    .update(readFileSync(join(path, "Contents/Info.plist")));
  const resources = join(path, "Contents/_CodeSignature/CodeResources");
  if (existsSync(resources)) hash.update(readFileSync(resources));
  return hash.digest("hex");
}
function validate() {
  const expected = spawnSync(
    "/usr/bin/plutil",
    ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(dest, "Contents/Info.plist")],
    { encoding: "utf8" },
  ).stdout.trim();
  let report = "";
  for (let i = 0; i < 30; i++) {
    // Registration by the per-user AudioComponent server is asynchronous.
    // Poll its inventory without loading any other installed effect.
    const scan = spawnSync("/usr/bin/auval", ["-l"], {
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (scan.status === 0 && !new RegExp(type + "\\s+" + subtype + "\\s+LPil").test(scan.stdout) && i < 29) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      continue;
    }
    const r = spawnSync("/usr/bin/auval", ["-v", type, subtype, "LPil", "-strict"], {
      encoding: "utf8",
      timeout: 50000,
    });
    report = (r.stdout || "") + (r.stderr || "");
    if (process.argv.includes("--verbose")) process.stderr.write(report);
    if (r.status === 0 && expected && !report.includes("Component Version: " + expected + " ")) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 450);
      continue;
    }
    if (r.status === 0 && report.includes("AU VALIDATION SUCCEEDED"))
      return { valid: true, warnings: report.split("\n").filter((l) => l.includes("WARNING")) };
    if (!/didn't find|cannot get component|could not find/i.test(report)) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  }
  throw Error("AU validation failed. " + report.slice(-450));
}
function main() {
  check(!(midi && rack), "Choose one component at a time.");
  check(
    process.argv
      .slice(3)
      .every((k) => ["--dry-run", "--skip-validation", "--midi", "--rack", "--verbose"].includes(k)),
    "Unexpected component option.",
  );
  check(
    ["install", "uninstall", "validate", "status"].includes(action),
    "Use install, uninstall, validate or status.",
  );
  const found = existsSync(dest);
  const existing = found ? inspect(dest) : null;
  if (action === "status") return { installed: found, location: dest, sha256: existing };
  if (action === "validate") return validate();
  const hash = action === "install" ? inspect(source) : null;
  if (dry || hash === existing)
    return {
      action,
      dry,
      wouldChange: hash !== existing,
      changed: false,
      installed: found,
      location: dest,
      ...(found && !dry && !process.argv.includes("--skip-validation") ? validate() : {}),
    };
  mkdirSync(parent, { recursive: true });
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  const previous = join(backup, name);
  const stage = join(backup, "stage.component");
  let moved = false,
    installed = false;
  try {
    if (hash) {
      cpSync(source, stage, { recursive: true, force: false, errorOnExist: true });
      check(inspect(stage) === hash, "Staged component digest mismatch.");
    }
    if (found) {
      check(inspect(dest) === existing, "Destination changed.");
      renameSync(dest, previous);
      moved = true;
    }
    let result = {};
    if (hash) {
      check(!existsSync(dest), "Component appeared while installing.");
      renameSync(stage, dest);
      installed = true;
      check(inspect(dest) === hash, "Installed component digest mismatch.");
      if (!process.argv.includes("--skip-validation")) result = validate();
    }
    return { action, installed, changed: true, location: dest, ...(moved ? { previous } : {}), ...result };
  } catch (error) {
    if (installed && existsSync(dest) && inspect(dest) === hash)
      renameSync(dest, join(backup, "unvalidated.component"));
    if (moved && !existsSync(dest)) renameSync(previous, dest);
    throw error;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
try {
  console.log(JSON.stringify(main(), null, 2));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
