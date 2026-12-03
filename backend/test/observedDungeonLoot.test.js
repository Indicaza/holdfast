import assert from "node:assert/strict";
import test from "node:test";

import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { learnPublicItemInDatabase } from "../src/GameData/publicGameDataProjection.js";
import { referenceItemFacts } from "../src/Atlas/referenceLoot.js";
import { attributionOf, outputsByAttribution, validAttribution } from "../src/Loot/lootAttribution.js";
import { lootItemFactsInDatabase } from "../src/Loot/lootCatalogRepository.js";
import { pinnedRollSource, sourceConfidence, validLootRoll } from "../src/Loot/lootModel.js";
import { observedLootRatesInDatabase } from "../src/Loot/lootObservationRepository.js";
import { withHttpApp } from "../testSupport/httpHarness.js";
import { BUILD, DEADMINES, ITEMS, connect, mobLootFixture, post, seedItems, syncCharacter } from "../testSupport/lootHarness.js";

// Observed dungeon loot enriches the curated tables (docs/observed-dungeon-loot.md,
// "Attribution" and "Counting"): only a loot window that tied an item to a
// corpse links it to that creature, every drop is counted once whoever saw
// it, and the public atlas shows it at once, naming nobody.

const PUBLIC = "/api/game-data/v1/dungeons";
const ASH = { id: "discord-observed-ash", username: "ashobserved" };
const BRAM = { id: "discord-observed-bram", username: "bramobserved" };
const VANCLEEF = { npcId: 639, name: "Edwin VanCleef" };

let serial = 0;
function corpse(request, token, { npcId = VANCLEEF.npcId, name = VANCLEEF.name, guid = null, outputs, capture = {}, attribution, locale = "enUS",
  characterId = "character-rook", instance = DEADMINES, capturedAt = 1791761400, realm = "Live Realm" } = {}) {
  serial += 1;
  const corpseGuid = guid || `Creature-0-1-${instance.instanceId}-3-${npcId}-${String(900000 + serial)}`;
  const envelope = structuredClone(mobLootFixture);
  Object.assign(envelope, { characterId, gameBuild: BUILD, locale, capturedAt, realm });
  envelope.payload.observationId = corpseGuid;
  envelope.payload.source = { guid: corpseGuid, npcId, name, kind: "creature" };
  envelope.payload.outputs = outputs.map((output) => ({ quantity: 1, isQuestItem: false, ...output }));
  envelope.payload.context = { ...envelope.payload.context, instance };
  envelope.payload.capture = { ...envelope.payload.capture, inspection: "complete", slotCount: outputs.length, ...capture };
  if (attribution !== undefined) envelope.payload.attribution = attribution;
  return post(request, token, { streamKey: `mob_loot:${characterId}:${corpseGuid}`, kind: "event", revision: serial, envelope })
    .then((response) => Object.assign(response, { guid: corpseGuid }));
}

function roll(request, token, { characterId, rollKey, itemId, startedAt, source, attribution }) {
  return post(request, token, { streamKey: `loot_roll:${characterId}:${rollKey}`, kind: "event", revision: 1, envelope: {
    schemaVersion: 1, eventType: "loot_roll", capturedAt: startedAt, gameBuild: BUILD, realm: "Live Realm", region: "US", locale: "enUS",
    installationId: `install-${characterId}`, characterId, payloadSchemaVersion: 1,
    payload: { schemaVersion: 1, rollKey, evidence: "group_roll", outcome: "offered", startedAt, item: { itemId, itemKey: `i:${itemId}`, quantity: 1 },
      ...(attribution ? { attribution } : {}), context: { instance: DEADMINES, ...(source ? { source } : {}) } },
  } });
}

const entries = (itemId) => withGuildDatabase((db) => db.prepare(`SELECT source_kind AS sourceKind, source_id AS sourceId, provenance, evidence_count AS evidenceCount
  FROM dungeon_loot_entries WHERE item_id = ? ORDER BY source_kind, provenance`).all(itemId).map((row) => ({ ...row })));

