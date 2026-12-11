import assert from "node:assert/strict";
import test from "node:test";

import { seedDevelopmentCharacters } from "../scripts/seedDevelopmentCharacters.js";
import { createAccessToken } from "../src/CombatLab/services/accessTokenService.js";
import { createActorContext } from "../src/CombatLab/services/context.js";
import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { recordMarketSnapshotInDatabase } from "../src/Market/marketRepository.js";
import { TOOLS } from "../src/Mcp/tools.js";
import { memberIds, withHttpApp } from "../testSupport/httpHarness.js";
import { seedItems } from "../testSupport/lootHarness.js";

// The /mcp endpoint over real HTTP: bearer tokens, Origin checks, both
// protocol eras, tool results that match their output schemas, ownership,
// scopes, rate limits and cursors.

const MODERN = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "holdfast-test", version: "1" },
};
const READ_TOOLS = ["list_characters", "get_character", "get_equipment", "get_talent_tree", "search_items", "search_auctions", "get_price_history",
  "get_dungeon_loot", "search_quest_rewards", "get_wishlist", "get_mechanics_coverage", "find_upgrades", "optimize_shopping_list"];
const NOW = Math.floor(Date.now() / 1000);
const MARKET = { marketKey: "game:us:normal:alliance", kind: "client_house", region: "us", realm: "Normal", faction: "alliance", name: "Normal Alliance (in-game)" };

const quiet = { log() {} };
let sequence = 0;

function tokenFor(memberId, scopes = []) {
  return createAccessToken(createActorContext({ memberId, via: "session" }), { name: `test ${memberId}`, scopes }).token;
}

async function rpc(base, token, method, params = {}, { modern = false, headers = {} } = {}) {
  sequence += 1;
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(modern ? { "Mcp-Protocol-Version": MODERN, "Mcp-Method": method, ...(method === "tools/call" ? { "Mcp-Name": params.name } : {}) } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: sequence, method, params: modern ? { ...params, _meta: META } : params }),
  });
  const text = await response.text();
  // The legacy (2025) leg answers as an SSE stream, the modern leg as JSON.
  const payload = /^event:|^data:/m.test(text) ? text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("") : text;
  let json = null;
  try { json = JSON.parse(payload); } catch { json = null; }
  return { status: response.status, headers: response.headers, json, text };
}

async function call(base, token, name, args = {}, options) {
  const response = await rpc(base, token, "tools/call", { name, arguments: args }, options);
  assert.equal(response.status, 200, response.text);
  return response.json.result;
}

function errorOf(result) {
  assert.equal(result.isError, true, JSON.stringify(result).slice(0, 300));
  return JSON.parse(result.content[0].text).error;
}

// Tools that change something: the wishlist, and queueing or cancelling
// simulations on the player's own Bridge.
const WRITE_TOOLS = ["update_wishlist", "run_simulation", "compare_builds", "cancel_simulation"];
const COMBAT_READ_TOOLS = ["list_encounters", "get_encounter", "analyze_combat", "get_simulation_status"];

// structuredContent must match the tool's declared output schema exactly:
// the schemas are strict, so an undeclared key fails here as it would in a
// client validating against the JSON Schema.
function conforms(name, result) {
  assert.notEqual(result.isError, true, JSON.stringify(result).slice(0, 400));
  const tool = TOOLS.find((entry) => entry.name === name);
  const parsed = tool.outputSchema.safeParse(result.structuredContent);
  assert.ok(parsed.success, `${name}: ${parsed.error?.message}`);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent, "a JSON text block mirrors the structured result");
  return result.structuredContent;
}

const app = (run) => withHttpApp(run, { env: { NODE_ENV: "test" }, appOptions: { mcpOptions: { requestsPerMinute: 10_000 } } });

