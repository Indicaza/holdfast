import assert from "node:assert/strict";
import test from "node:test";

import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { validDungeonLoot, pinnedRollSource } from "../src/Loot/lootModel.js";
import { applyObservedLootRecoveryInDatabase, scanObservedLootInDatabase } from "../src/Loot/observedLootRecovery.js";
import { withHttpApp } from "../testSupport/httpHarness.js";
import { BUILD, DEADMINES, ITEMS, connect, mobLootFixture, post, seedItems } from "../testSupport/lootHarness.js";

// dungeon_loot (Guildweaver add-on, docs/observed-dungeon-loot.md): items
// seen in a dungeon with no readable source. Seen in the dungeon, counted
// once, never a creature's or a boss's drop, never in a drop rate.

const PUBLIC = "/api/game-data/v1/dungeons";
const ASH = { id: "discord-dl-ash", username: "ashdungeonloot" };
const BRAM = { id: "discord-dl-bram", username: "bramdungeonloot" };

function dungeonLoot(request, token, { characterId = "character-rook", observationId, evidence = "loot_window", items, observedAt = 1791761400, recipient,
  instance = DEADMINES, revision = 1 }) {
  const payload = {
    schemaVersion: 1, observationId, evidence, attribution: "unattributed",
    attributionReason: evidence === "chat_loot" ? "chat_message" : "source_unreadable", source: { kind: "unknown" },
    ...(recipient ? { recipient } : {}),
    outputs: items.map((itemId) => ({ itemId, name: `Item ${itemId}`, qualityId: 3, iconFileDataId: 1, quantity: 1, isQuestItem: false })),
    context: { instance, dungeonRun: { runId: "run-1" }, lootMethod: "group" },
    capture: { visibility: "visible_to_observer", yieldBasis: evidence, inspection: "partial", partialReason: "unattributed", slotCount: items.length, observedAt },
  };
  return post(request, token, { streamKey: `dungeon_loot:${characterId}:${observationId}`, kind: "event", revision, envelope: {
    schemaVersion: 1, eventType: "dungeon_loot", capturedAt: observedAt, gameBuild: BUILD, realm: "Live Realm", region: "US", locale: "enUS",
    installationId: `install-${characterId}`, characterId, payloadSchemaVersion: 1, payload } });
}

const entries = (itemId) => withGuildDatabase((db) => db.prepare(`SELECT source_kind AS sourceKind, provenance, evidence_count AS evidenceCount
  FROM dungeon_loot_entries WHERE item_id = ? ORDER BY source_kind`).all(itemId).map((row) => ({ ...row })));

test("dungeon_loot payloads, and the add-on's additive roll fields", () => {
  const record = (payload, extra = {}) => ({ kind: "event", envelope: { characterId: "c", gameBuild: BUILD, payload: { schemaVersion: 1, observationId: "w:1791761400.1",
    evidence: "loot_window", attribution: "unattributed", source: { kind: "unknown" }, outputs: [{ itemId: 5191, quantity: 1 }], context: { instance: DEADMINES }, ...payload }, ...extra } });
  assert.equal(validDungeonLoot(record({})), true);
  assert.equal(validDungeonLoot(record({ evidence: "chat_loot", observationId: "c:1791761400.2", recipient: "group_member" })), true);
  assert.equal(validDungeonLoot(record({ recipient: "Bramwell" })), false, "never a player's name");
  assert.equal(validDungeonLoot(record({ evidence: "rumour" })), false);
  assert.equal(validDungeonLoot(record({ outputs: [] })), false);
  assert.equal(validDungeonLoot(record({ observationId: "bad id!" })), false);
  assert.equal(validDungeonLoot(record({}, { characterId: "" })), false);
  // loot_roll.context.attribution: the add-on's basis word pins, "unattributed" does not.
  const source = { npcId: 639, name: "Edwin VanCleef", basis: "loot_window_single_source", role: "boss", roleBasis: "atlas_npc_id" };
  assert.ok(pinnedRollSource({ context: { attribution: "loot_window_single_source", source } }));
  assert.equal(pinnedRollSource({ context: { attribution: "unattributed", source } }), null);
});

