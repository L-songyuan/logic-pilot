import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
export async function connect({
  script = fileURLToPath(new URL("../dist/main.mjs", import.meta.url)),
  env = {},
  cwd = "/",
} = {}) {
  const client = new Client({ name: "logic-pilot-check", version: "1.0.0" }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [script, "--stdio"],
    cwd,
    env: { LOGIC_PILOT_DIAGNOSTICS: "0", ...env },
    stderr: "pipe",
  });
  let log = "";
  transport.stderr?.on("data", (chunk) => {
    log += chunk.toString().slice(0, 1000);
  });
  await client.connect(transport);
  async function call(name, args = {}) {
    const r = await client.callTool({
      name: name.startsWith("logic_") ? name : "logic_" + name,
      arguments: args,
    });
    assert.ok(r.structuredContent, "Missing structured reply " + r.content?.[0]?.text?.slice(0, 250));
    const out = r.structuredContent;
    assert.deepEqual(JSON.parse(r.content[0].text), out);
    return out;
  }
  return { client, transport, call, log: () => log, close: () => client.close() };
}