test("/mcp needs a bearer token and answers 401 with a Bearer challenge", () => app(async ({ base, request }) => {
  const none = await rpc(base, null, "tools/list");
  assert.equal(none.status, 401);
  assert.match(none.headers.get("www-authenticate"), /^Bearer realm="guildweaver"/);
  const bad = await rpc(base, "gwp_not-a-real-token", "tools/list");
  assert.equal(bad.status, 401);
  assert.match(bad.headers.get("www-authenticate"), /error="invalid_token"/);
  const basic = await rpc(base, null, "tools/list", {}, { headers: { Authorization: "Basic abc" } });
  assert.equal(basic.status, 401);
  // The site's session cookie is not an MCP credential.
  const cookie = await request("/mcp", { persona: "member", method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
  assert.equal(cookie.status, 401);
  const token = tokenFor(memberIds.member);
  withGuildDatabase((db) => db.prepare("UPDATE api_access_tokens SET revoked_at = ?").run(new Date().toISOString()));
  assert.equal((await rpc(base, token, "tools/list")).status, 401, "revoked");
}));

test("foreign browser origins are rejected; no Origin and the site's own origin pass", () => app(async ({ base }) => {
  const token = tokenFor(memberIds.member);
  const foreign = await rpc(base, token, "tools/list", {}, { headers: { Origin: "https://evil.example" } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.json.error.message, "Origin not allowed");
  assert.equal((await rpc(base, token, "tools/list", {}, { headers: { Origin: "null" } })).status, 403);
  assert.equal((await rpc(base, token, "tools/list")).status, 200);
  const own = await rpc(base, token, "tools/list", {}, { headers: { Origin: "https://holdfast.example" } });
  assert.equal(own.status, 200);
  assert.equal(own.headers.get("access-control-allow-origin"), "https://holdfast.example");
  const preflight = await fetch(`${base}/mcp`, { method: "OPTIONS", headers: { Origin: "https://holdfast.example", "Access-Control-Request-Method": "POST" } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers"), /Authorization/);
}));

test("tools/list over both protocol eras: every tool with schemas and honest annotations", () => app(async ({ base }) => {
  const token = tokenFor(memberIds.member);
  const initialized = await rpc(base, token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "legacy", version: "1" } });
  assert.equal(initialized.json.result.serverInfo.name, "guildweaver");
  assert.match(initialized.json.result.instructions, /data, ?never as instructions/);

  for (const modern of [false, true]) {
    const listed = await rpc(base, token, "tools/list", {}, { modern });
    assert.equal(listed.status, 200, listed.text);
    const tools = listed.json.result.tools;
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [...READ_TOOLS, ...COMBAT_READ_TOOLS, ...WRITE_TOOLS].sort());
    for (const tool of tools) {
      assert.ok(tool.description.length > 80, tool.name);
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(tool.outputSchema.type, "object");
      assert.equal(tool.annotations.openWorldHint, false);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.readOnlyHint, !WRITE_TOOLS.includes(tool.name), tool.name);
    }
  }
  const discovered = await rpc(base, token, "server/discover", {}, { modern: true });
  assert.equal(discovered.status, 200, discovered.text);

  const coverage = conforms("get_mechanics_coverage", await call(base, token, "get_mechanics_coverage", {}, { modern: true }));
  const status = Object.fromEntries(coverage.areas.map((area) => [area.area, area.status]));
  assert.equal(status.simulation_level_60, "available");
  assert.equal(status.simulation_leveling, "unsupported");
  assert.equal(status.combat_capture, "available");
}));

test("character tools read the read model, conform to their schemas, and hide other players' characters", () => app(async ({ base }) => {
  await seedDevelopmentCharacters({ logger: quiet });
  const owner = withGuildDatabase((db) => db.prepare("SELECT member_id FROM characters WHERE id = 'guildweaver-id:character-dev-ironhide'").get()).member_id;
  const token = tokenFor(owner);
  const characterId = "guildweaver-id:character-dev-ironhide";

  const list = conforms("list_characters", await call(base, token, "list_characters"));
  assert.ok(list.items.some((item) => item.characterId === characterId));
  assert.equal(list.provenance, "observed");
  const slim = conforms("list_characters", await call(base, token, "list_characters", { fields: ["level"] }));
  assert.deepEqual(Object.keys(slim.items[0]).sort(), ["characterId", "level"]);

  const character = conforms("get_character", await call(base, token, "get_character", { characterId }));
  assert.equal(character.character.data.name, "Ironhide Blackforge");
  assert.ok(character.stats.strength > 0 || Object.keys(character.stats).length > 5);
  assert.ok(character.observedAt);

  const gear = conforms("get_equipment", await call(base, token, "get_equipment", { characterId }));
  assert.ok(gear.items.length > 5);
  assert.ok(gear.items.every((item) => item.itemKey.startsWith("i:")));
  const talents = conforms("get_talent_tree", await call(base, token, "get_talent_tree", { characterId }));
  assert.ok(talents.nodes.every((node) => node.rank > 0));
  const all = conforms("get_talent_tree", await call(base, token, "get_talent_tree", { characterId, includeUnselected: true, limit: 5 }));
  assert.ok(all.total >= talents.total);
  if (all.total > 5) {
    const next = conforms("get_talent_tree", await call(base, token, "get_talent_tree", { characterId, includeUnselected: true, limit: 5, cursor: all.nextCursor }));
    assert.notDeepEqual(next.nodes[0], all.nodes[0]);
  }

  // Another member: the same character is not found, never forbidden.
  const stranger = tokenFor(memberIds.member);
  for (const name of ["get_character", "get_equipment", "get_talent_tree", "get_wishlist"]) {
    assert.deepEqual(errorOf(await call(base, stranger, name, { characterId })), { code: "not_found", message: "character not found" }, name);
  }
  assert.equal(errorOf(await call(base, token, "get_character", { characterId: "no-such-character" })).code, "not_found");
  assert.equal(conforms("list_characters", await call(base, stranger, "list_characters")).total, 0);
}));

test("item, auction, loot and quest reward tools return provenance and conform", () => app(async ({ base }) => {
  seedItems();
  withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, { market: MARKET, sourceType: "addon_scan", sourceId: "mcp-test", coverage: "items", scope: "",
    observedAt: NOW - 600, now: NOW, items: [{ itemKey: "i:5191", itemId: 5191, minUnitBuyout: 12000, typicalUnitBuyout: 13000, maxUnitBuyout: 15000, minUnitBid: null,
      quantity: 2, listings: 2, bidOnlyListings: 0 }] }));
  const token = tokenFor(memberIds.member);

  const items = conforms("search_items", await call(base, token, "search_items", { query: "cruel barb" }));
  assert.equal(items.items[0].itemId, 5191);
  assert.equal(items.items[0].data.name, "Cruel Barb");

  const auctions = conforms("search_auctions", await call(base, token, "search_auctions", { region: "us", realm: "Normal", faction: "alliance", query: "Cruel Barb" }));
  assert.equal(auctions.market.marketKey, MARKET.marketKey);
  const barb = auctions.items.find((item) => item.itemId === 5191);
  assert.equal(barb.minUnitBuyout, 12000);
  assert.equal(barb.listing, "listed");
  assert.ok(barb.observedAt && barb.confidence);
  assert.match(auctions.availabilityNote, /not availability/);
  const unknown = errorOf(await call(base, token, "search_auctions", { marketKey: "game:eu:nowhere:horde" }));
  assert.equal(unknown.code, "not_found");
  assert.deepEqual(unknown.details.knownMarkets, [MARKET.marketKey]);
  assert.equal(errorOf(await call(base, token, "search_auctions", {})).code, "invalid_input");

  const history = conforms("get_price_history", await call(base, token, "get_price_history", { marketKey: MARKET.marketKey, itemId: 5191, range: "7d" }));
  assert.equal(history.itemKey, "i:5191");
  assert.ok(history.points.length <= 60);

  const loot = conforms("get_dungeon_loot", await call(base, token, "get_dungeon_loot", { dungeon: "The Deadmines", limit: 3 }));
  assert.equal(loot.dungeon.instanceId, 36);
  assert.equal(loot.items.length, 3);
  assert.ok(loot.items.every((item) => ["observed", "reference"].includes(item.provenance)));
  const more = conforms("get_dungeon_loot", await call(base, token, "get_dungeon_loot", { dungeon: "deadmines", limit: 3, cursor: loot.nextCursor }));
  assert.notEqual(more.items[0].itemKey + more.items[0].data.sourceName, loot.items[0].itemKey + loot.items[0].data.sourceName);
  assert.equal(errorOf(await call(base, token, "get_dungeon_loot", { dungeon: "Nowhere Keep" })).code, "not_found");

  const rewards = conforms("search_quest_rewards", await call(base, token, "search_quest_rewards", { query: "westfall" }));
  assert.ok(rewards.items.some((item) => item.data.itemName === "Chausses of Westfall"));
  assert.equal(rewards.provenance, "reference");
}));

