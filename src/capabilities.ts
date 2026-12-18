import type { Args } from "./catalog.ts";
import { getInventory } from "./policy.ts";
import { native, type Outcome } from "./bridge.ts";
import { allowedStock, bounds, stockNames } from "./score-plugins.ts";
import { editSpec } from "./catalog.ts";

function access(name: string) {
  const internal = Object.keys(stockNames).find((k) => stockNames[k] === name) ?? name;
  const factory = allowedStock.includes(internal);
  return {
    savedFactory: factory,
    storedMapping:
      name === "Alchemy"
        ? "named"
        : factory && Array.from({ length: 1024 }, (_, i) => bounds(internal, i)).some(Boolean)
          ? "indexed"
          : undefined,
  };
}
export async function capabilities(a: Args, signal?: AbortSignal): Promise<Outcome> {
  if (a.action === "operations") {
    const list = await getInventory();
    const q = String(a.query ?? "").toLowerCase();
    const selected = list.filter((t) =>
      a.tool
        ? t.name === a.tool || t.name === "logic_" + a.tool
        : !q || (t.name + " " + t.description + " " + JSON.stringify(t._meta)).toLowerCase().includes(q),
    );
    const offset = Number(a.offset ?? 0);
    const rows = selected.slice(offset, offset + Number(a.limit ?? 24)).map((t) => ({
      tool: t.name,
      ...t._meta["local.logicpilot/mode"],
      ...(a.tool ? { usage: t.description, parameters: t.inputSchema } : {}),
    }));
    return {
      status: "observed",
      tools: rows,
      total: list.length,
      matched: selected.length,
      nextOffset: offset + rows.length < selected.length ? offset + rows.length : undefined,
      nativeEdits:
        !a.tool || ["score", "logic_score", "master", "logic_master"].includes(String(a.tool))
          ? editSpec.properties.op.enum
          : undefined,
      scope:
        "Operations for this installation. Read current instance labels, bounds and mappings at the target. Use tool for the full schema.",
    };
  }
  const result = await native("dictionary", a, signal);
  if (result.status !== "observed") return result;
  if (a.action === "effects" && Array.isArray(result.effects))
    return {
      ...result,
      effects: result.effects.map((t) => ({ ...t, ...access(t.name) })),
      scope:
        "Local resource inventory, including pedals and legacy modules. savedFactory identifies supported factory payloads. For other units discover a mixer menu or existing instance. Read view=surface/editor/smart with logic.",
    };
  if (a.action === "logic") {
    const name = String(a.plugin);
    const internal = Object.keys(stockNames).find((k) => stockNames[k] === name) ?? name;
    const savedRanges = allowedStock.includes(internal)
      ? Array.from({ length: 1024 }, (_, i) => i).flatMap((index) => {
          const limit = bounds(internal, index);
          return limit ? [{ index, min: limit[0], max: limit[1], unit: limit[2] }] : [];
        })
      : [];
    return {
      ...result,
      ...access(name),
      ...(savedRanges.length ? { savedRanges } : {}),
      routes: [
        "logic_score parameters",
        "logic_mixer list",
        "logic_plugins parameters",
        "logic_surface compare",
        "logic_mapping catalog",
      ],
    };
  }
  return result;
}
