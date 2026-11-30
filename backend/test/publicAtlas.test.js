import assert from "node:assert/strict";
import test from "node:test";

import { atlasOnlyDungeons, atlasWingEntries } from "../src/Atlas/atlasRepository.js";
import { iconKnownInDatabase } from "../src/GameData/iconRegistry.js";
import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { choiceInput, pick, publicRead, textInput } from "../src/PublicApi/publicApi.js";
import { withHttpApp } from "../testSupport/httpHarness.js";
import { connect, corpseLoot, lootRoll, seedItems, syncCharacter } from "../testSupport/lootHarness.js";

// The public Dungeon Atlas: the private shapes from public sources only,
// the same for everyone, read-only, with every input checked.

const BASE = "/api/game-data/v1/dungeons";
const ASH = { id: "discord-public-ash", username: "ash-private" };
const VANCLEEF = { npcId: 639, npcName: "Edwin VanCleef" };

function keysOf(value, found = new Set()) {
  if (Array.isArray(value)) for (const entry of value) keysOf(entry, found);
  else if (value && typeof value === "object") for (const [key, entry] of Object.entries(value)) { found.add(key); keysOf(entry, found); }
  return found;
}

function respond(handler, { params = {}, query = {} } = {}) {
  const out = { status: 200, headers: {} };
  const res = { set: (key, value) => { out.headers[key] = value; }, status: (code) => { out.status = code; return res; }, json: (body) => { out.body = body; } };
  handler({ params, query, auth: { user: { id: "someone" } }, headers: { cookie: "secret" } }, res);
  return out;
}

test("a public read sees only the inputs it declares, never the request", () => {
  let seen;
  const handler = publicRead("thing", { params: { id: textInput(/^\d+$/) }, query: { mode: choiceInput(["a", "b"], "a") },
    read: (...args) => { seen = args; return { ok: true }; } });
  const ok = respond(handler, { params: { id: "7" } });
  assert.deepEqual(seen, [{ id: "7", mode: "a" }]);
  assert.match(ok.headers["Cache-Control"], /^public/);
  for (const input of [{ params: { id: "x" } }, { params: {} }, { params: { id: "7" }, query: { mode: "c" } }, { params: { id: "7" }, query: { mode: ["a", "b"] } },
    { params: { id: "7" }, query: { mode: { a: "1" } } }, { params: { id: "7" }, query: { character: "1" } }, { params: { id: "7" }, query: { constructor: "1" } }]) {
    const refused = respond(handler, input);
    assert.equal(refused.status, 400, JSON.stringify(input));
    assert.deepEqual(refused.body, { error: "invalid_thing_query" });
    assert.equal(refused.headers["Cache-Control"], "no-store");
  }
  assert.equal(respond(publicRead("thing", { read: () => null })).status, 404);
  assert.deepEqual(pick({ a: 1, b: undefined, secret: 2 }, ["a", "b"]), { a: 1 });

  const original = console.error;
  console.error = () => {};
  try {
    const failed = respond(publicRead("thing", { read: () => { throw new Error("no such table: members"); } }));
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.body, { error: "thing_unavailable" }, "failures say nothing about the server");
    assert.equal(failed.headers["Cache-Control"], "no-store");
  } finally {
    console.error = original;
  }
});