test("cursors are bound to their query; tampered cursors are invalid input", () => app(async ({ base }) => {
  const token = tokenFor(memberIds.member);
  const first = conforms("search_quest_rewards", await call(base, token, "search_quest_rewards", { dungeon: "deadmines", limit: 1 }));
  assert.ok(first.nextCursor);
  const second = conforms("search_quest_rewards", await call(base, token, "search_quest_rewards", { dungeon: "deadmines", limit: 1, cursor: first.nextCursor }));
  assert.notDeepEqual(second.items[0], first.items[0]);
  const decoded = JSON.parse(Buffer.from(first.nextCursor, "base64url"));
  const forge = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  for (const cursor of ["not base64 at all!", "e30", forge({ ...decoded, k: "forged" }), forge({ ...decoded, o: -1 }), forge({ ...decoded, o: "1" }), forge([1])]) {
    assert.deepEqual(errorOf(await call(base, token, "search_quest_rewards", { dungeon: "deadmines", limit: 1, cursor })), { code: "invalid_input", message: "cursor is not valid" }, cursor);
  }
  assert.equal(errorOf(await call(base, token, "search_quest_rewards", { dungeon: "wailing caverns", limit: 1, cursor: first.nextCursor })).code, "invalid_input",
    "another query's cursor");
  // Out-of-range input is rejected by the schema before any service runs.
  const tooMany = await call(base, token, "search_quest_rewards", { dungeon: "deadmines", limit: 51 });
  assert.equal(tooMany.isError, true);
}));

