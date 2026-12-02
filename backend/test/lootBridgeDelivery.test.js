import assert from "node:assert/strict";
import test from "node:test";

import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { LOOT_BRIDGE_CONTRACT_VERSION, MAX_BRIDGE_CHARACTERS, bridgeText } from "../src/Loot/lootBridge.js";
import { withHttpApp } from "../testSupport/httpHarness.js";
import { ITEMS, connect, corpseLoot, lootRoll, post, seedItems, syncCharacter } from "../testSupport/lootHarness.js";

// How a website wishlist change reaches the bridge, and through it the
// add-on: every add and remove moves the digest (so the bridge rewrites the
// file), nothing else does, and each list stays with its own character on
// its own realm.

const ASH = { id: "discord-delivery-ash", username: "ash" };
const BRAM = { id: "discord-delivery-bram", username: "bram" };

const snapshot = (request, token, headers = {}) => request("/api/bridge/loot/snapshot", { headers: { Authorization: `Bearer ${token}`, ...headers } });
const put = (request, cookie, character, key, body = {}) => request(`/api/player/wishlists/${character}/items/${key}`, { method: "PUT", rawCookie: cookie, body });
const remove = (request, cookie, character, key) => request(`/api/player/wishlists/${character}/items/${key}`, { method: "DELETE", rawCookie: cookie });
const itemsOf = (body, characterId) => body.characters.find((character) => character.id === characterId)?.wishlist.items.map((item) => item.itemKey);

let sequence = 0;
// A character on a realm of its own choosing (the harness always uses "Live Realm").
async function syncOnRealm(request, token, rawId, name, realm) {
  sequence += 1;
  const response = await post(request, token, { streamKey: `character:${rawId}`, kind: "state", revision: 1000 + sequence, envelope: {
    schemaVersion: 1, eventType: "character", capturedAt: 1791770000 + sequence, gameBuild: { version: "1.60.1", build: "70338", interface: 16001 },
    realm, region: "US", locale: "enUS", installationId: "install-fixture", characterId: rawId, payloadSchemaVersion: 1,
    payload: { schemaVersion: 1, name, realm, region: "US", level: 20, class: { id: 1, name: "Warrior", token: "WARRIOR" }, race: { id: 4, name: "Night Elf", token: "NightElf" } } } });
  assert.equal(response.status, 201, response.text);
  return response.json.characterId;
}

test("bridge text never splits a surrogate pair and never carries a lone one", () => {
  assert.equal(bridgeText("plain", 140), "plain");
  assert.equal(bridgeText(null, 10), "");
  assert.equal(bridgeText(`${"a".repeat(139)}\u{1F525}`, 140), "a".repeat(139), "the emoji does not fit: dropped whole, not halved");
  assert.equal(bridgeText(`${"a".repeat(138)}\u{1F525}`, 140), `${"a".repeat(138)}\u{1F525}`);
  assert.equal(bridgeText("x\uD83Dy", 10), "x�y", "a lone high surrogate");
  assert.equal(bridgeText("x\uDE00", 10), "x�", "a lone low surrogate");
  assert.equal(Buffer.from(bridgeText("\uD800𐀀", 10), "utf8").toString("utf8"), "�\u{10000}", "survives UTF-8");
});

