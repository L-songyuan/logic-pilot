import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { rows } from "./guide-data.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const local = process.argv.includes("--local");
const cache = join(homedir(), "Library/Caches/local.logicpilot/commands-v1.json");
const read = (p) => readFileSync(p, "utf8");
const cli = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, [join(root, "dist/main.mjs"), ...args], {
      encoding: "utf8",
      env: { ...process.env, LOGIC_PILOT_INTERACTIVE: "0", LOGIC_PILOT_DIAGNOSTICS: "0" },
    }),
  );
const all = cli("tools");
const policy = cli("call", "mode");
const version = JSON.parse(read(join(root, "package.json"))).version;
const order =
  "session master production transcription progress dictionary score workspace template edit mapping sync arrange automation snapshot state mode doctor diagnostics project package history transfer files transport tracks regions events notes midi live_midi midi_fx synth patch vital rack surface mixer au curve plugins batch library bounce audio hear sample listen ear reference match mix find menu commands inspect dialog ui options key screen gesture".split(
    " ",
  );
const controls = [...rows]
  .sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
  .map(([key, group, title, desc, example]) => {
    const tool = all.find((t) => t.name === "logic_" + key);
    if (!tool) throw Error("Missing tool: " + key);
    const actions = tool.inputSchema.properties.action?.enum ?? ["call"];
    const scope = tool._meta["local.logicpilot/mode"];
    const split = actions.map((name) => ({
      name,
      type: scope.read.includes(name) ? "read" : scope.direct.includes(name) ? "direct" : "interactive",
    }));
    const offline = policy.offline.includes(key) && key !== "live_midi";
    return {
      key,
      group,
      title,
      desc,
      example,
      actions: split,
      offline,
      fields: Object.keys(tool.inputSchema.properties).filter(
        (k) => !["action", "confirm", "project", "window", "limit", "offset"].includes(k),
      ),
    };
  });
if (controls.length !== all.length || new Set(controls.map((t) => t.key)).size !== all.length)
  throw Error("Guide and server inventory differ.");
const keys = local && existsSync(cache) ? JSON.parse(read(cache)) : null;
const data = {
  version,
  controls,
  keys: keys?.entries?.map(({ name, binding, group, keyOnly }) => ({ name, binding, group, keyOnly })) || [],
  captured: keys?.captured || null,
  source: keys?.source || null,
};
const template = read(join(root, "scripts/guide-template.html"));
const html = template.replace("/*PILOT_DATA*/", () => JSON.stringify(data).replaceAll("<", "\\u003c"));
const dest = join(root, "docs", local ? "本机控制手册.html" : "操作手册.html");
mkdirSync(dirname(dest), { recursive: true });
writeFileSync(dest, html, { mode: local ? 0o600 : 0o644 });
console.log(dest, controls.length + " tools,", data.keys.length + " local bindings/commands");