test("attribution: any word is accepted, only a confirmed one ties an item to its corpse", () => {
  assert.equal(attributionOf("loot_source_pairs"), "confirmed", "the add-on's word since payload 1");
  assert.equal(attributionOf("confirmed"), "confirmed");
  assert.equal(attributionOf({ confidence: "confirmed" }), "confirmed");
  assert.equal(attributionOf("uncertain"), "uncertain");
  assert.equal(attributionOf("unattributed"), "unattributed");
  assert.equal(attributionOf("target_guess"), "uncertain", "a word the server does not know is never confirmed");
  assert.equal(attributionOf(undefined), null);
  assert.equal(validAttribution("anything_new"), true);
  assert.equal(validAttribution("Not a word"), false);
  assert.equal(validAttribution({ confidence: 3 }), false);
  const split = outputsByAttribution({ capture: { attribution: "loot_source_pairs" },
    outputs: [{ itemId: 1 }, { itemId: 2, attribution: "uncertain" }, { itemId: 3, attribution: { confidence: "confirmed" } }] });
  assert.deepEqual(split.confirmed.map((output) => output.itemId), [1, 3]);
  assert.deepEqual(split.unconfirmed.map((output) => output.itemId), [2]);
  // A payload-level word overrides the window's, an output's own overrides both.
  const payloadLevel = outputsByAttribution({ attribution: "uncertain", capture: { attribution: "loot_source_pairs" }, outputs: [{ itemId: 1 }, { itemId: 2, attribution: "confirmed" }] });
  assert.deepEqual(payloadLevel.confirmed.map((output) => output.itemId), [2]);
  // A loot window under no source never confirms.
  assert.equal(sourceConfidence([{ provenance: "loot_window", status: "active" }], { sourceKind: "instance" }), "reported");
  // A roll's pin needs the single-corpse basis and no doubt said about it.
  const pin = { context: { source: { npcId: 639, name: "Edwin VanCleef", basis: "loot_window_single_source" } } };
  assert.deepEqual(pinnedRollSource(pin), { npcId: 639, name: "Edwin VanCleef" });
  assert.equal(pinnedRollSource({ context: { source: { ...pin.context.source, attribution: "uncertain" } } }), null);
  assert.equal(pinnedRollSource({ attribution: "unattributed", ...pin }), null);
  assert.equal(pinnedRollSource({ context: { source: { npcId: 639, basis: "target" } } }), null);
  // Rolls: someone else's win (from chat) is accepted, never as the player's.
  const rollRecord = (payload) => ({ kind: "event", envelope: { characterId: "c", payload: { schemaVersion: 1, rollKey: "c:1:7", evidence: "group_roll",
    outcome: "not_won", startedAt: 1791761500, item: { itemId: 5191, itemKey: "i:5191" }, ...payload } } });
  assert.equal(validLootRoll(rollRecord({ acquired: { basis: "chat_loot_other" } })), true);
  assert.equal(validLootRoll(rollRecord({ outcome: "won", acquired: { basis: "chat_loot_other" } })), false);
  assert.equal(validLootRoll(rollRecord({ attribution: "confirmed" })), true);
});