test("adds and removes reach the bridge; nothing else moves the digest", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const rook = await syncCharacter(request, ash.token, "delivery-rook", "Rook Shepard");
  const fern = await syncCharacter(request, ash.token, "delivery-fern", "Fern");

  const empty = await snapshot(request, ash.token);
  assert.equal(empty.status, 200, empty.text);
  assert.equal(empty.json.contractVersion, LOOT_BRIDGE_CONTRACT_VERSION);
  assert.deepEqual(itemsOf(empty.json, rook), []);

  // Added: a new digest, and the If-None-Match of the old one gets the body.
  assert.equal((await put(request, ash.cookie, rook, "i:5191", { priority: "high" })).status, 200);
  const added = await snapshot(request, ash.token, { "If-None-Match": `"${empty.json.digest}"` });
  assert.equal(added.status, 200);
  assert.deepEqual(itemsOf(added.json, rook), ["i:5191"]);
  assert.ok(added.json.revision > empty.json.revision);

  // Unchanged: 304, however often the bridge asks.
  assert.equal((await snapshot(request, ash.token, { "If-None-Match": `"${added.json.digest}"` })).status, 304);

  // Playing Rook again (Fern was the most recent; now Rook is) is not a change.
  await syncCharacter(request, ash.token, "delivery-rook", "Rook Shepard");
  const replayed = await snapshot(request, ash.token, { "If-None-Match": `"${added.json.digest}"` });
  assert.equal(replayed.status, 304, "the character list is in a fixed order");

  // A priority change is a change.
  await put(request, ash.cookie, rook, "i:5191", { priority: "low" });
  const edited = (await snapshot(request, ash.token)).json;
  assert.notEqual(edited.digest, added.json.digest);
  assert.equal(edited.characters.find((character) => character.id === rook).wishlist.items[0].priority, "low");

  // Removed: gone from the snapshot, and the digest moves again.
  assert.equal((await remove(request, ash.cookie, rook, "i:5191")).status, 200);
  const removed = await snapshot(request, ash.token, { "If-None-Match": `"${edited.digest}"` });
  assert.equal(removed.status, 200);
  assert.deepEqual(itemsOf(removed.json, rook), []);
  assert.deepEqual(itemsOf(removed.json, fern), []);

  // Marked acquired on the website: no longer sent. Wanted again: back.
  await put(request, ash.cookie, fern, "i:5193");
  await request(`/api/player/wishlists/${fern}/items/i:5193`, { method: "PATCH", rawCookie: ash.cookie, body: { state: "acquired" } });
  assert.deepEqual(itemsOf((await snapshot(request, ash.token)).json, fern), []);
  await request(`/api/player/wishlists/${fern}/items/i:5193`, { method: "PATCH", rawCookie: ash.cookie, body: { state: "wanted" } });
  assert.deepEqual(itemsOf((await snapshot(request, ash.token)).json, fern), ["i:5193"]);
}));

test("each list stays with its character: same name on two realms, and other accounts", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const bram = await connect(request, BRAM);
  const rookA = await syncOnRealm(request, ash.token, "delivery-rook-a", "Rook", "Realm A");
  const rookB = await syncOnRealm(request, ash.token, "delivery-rook-b", "Rook", "Realm B");
  const thorn = await syncCharacter(request, bram.token, "delivery-thorn", "Thorn");
  assert.notEqual(rookA, rookB, "two characters, not one");

  await put(request, ash.cookie, rookA, "i:5191");
  await put(request, ash.cookie, rookB, "i:5193");
  await put(request, bram.cookie, thorn, "i:6694");

  const body = (await snapshot(request, ash.token)).json;
  const a = body.characters.find((character) => character.id === rookA);
  const b = body.characters.find((character) => character.id === rookB);
  assert.equal(a.realm, "Realm A");
  assert.equal(b.realm, "Realm B");
  assert.deepEqual(a.aliases, ["delivery-rook-a"], "the add-on's own id for this one only");
  assert.deepEqual(b.aliases, ["delivery-rook-b"]);
  assert.deepEqual(a.wishlist.items.map((item) => item.itemKey), ["i:5191"]);
  assert.deepEqual(b.wishlist.items.map((item) => item.itemKey), ["i:5193"]);
  assert.ok(!body.characters.some((character) => character.id === thorn), "never another account's character");
  assert.ok(!JSON.stringify(body).includes("i:6694"));
  assert.deepEqual((await snapshot(request, bram.token)).json.characters.map((character) => character.wishlist.items.map((item) => item.itemKey)), [["i:6694"]]);
}));

test("the device's own add-on ids come first, in a fixed order, within the bound", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const rook = await syncCharacter(request, ash.token, "delivery-rook", "Rook Shepard");
  // Other installations of the same account, newer than this one.
  withGuildTransaction((db) => {
    const insert = db.prepare(`INSERT INTO guildweaver_character_aliases (member_id, device_id, installation_id, raw_character_id, character_id, character_name, realm, region, first_seen_at, last_seen_at)
      VALUES (?, 'other-device', '', ?, ?, 'Rook Shepard', 'Live Realm', 'US', ?, ?)`);
    for (let index = 0; index < 10; index += 1) insert.run(ASH.id, `elsewhere-${index}`, rook, `2099-01-01T00:00:${String(index).padStart(2, "0")}Z`, "2099-02-01T00:00:00Z");
  });
  const first = (await snapshot(request, ash.token)).json;
  const aliases = first.characters.find((character) => character.id === rook).aliases;
  assert.equal(aliases.length, 8);
  assert.equal(aliases[0], "delivery-rook", "this device's id survives the bound");
  assert.deepEqual(aliases.slice(1), ["elsewhere-9", "elsewhere-8", "elsewhere-7", "elsewhere-6", "elsewhere-5", "elsewhere-4", "elsewhere-3"], "then the newest");
  // Another installation being used is not a change for this one.
  withGuildDatabase((db) => db.prepare("UPDATE guildweaver_character_aliases SET last_seen_at = '2099-03-01T00:00:00Z' WHERE raw_character_id = 'elsewhere-0'").run());
  assert.equal((await snapshot(request, ash.token, { "If-None-Match": `"${first.digest}"` })).status, 304);
}));