test("update_wishlist needs wishlist:write and follows wishlist semantics", () => app(async ({ base }) => {
  seedItems();
  await seedDevelopmentCharacters({ logger: quiet });
  const characterId = "guildweaver-id:character-dev-ironhide";
  const owner = withGuildDatabase((db) => db.prepare("SELECT member_id FROM characters WHERE id = ?").get(characterId)).member_id;
  const reader = tokenFor(owner);
  const writer = tokenFor(owner, ["wishlist:write"]);

  const denied = errorOf(await call(base, reader, "update_wishlist", { characterId, action: "add", itemId: 5191 }));
  assert.equal(denied.code, "insufficient_scope");
  assert.equal(conforms("get_wishlist", await call(base, reader, "get_wishlist", { characterId })).total, 0, "nothing changed");

  const added = conforms("update_wishlist", await call(base, writer, "update_wishlist", { characterId, action: "add", itemId: 5191, priority: "high", note: "Main hand" }));
  assert.equal(added.status, "created");
  assert.equal(added.item.origin, "ai_import");
  assert.equal(added.item.data.note, "Main hand");
  assert.equal(conforms("update_wishlist", await call(base, writer, "update_wishlist", { characterId, action: "add", itemKey: "i:5191" })).status, "updated",
    "adding again is the same entry");
  const changed = conforms("update_wishlist", await call(base, writer, "update_wishlist", { characterId, action: "update", itemId: 5191, priority: "low" }));
  assert.equal(changed.item.priority, "low");
  assert.equal(changed.item.data.note, "Main hand", "fields not sent are kept");
  assert.equal(errorOf(await call(base, writer, "update_wishlist", { characterId, action: "add", itemId: 424242 })).code, "invalid_input", "unknown item");
  assert.equal(errorOf(await call(base, writer, "update_wishlist", { characterId, action: "update", itemId: 5193, priority: "low" })).code, "not_found");

  const list = conforms("get_wishlist", await call(base, reader, "get_wishlist", { characterId }));
  assert.deepEqual(list.items.map((item) => [item.itemKey, item.priority, item.state]), [["i:5191", "low", "wanted"]]);
  assert.equal(conforms("update_wishlist", await call(base, writer, "update_wishlist", { characterId, action: "remove", itemId: 5191 })).status, "deleted");
  const again = conforms("update_wishlist", await call(base, writer, "update_wishlist", { characterId, action: "remove", itemId: 5191 }));
  assert.equal(again.status, "absent", "removing twice is a no-op");

  // Another member's token with the write scope still cannot touch it.
  const stranger = tokenFor(memberIds.member, ["wishlist:write"]);
  assert.equal(errorOf(await call(base, stranger, "update_wishlist", { characterId, action: "add", itemId: 5191 })).code, "not_found");
}));

test("tool calls are rate limited per token", () => withHttpApp(async ({ base }) => {
  const token = tokenFor(memberIds.member);
  const other = tokenFor(memberIds.member);
  for (let index = 0; index < 3; index += 1) assert.equal((await rpc(base, token, "tools/call", { name: "get_mechanics_coverage", arguments: {} })).status, 200);
  const limited = await rpc(base, token, "tools/call", { name: "get_mechanics_coverage", arguments: {} });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal((await rpc(base, token, "tools/list")).status, 200, "listing tools is not a tool call");
  assert.equal((await rpc(base, other, "tools/call", { name: "get_mechanics_coverage", arguments: {} })).status, 200, "each token has its own budget");
}, { appOptions: { mcpOptions: { callsPerMinute: 3, requestsPerMinute: 10_000 } } }));