test("anyone can read every dungeon, wing and quest list, in the private shapes", () => withHttpApp(async ({ request }) => {
  const list = await request(BASE);
  assert.equal(list.status, 200);
  assert.match(list.headers.get("cache-control"), /^public, max-age=60/);
  assert.ok(list.headers.get("etag"));
  assert.equal(list.headers.get("set-cookie"), null);
  assert.deepEqual(list.json.dungeons, []);
  assert.deepEqual(list.json.atlasDungeons, JSON.parse(JSON.stringify(atlasOnlyDungeons([]))));
  assert.deepEqual(list.json.atlasWings, JSON.parse(JSON.stringify(atlasWingEntries())));

  const ids = [...list.json.atlasDungeons.map((entry) => entry.instanceId), ...list.json.atlasWings.map((entry) => entry.dungeonKey)];
  const { cookie } = await connect(request, ASH);
  let abilities = 0;
  for (const id of ids) {
    const detail = await request(`${BASE}/${encodeURIComponent(id)}`);
    assert.equal(detail.status, 200, String(id));
    // Nothing is observed yet, so the public answer is the private one.
    const own = (await request(`/api/player/loot/dungeons/${encodeURIComponent(id)}`, { rawCookie: cookie })).json;
    assert.deepEqual(detail.json.atlas, own.atlas, String(id));
    assert.deepEqual(detail.json.wing, own.wing, String(id));
    withGuildDatabase((db) => {
      const shown = detail.json.atlas.bosses.flatMap((boss) => [...boss.referenceLoot, ...(boss.foreverLoot || [])]).map((item) => item.iconFileDataId).filter(Boolean);
      for (const icon of shown) assert.equal(iconKnownInDatabase(db, icon), true, `icon ${icon} of ${id}`);
    });
    abilities += detail.json.atlas.bosses.reduce((sum, boss) => sum + boss.abilities.length, 0);
    // (Rate limit: a few dungeons stand in for the rest.)
    if (ids.indexOf(id) < 5) assert.equal((await request(`${BASE}/${encodeURIComponent(id)}/quests`)).status, 200, String(id));
  }
  assert.ok(abilities > 0, "boss abilities are served");

  const quests = await request(`${BASE}/deadmines/quests`);
  assert.ok(quests.json.quests.length > 0);
  const all = await request(`${BASE}/deadmines/quests?include=all`);
  assert.equal(all.json.included, "all");
  assert.deepEqual((await request(`${BASE}/36`)).json.atlas, (await request(`${BASE}/deadmines`)).json.atlas);
}));

test("observed loot is public; who, when, how often it drops and private tooltips are not", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const characterId = await syncCharacter(request, ash.token, "character-rook", "Rookprivate");
  for (const [serial, itemId] of [[1, 5191], [2, 5193], [3, 990001]]) {
    assert.equal((await corpseLoot(request, ash.token, { ...VANCLEEF, serial, items: [{ itemId }] })).status, 201);
  }
  assert.equal((await lootRoll(request, ash.token, { rollKey: "character-rook:1:7", itemId: 5201, source: VANCLEEF })).status, 201);
  assert.equal((await request(`/api/player/wishlists/${encodeURIComponent(characterId)}/items/i:5191`, { method: "PUT", rawCookie: ash.cookie, body: { note: "wishlist-secret" } })).status, 200);
  withGuildTransaction((db) => {
    // What one player's client captured of an item it owns.
    db.prepare(`INSERT INTO game_data_catalog (entity_type, entity_id, metadata_json, source, source_priority, observed_at, updated_at, game_build, locale, name)
      VALUES ('item', '990001', ?, 'telemetry', 1, '2026-11-01', '2026-11-01', '70338', 'enUS', 'Private catalog name')
      ON CONFLICT DO UPDATE SET metadata_json = excluded.metadata_json`)
      .run(JSON.stringify({ tooltipLines: [{ left: "Thing" }, { left: "Made by Crafterprivate" }] }));
    db.prepare("UPDATE dungeon_loot_entries SET source_name = 'Made by Nameprivate' WHERE item_id = 5193").run();
  });
  const meta = () => withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n, MAX(rowid) AS last FROM market_item_meta").get());
  withGuildTransaction((db) => db.prepare("DELETE FROM market_item_meta").run());

  const before = meta();
  const list = await request(BASE);
  const detail = await request(`${BASE}/36`);
  assert.equal(list.status, 200);
  assert.equal(detail.status, 200);
  assert.deepEqual(meta(), before, "public reads write nothing");

  const items = detail.json.sources.flatMap((source) => source.items);
  const barb = items.find((item) => item.itemId === 5191);
  assert.equal(barb.name, "Cruel Barb");
  assert.equal(barb.confidence, "confirmed");
  assert.ok(barb.tooltip.lines.some((line) => line.left === "+3 Stamina"), "the public item definition's tooltip");
  assert.deepEqual(Object.keys(barb.evidence[0]).sort(), ["evidenceCount", "firstBuild", "lastBuild", "provenance", "status"]);
  const unknown = items.find((item) => item.itemId === 990001);
  assert.ok(unknown);
  assert.deepEqual(unknown.tooltip.lines, []);
  assert.deepEqual(list.json.dungeons.map((entry) => entry.instanceId), [36]);
  assert.deepEqual(detail.json.changes, []);
  assert.deepEqual(detail.json.difficulties, {});

  const text = list.text + detail.text;
  for (const secret of [ASH.id, ASH.username, "Rookprivate", "character-rook", characterId, "install-fixture", "Live Realm", "Creature-0-", "wishlist-secret",
    "Crafterprivate", "Nameprivate", "nameprivate", "Private catalog name"]) assert.equal(text.includes(secret), false, secret);
  const keys = keysOf([list.json, detail.json]);
  for (const key of ["wishlisted", "observedLoot", "firstSeenAt", "lastSeenAt", "lastEvidenceAt", "removedAt", "lastObservedAt", "publishedAt", "verification",
    "conflicts", "memberId", "characterId", "character", "contributor", "observers"]) assert.equal(keys.has(key), false, key);

  // The signed-in answer still has what the public one leaves out.
  const own = await request(`/api/player/loot/dungeons/36?character=${encodeURIComponent(characterId)}`, { rawCookie: ash.cookie });
  const ownItems = own.json.sources.flatMap((source) => source.items);
  assert.equal(ownItems.find((item) => item.itemId === 5191).wishlisted, true);
  assert.ok(ownItems[0].evidence[0].lastSeenAt);
  assert.ok(own.json.changes.length > 0);
  assert.ok(own.json.atlas.bosses.some((boss) => boss.observedLoot));

  // Who asks changes nothing.
  assert.equal((await request(`${BASE}/36`, { rawCookie: ash.cookie })).text, detail.text);
  assert.equal((await request(`${BASE}/36`, { persona: "owner" })).text, detail.text);
}));