test("an item with no readable source is seen in the dungeon once, never on a boss", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const bram = await connect(request, BRAM);
  const first = await dungeonLoot(request, ash.token, { observationId: "w:1791761400.1", items: [ITEMS.barb.itemId, ITEMS.cape.itemId] });
  assert.equal(first.status, 201, first.text);
  // The same observation resent, and the same window seen by Bram 20 seconds later: one sighting.
  assert.equal((await dungeonLoot(request, ash.token, { observationId: "w:1791761400.1", items: [ITEMS.barb.itemId, ITEMS.cape.itemId], revision: 2 })).status, 201);
  assert.equal((await dungeonLoot(request, bram.token, { characterId: "character-thorn", observationId: "w:1791761420.7", items: [ITEMS.cape.itemId, ITEMS.barb.itemId], observedAt: 1791761420 })).status, 201);
  assert.deepEqual(entries(ITEMS.barb.itemId), [{ sourceKind: "instance", provenance: "loot_window", evidenceCount: 1 }]);
  // Another window an hour later is another sighting; a loot message is its own observation.
  await dungeonLoot(request, ash.token, { observationId: "w:1791765000.3", items: [ITEMS.barb.itemId], observedAt: 1791765000 });
  await dungeonLoot(request, ash.token, { observationId: "c:1791765100.4", evidence: "chat_loot", recipient: "group_member", items: [ITEMS.staff.itemId], observedAt: 1791765100 });
  await dungeonLoot(request, bram.token, { characterId: "character-thorn", observationId: "c:1791765101.9", evidence: "chat_loot", recipient: "self", items: [ITEMS.staff.itemId], observedAt: 1791765101 });
  assert.equal(entries(ITEMS.barb.itemId)[0].evidenceCount, 2);
  assert.deepEqual(entries(ITEMS.staff.itemId), [{ sourceKind: "instance", provenance: "loot_window", evidenceCount: 1 }], "one message, read by two");
  // Outside a dungeon: nothing.
  await dungeonLoot(request, ash.token, { observationId: "w:1.1", items: [ITEMS.shield.itemId], instance: { instanceId: 0, name: "Elwynn", type: "none" } });
  assert.deepEqual(entries(ITEMS.shield.itemId), []);
  // Never a creature's drop, never a kill in a rate, never the creature's public loot.
  const counts = withGuildDatabase((db) => ({ opportunities: db.prepare("SELECT COUNT(*) AS n FROM loot_opportunities").get().n,
    outputs: db.prepare("SELECT COUNT(*) AS n FROM game_loot_outputs").get().n }));
  assert.deepEqual({ ...counts }, { opportunities: 0, outputs: 0 });

  const detail = await request(`${PUBLIC}/36`);
  assert.equal(detail.status, 200);
  const unknown = detail.json.sources.find((source) => source.kind === "unknown");
  assert.ok(unknown.items.some((item) => item.itemId === ITEMS.barb.itemId && item.confidence === "reported"));
  assert.ok(detail.json.sources.every((source) => source.kind === "unknown" || !source.items.some((item) => item.itemId === ITEMS.barb.itemId)));
  assert.ok(detail.json.atlas.bosses.every((boss) => !boss.loot.includes(`i:${ITEMS.barb.itemId}`)));
  for (const secret of [ASH.id, BRAM.id, "character-rook", "character-thorn", "Live Realm", "run-1", "w:1791761400.1"]) assert.equal(detail.text.includes(secret), false, secret);
}));

test("recovery counts stored dungeon_loot observations the catalog never did", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  assert.equal((await dungeonLoot(request, ash.token, { observationId: "w:1791761400.1", items: [ITEMS.cape.itemId] })).status, 201);
  // As if stored before this server knew the event type.
  withGuildTransaction((db) => {
    db.prepare("DELETE FROM dungeon_loot_entries").run();
    db.prepare("DELETE FROM dungeon_loot_sightings").run();
  });
  const report = withGuildDatabase((db) => scanObservedLootInDatabase(db));
  assert.equal(report.scanned.dungeonLootRecords, 1);
  assert.equal(report.missing.dungeonLootObservations, 1);
  const [candidate] = report.candidates;
  assert.equal(candidate.itemId, ITEMS.cape.itemId);
  assert.equal(candidate.source.kind, "unknown");
  assert.equal(candidate.confidence, "reported");
  assert.deepEqual(withGuildDatabase((db) => applyObservedLootRecoveryInDatabase(db, report)), { windows: 0, dungeonLoot: 1, counted: 1, opportunities: 0 });
  assert.deepEqual(entries(ITEMS.cape.itemId), [{ sourceKind: "instance", provenance: "loot_window", evidenceCount: 1 }]);
  assert.equal(withGuildDatabase((db) => scanObservedLootInDatabase(db)).missing.dungeonLootObservations, 0);
  // A mob_loot of the same item adds the confirmed creature, beside it.
  const envelope = structuredClone(mobLootFixture);
  envelope.payload.outputs = [{ itemId: ITEMS.cape.itemId, quantity: 1, isQuestItem: false }];
  envelope.payload.context = { ...envelope.payload.context, instance: DEADMINES };
  assert.equal((await post(request, ash.token, { streamKey: `mob_loot:character-rook:${envelope.payload.source.guid}`, kind: "event", revision: 1, envelope })).status, 201);
  assert.deepEqual(entries(ITEMS.cape.itemId).map((row) => row.sourceKind), ["creature", "instance"]);
}));