test("an uncertain drop stays in the dungeon, never on the boss, and keeps the boss's rate honest", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  // A window whose barb was tied to VanCleef and whose cape was not.
  const mixed = await corpse(request, ash.token, { outputs: [{ itemId: ITEMS.barb.itemId, name: "Cruel Barb" }, { itemId: ITEMS.cape.itemId, name: "Cape", attribution: "uncertain" }] });
  assert.equal(mixed.status, 201, mixed.text);
  // A newer add-on's word the server does not know: accepted, nothing pinned on the creature.
  const guessed = await corpse(request, ash.token, { outputs: [{ itemId: ITEMS.staff.itemId }], capture: { attribution: "target_guess" } });
  assert.equal(guessed.status, 201, guessed.text);

  assert.deepEqual(entries(ITEMS.barb.itemId), [{ sourceKind: "creature", sourceId: 639, provenance: "loot_window", evidenceCount: 1 }]);
  assert.deepEqual(entries(ITEMS.cape.itemId), [{ sourceKind: "instance", sourceId: 0, provenance: "loot_window", evidenceCount: 1 }]);
  assert.deepEqual(entries(ITEMS.staff.itemId), [{ sourceKind: "instance", sourceId: 0, provenance: "loot_window", evidenceCount: 1 }]);
  // The public creature loot (world map, item pages) holds only the confirmed item.
  const outputs = withGuildDatabase((db) => db.prepare("SELECT item_id FROM game_loot_outputs ORDER BY item_id").all().map((row) => row.item_id));
  assert.deepEqual(outputs, [ITEMS.barb.itemId]);
  // The rate: the uncertain window is a sighting, not a denominator, and its uncertain item is not VanCleef's.
  const rates = withGuildDatabase((db) => observedLootRatesInDatabase(db, [639]).get(639));
  assert.equal(rates.eligibleKills, 0);
  assert.equal(rates.partialWindows, 2);
  assert.deepEqual(rates.items.map((item) => item.itemId), [ITEMS.barb.itemId]);

  const detail = await request(`${PUBLIC}/36`);
  assert.equal(detail.status, 200, detail.text);
  const boss = detail.json.sources.find((source) => source.boss || (source.npcIds || []).includes(639));
  assert.deepEqual(boss.items.map((item) => item.itemId), [ITEMS.barb.itemId], "only the confirmed item is the boss's");
  assert.equal(boss.items[0].confidence, "confirmed");
  const unknown = detail.json.sources.find((source) => source.kind === "unknown");
  assert.deepEqual(unknown.items.map((item) => item.itemId).sort(), [ITEMS.cape.itemId, ITEMS.staff.itemId].sort());
  assert.ok(unknown.items.every((item) => item.confidence === "reported"), "seen in the dungeon, source not confirmed");
  const atlasBoss = detail.json.atlas.bosses.find((entry) => entry.npcId === 639);
  assert.ok(!atlasBoss.loot.includes(`i:${ITEMS.cape.itemId}`));
}));

test("a drop is counted once: several players, any client language, resends after a reload", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const bram = await connect(request, BRAM);
  const first = await corpse(request, ash.token, { outputs: [{ itemId: ITEMS.barb.itemId }] });
  assert.equal(first.status, 201);
  // Bram looted the same corpse with a German client; a third look after a /reload adds the cape.
  assert.equal((await corpse(request, bram.token, { guid: first.guid, locale: "deDE", characterId: "character-thorn", outputs: [{ itemId: ITEMS.barb.itemId }] })).status, 201);
  assert.equal((await corpse(request, ash.token, { guid: first.guid, outputs: [{ itemId: ITEMS.barb.itemId }, { itemId: ITEMS.cape.itemId }] })).status, 201);
  assert.equal((await corpse(request, bram.token, { guid: first.guid, locale: "deDE", characterId: "character-thorn",
    outputs: [{ itemId: ITEMS.barb.itemId }, { itemId: ITEMS.cape.itemId }] })).status, 201);
  assert.equal(entries(ITEMS.barb.itemId)[0].evidenceCount, 1, "one corpse, one sighting");
  assert.equal(entries(ITEMS.cape.itemId)[0].evidenceCount, 1);
  // A second corpse is a second sighting; the same GUID on another realm is another corpse.
  await corpse(request, ash.token, { outputs: [{ itemId: ITEMS.barb.itemId }] });
  await corpse(request, ash.token, { guid: first.guid, realm: "Other Realm", outputs: [{ itemId: ITEMS.barb.itemId }] });
  assert.equal(entries(ITEMS.barb.itemId)[0].evidenceCount, 3);
  const opportunities = withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n, MAX(observers) AS observers FROM loot_opportunities").get());
  assert.deepEqual({ ...opportunities }, { n: 3, observers: 2 });
}));