test("an account with more characters than fit still delivers every wishlist", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const oldest = await syncCharacter(request, ash.token, "delivery-alt-0", "Alt Zero");
  for (let index = 1; index <= MAX_BRIDGE_CHARACTERS + 2; index += 1) await syncCharacter(request, ash.token, `delivery-alt-${index}`, `Alt ${index}`);
  await put(request, ash.cookie, oldest, "i:5191");
  const body = (await snapshot(request, ash.token)).json;
  assert.equal(body.characters.length, MAX_BRIDGE_CHARACTERS);
  assert.deepEqual(itemsOf(body, oldest), ["i:5191"], "the least recently played character's wishlist is not cut");
  const ids = body.characters.map((character) => character.id);
  assert.deepEqual(ids, [...ids].sort(), "listed in a fixed order");
}));

test("each wished-for item says where it drops", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const rook = await syncCharacter(request, ash.token, "delivery-rook", "Rook Shepard");
  await corpseLoot(request, ash.token, { characterId: "delivery-rook", npcId: 639, npcName: "Edwin VanCleef", serial: 1, items: [ITEMS.barb] });
  await put(request, ash.cookie, rook, "i:5191", { sourceDungeon: "The Deadmines", sourceInstanceId: 36 });
  await put(request, ash.cookie, rook, "i:6694");
  await put(request, ash.cookie, rook, "i:6468");
  const items = (await snapshot(request, ash.token)).json.characters.find((character) => character.id === rook).wishlist.items;
  const byKey = Object.fromEntries(items.map((item) => [item.itemKey, item]));

  assert.equal(byKey["i:5191"].instanceId, 36, "the dungeon the player picked it for");
  assert.equal(byKey["i:5191"].source, "The Deadmines");
  const barb = byKey["i:5191"].sources[0];
  assert.equal(barb.instanceId, 36);
  assert.equal(barb.boss, "Edwin VanCleef");
  assert.ok(barb.kind && barb.confidence !== "candidate", "seen dropping: the observed source");
  assert.ok(!("sightings" in barb), "counts that move with every loot window are left out");

  // Only the Atlas reference data knows the shield: a candidate, with the boss's NPC id.
  assert.equal(byKey["i:6694"].instanceId, null);
  assert.deepEqual(byKey["i:6694"].sources, [{ instanceId: 47, dungeon: "Razorfen Kraul", boss: "Charlga Razorflank", kind: "reference", confidence: "candidate", npcId: 4421 }]);
  assert.deepEqual(byKey["i:6468"].sources, [], "unknown source: an empty list");
  assert.ok(items.every((item) => item.sources.length <= 3));
}));

test("a roll won for another suffix does not satisfy a wish for one suffix", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const rook = await syncCharacter(request, ash.token, "delivery-rook", "Rook Shepard");
  await put(request, ash.cookie, rook, "i:6468:s-1081");
  await put(request, ash.cookie, rook, "i:5191");
  const at = Math.floor(Date.now() / 1000) + 5;
  await lootRoll(request, ash.token, { characterId: "delivery-rook", rollKey: "delivery-rook:1:1", itemId: 6468, itemKey: "i:6468:s-1082", outcome: "won", startedAt: at });
  await lootRoll(request, ash.token, { characterId: "delivery-rook", rollKey: "delivery-rook:1:2", itemId: 5191, itemKey: "i:5191:s-7", outcome: "won", startedAt: at });
  assert.deepEqual(itemsOf((await snapshot(request, ash.token)).json, rook), ["i:6468:s-1081"],
    "the belt of another suffix is not the one wished for; any copy satisfies a wish for the base item");
  await lootRoll(request, ash.token, { characterId: "delivery-rook", rollKey: "delivery-rook:1:3", itemId: 6468, itemKey: "i:6468:s-1081", outcome: "won", startedAt: at + 1 });
  assert.deepEqual(itemsOf((await snapshot(request, ash.token)).json, rook), []);
}));
