import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { descriptors, safe } from "./catalog.ts";
import { native, type Outcome } from "./bridge.ts";

type Classifications = { read: string[]; direct: string[]; interactive: string[] };
function splitActions(tool: Tool, mode: Outcome): Classifications {
  const op = tool.name.slice(6);
  const advertised = (tool.inputSchema.properties?.action as { enum?: string[] } | undefined)?.enum ?? ["call"];
  const direct = (mode.backgroundActions as Record<string, string[]> | undefined)?.[op] ?? [];
  const classes: Classifications = { read: [], direct: [], interactive: [] };
  for (const action of advertised) {
    if (safe(tool.name, { action })) {
      classes.read.push(action);
    } else if (op === "midi" || op === "notes" || direct.includes(action)) {
      classes.direct.push(action);
    } else classes.interactive.push(action);
  }
  return classes;
}
export async function getInventory() {
  const mode = await native("mode", {});
  return descriptors.map((tool) => {
    const groups = splitActions(tool, mode);
    const available = [...groups.read, ...groups.direct];
    const text =
      groups.interactive.length === 0
        ? ""
        : available.length
          ? " Background supports " + available.join(", ") + ". Other actions require interactive mode."
          : " Interactive only. Disabled in the default background server.";
    const sound =
      tool.name === "logic_transport" || tool.name === "logic_live_midi"
        ? " Playback and sounding live messages require explicit allowSound=true."
        : "";
    const metadata = {
      mode: mode.mode ?? "unknown",
      readOnly: process.env.LOGIC_PILOT_READ_ONLY === "1",
      ...groups,
    };
    return {
      ...tool,
      description: (tool.description ?? "") + text + sound,
      _meta: { "local.logicpilot/mode": metadata },
    };
  });
}