test("inputs are checked, nothing can be written, and private routes still need a session", () => withHttpApp(async ({ request }) => {
  for (const path of ["/Dead%20Mines", "/36%27--", "/..%2F..%2Fapi", `/${"a".repeat(81)}`, "/a:b:c", "/36?character=abc", "/36?draft=1",
    "/36/quests?include=drafts", "/36/quests?include=all&include=all", "/36/quests?include[a]=all", "?limit=1"]) {
    const response = await request(`${BASE}${path}`);
    assert.equal(response.status, 400, path);
    assert.equal(response.headers.get("cache-control"), "no-store", path);
  }
  for (const path of ["/999999999", "/1234567890", "/no-such-dungeon", "/scarlet-monastery:nowhere", "/no-such-dungeon/quests", "/36/readiness", "/36/plan", "/36/runs", "/36/wishlist"]) {
    assert.equal((await request(`${BASE}${path}`)).status, 404, path);
  }
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    for (const path of ["", "/36", "/36/quests", "/36/readiness", "/36/plan"]) {
      assert.equal((await request(`${BASE}${path}`, { method, persona: "owner", body: {} })).status, 404, `${method} ${path}`);
    }
  }
  for (const path of ["/loot/dungeons", "/loot/dungeons/36", "/loot/dungeons/36/quests", "/loot/dungeons/36/readiness?character=1", "/loot/dungeons/36/plan?character=1",
    "/loot/items", "/loot/changes", "/wishlists", "/wishlists/1", "/dungeon-runs", "/dungeon-objectives", "/overview"]) {
    assert.equal((await request(`/api/player${path}`)).status, 401, path);
  }
  assert.equal((await request("/api/intelligence/media/icon/132889")).status, 401);
  assert.notEqual((await request("/api/admin/atlas-studio/dungeons")).status, 200);
}));

test("public data and icons are each rate-limited", () => withHttpApp(async ({ request }) => {
  assert.equal((await request(BASE)).headers.get("ratelimit-limit"), "120");
  assert.equal((await request("/api/game-data/v1/scopes")).headers.get("ratelimit-limit"), "120");
  assert.equal((await request("/api/game-data/v1/icons/1")).headers.get("ratelimit-limit"), "600");
}));
