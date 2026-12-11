#!/usr/bin/env node
// A minimal MCP client for trying the Guildweaver /mcp endpoint by hand,
// with no dependencies: plain fetch speaking MCP 2026-07-28 (stateless, the
// per-request _meta envelope), or the 2025 initialize handshake with
// --legacy. See docs/combat-lab/MCP.md.
//
//   GUILDWEAVER_TOKEN=gwp_… node scripts/mcp-client.mjs                 list the tools
//   GUILDWEAVER_TOKEN=gwp_… node scripts/mcp-client.mjs call get_mechanics_coverage
//   GUILDWEAVER_TOKEN=gwp_… node scripts/mcp-client.mjs call search_items '{"query":"linen cloth"}'
//
// GUILDWEAVER_MCP_URL defaults to http://localhost:3000/mcp. Add --legacy to
// speak 2025-06-18 (initialize, then the request), --raw to print the whole
// JSON-RPC response.

const MODERN = "2026-07-28";
const LEGACY = "2025-06-18";
const CLIENT = { name: "guildweaver-mcp-client", version: "1.0.0" };

const args = process.argv.slice(2);
const flags = new Set(args.filter((arg) => arg.startsWith("--")));
const [command = "list", toolName, toolArgs = "{}"] = args.filter((arg) => !arg.startsWith("--"));
const url = process.env.GUILDWEAVER_MCP_URL || "http://localhost:3000/mcp";
const token = process.env.GUILDWEAVER_TOKEN || "";
const legacy = flags.has("--legacy");

if (!token) {
  console.error("Set GUILDWEAVER_TOKEN to a personal access token (Account & Privacy → AI assistant access).");
  process.exit(2);
}

let id = 0;
async function rpc(method, params = {}) {
  id += 1;
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` };
  let body = { jsonrpc: "2.0", id, method, params };
  if (!legacy) {
    headers["Mcp-Protocol-Version"] = MODERN;
    headers["Mcp-Method"] = method;
    if (method === "tools/call") headers["Mcp-Name"] = params.name;
    body = { ...body, params: { ...params, _meta: {
      "io.modelcontextprotocol/protocolVersion": MODERN,
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": CLIENT,
    } } };
  } else if (method !== "initialize") {
    headers["Mcp-Protocol-Version"] = LEGACY;
  }
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) {
    const challenge = response.headers.get("www-authenticate");
    throw new Error(`HTTP ${response.status}${challenge ? ` (${challenge})` : ""}: ${text.slice(0, 500)}`);
  }
  // 2025-era answers come as one SSE message; 2026 answers as JSON.
  const payload = /^(event|data):/m.test(text) ? text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("") : text;
  const message = JSON.parse(payload);
  if (message.error) throw new Error(`${message.error.code}: ${message.error.message}`);
  return message.result;
}

async function main() {
  if (legacy) {
    const init = await rpc("initialize", { protocolVersion: LEGACY, capabilities: {}, clientInfo: CLIENT });
    console.error(`Connected to ${init.serverInfo?.name} ${init.serverInfo?.version} (protocol ${init.protocolVersion})`);
  }
  if (command === "list") {
    const { tools } = await rpc("tools/list");
    if (flags.has("--raw")) { console.log(JSON.stringify(tools, null, 2)); return; }
    for (const tool of tools) {
      const hints = tool.annotations?.readOnlyHint ? "read-only" : "writes";
      console.log(`${tool.name.padEnd(24)} ${hints.padEnd(10)} ${tool.title || ""}`);
    }
    return;
  }
  if (command === "call") {
    if (!toolName) throw new Error("usage: mcp-client.mjs call <tool> '<json arguments>'");
    const result = await rpc("tools/call", { name: toolName, arguments: JSON.parse(toolArgs) });
    if (flags.has("--raw")) { console.log(JSON.stringify(result, null, 2)); return; }
    if (result.isError) {
      console.error(result.content?.[0]?.text || "tool error");
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(result.structuredContent ?? result.content, null, 2));
    return;
  }
  throw new Error(`unknown command ${command}: use list or call`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