test("one roll seen by the whole group is one roll", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const bram = await connect(request, BRAM);
  await syncCharacter(request, ash.token, "character-rook", "Rook");
  await syncCharacter(request, bram.token, "character-thorn", "Thorn");
  // Each client has its own roll key; the start times differ by a second.
  assert.equal((await roll(request, ash.token, { characterId: "character-rook", rollKey: "character-rook:1791761500.7.1", itemId: 6694, startedAt: 1791761500 })).status, 201);
  assert.equal((await roll(request, bram.token, { characterId: "character-thorn", rollKey: "character-thorn:1791761501.7.4", itemId: 6694, startedAt: 1791761501 })).status, 201);
  assert.deepEqual(entries(6694), [{ sourceKind: "instance", sourceId: 0, provenance: "group_roll", evidenceCount: 1 }]);
  // Both players keep their own private roll.
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM loot_roll_events").get().n), 2);
  // The same player's next roll of that item, later, is another roll.
  await roll(request, ash.token, { characterId: "character-rook", rollKey: "character-rook:1791762400.9.2", itemId: 6694, startedAt: 1791762400 });
  assert.equal(entries(6694)[0].evidenceCount, 2);
  // A pin the add-on itself doubts is no pin.
  await roll(request, ash.token, { characterId: "character-rook", rollKey: "character-rook:1791763000.2.3", itemId: 5201, startedAt: 1791763000,
    source: { npcId: 639, name: "Edwin VanCleef", basis: "loot_window_single_source", attribution: "uncertain" } });
  assert.deepEqual(entries(5201).map((row) => row.sourceKind), ["instance"]);
}));

test("item facts: curated facts stay, gaps are filled from what the game reported", () => {
  const context = { gameBuild: "70338", locale: "en_US" };
  // A curated (reference) item that no source grades: the game's quality and
  // icon fill the gap, the curated name and slot stay.
  const reference = referenceItemFacts(271201);
  if (!reference) return; // the ForeverDB data set is switched off
  assert.equal(reference.qualityId, null);
  withGuildTransaction((db) => learnPublicItemInDatabase(db, { itemId: 271201, name: "Atrophic Girdle", qualityId: 2, iconFileDataId: 132500 }, context,
    { capturedAt: "2026-11-01T00:00:00.000Z" }));
  const facts = withGuildDatabase((db) => lootItemFactsInDatabase(db, [271201], { publicOnly: true }))(271201);
  assert.equal(facts.name, reference.name);
  assert.equal(facts.slot, reference.slot);
  assert.equal(facts.qualityId, 2);
  assert.equal(facts.iconFileDataId, 132500);
});

test("new knowledge is public at once, beside the curated loot, and names nobody", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const characterId = await syncCharacter(request, ash.token, "character-rook", "Rookobserved");
  const before = await request(`${PUBLIC}/36`);
  assert.equal(before.status, 200);
  const curated = before.json.atlas.bosses.find((boss) => boss.npcId === 639).referenceLoot.map((item) => item.itemId);
  assert.ok(curated.length > 0, "VanCleef has curated loot");
  const curatedId = curated[0];

  // Ash sees a drop no curated table gives VanCleef, and one of his curated drops from a trash mob.
  const first = await corpse(request, ash.token, { outputs: [{ itemId: ITEMS.shield.itemId }] });
  assert.equal(first.status, 201);
  await corpse(request, ash.token, { npcId: 657, name: "Defias Pirate", outputs: [{ itemId: curatedId }] });

  const after = await request(`${PUBLIC}/36`);
  assert.equal(after.status, 200);
  assert.match(after.headers.get("cache-control"), /max-age=60\b/, "public answers are cached a minute at most");
  const atlasBoss = after.json.atlas.bosses.find((boss) => boss.npcId === 639);
  // The curated list is unchanged; the observed drop is listed beside it, as observed.
  assert.deepEqual(atlasBoss.referenceLoot.map((item) => item.itemId).sort(), [...curated].sort());
  assert.ok(atlasBoss.loot.includes(`i:${ITEMS.shield.itemId}`));
  const bossSource = after.json.sources.find((source) => (source.npcIds || []).includes(639));
  assert.equal(bossSource.items.find((item) => item.itemId === ITEMS.shield.itemId).confidence, "confirmed");
  // The curated item is now "observed" in the dungeon (seen from the trash mob), not on the boss.
  assert.equal(atlasBoss.referenceLoot.find((item) => item.itemId === curatedId).observed, true);
  assert.ok(!atlasBoss.loot.includes(`i:${curatedId}`));

  const text = after.text;
  for (const secret of [ASH.id, ASH.username, "Rookobserved", "character-rook", characterId, "install-fixture", "Live Realm", first.guid, "Creature-0-"]) {
    assert.equal(text.includes(secret), false, secret);
  }
}));
