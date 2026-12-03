import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import test from "node:test";

import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { OBSERVED_LOOT_BACKFILL_KEY, backfillObservedDungeonLootInDatabase } from "../src/Loot/observedLootRecovery.js";
import { withHttpApp } from "../testSupport/httpHarness.js";
import { BUILD, DEADMINES, ITEMS, WAILING, connect, journalSnapshot, mobLootFixture, seedItems } from "../testSupport/lootHarness.js";

// The whole pipeline of ordinary dungeon runs into the public Dungeon Atlas,
// end to end: telemetry as the bridge uploads it (POST /api/bridge/telemetry,
// one record per stream revision, with the add-on's own envelopes and
// payloads: MobLootCapture's mob_loot, DungeonLoot's dungeon_loot,
// LootRolls' loot_roll) → ingestion → the database → the public atlas API
// (/api/game-data/v1/dungeons/:id) the website renders.

const PUBLIC = "/api/game-data/v1/dungeons";
const ASH = { id: "discord-pipeline-ash", username: "ashpipeline" };
const BRAM = { id: "discord-pipeline-bram", username: "brampipeline" };
const VANCLEEF = { npcId: 639, name: "Edwin VanCleef" };
const PIRATE = { npcId: 657, name: "Defias Pirate" };
// A WoW Forever item no curated source knows: its facts come only from players.
const FOREVER_RING = 990417;

const FRONTEND_FIXTURE = new URL("../../frontend/src/Player/Dungeons/__fixtures__/observedDungeonLoot.public.json", import.meta.url);

let idempotency = 0;
// One upload as the bridge sends it. `key` repeats an upload (a retry after a lost response).
function upload(request, token, record, key = null) {
  idempotency += 1;
  return request("/api/bridge/telemetry", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": key || `pipeline-${idempotency}` },
    body: record });
}

const envelope = (eventType, characterId, payload, extra = {}) => ({ schemaVersion: 1, eventType, capturedAt: 1791761400, gameBuild: BUILD, realm: "Live Realm",
  region: "US", locale: "enUS", installationId: `install-${characterId}`, characterId, addon: { name: "Guildweaver", version: "0.9.0" },
  payloadSchemaVersion: 1, payload, ...extra });

// MobLootCapture: a corpse whose loot window tied every slot to its GUID.
function mobLoot({ characterId = "character-rook", creature, serial, outputs, instance = DEADMINES, observedAt = 1791761400, role = null }) {
  const guid = `Creature-0-1-${instance.instanceId}-3-${creature.npcId}-${String(serial).padStart(6, "0")}`;
  const event = structuredClone(mobLootFixture);
  Object.assign(event, { characterId, installationId: `install-${characterId}`, capturedAt: observedAt });
  event.payload.observationId = guid;
  event.payload.source = { guid, npcId: creature.npcId, name: creature.name, kind: "creature", ...(role ? { role, roleBasis: "atlas_npc_id" } : {}) };
  event.payload.outputs = outputs.map((output) => ({ quantity: 1, isQuestItem: false, ...output }));
  event.payload.context = { ...event.payload.context, instance, dungeonRun: { runId: "run-ash-1" } };
  event.payload.capture = { ...event.payload.capture, inspection: "complete", slotCount: outputs.length, observedAt };
  return { streamKey: `mob_loot:${characterId}:${guid}`, kind: "event", envelope: event };
}

// DungeonLoot: items no corpse could be named for (hidden GUIDs), or a loot message.
function dungeonLoot({ characterId = "character-rook", observationId, evidence = "loot_window", outputs, observedAt, recipient, instance = DEADMINES }) {
  return { streamKey: `dungeon_loot:${characterId}:${observationId}`, kind: "event", envelope: envelope("dungeon_loot", characterId, {
    schemaVersion: 1, observationId, evidence, attribution: "unattributed", attributionReason: evidence === "chat_loot" ? "chat_message" : "source_unreadable",
    source: { kind: "unknown" }, ...(recipient ? { recipient } : {}),
    outputs: outputs.map((output) => ({ quantity: 1, isQuestItem: false, ...output })),
    ...(instance ? { context: { instance, dungeonRun: { runId: "run-ash-1" }, lootMethod: "group" } } : {}),
    capture: { visibility: "visible_to_observer", yieldBasis: evidence, inspection: "partial", partialReason: "unattributed", slotCount: outputs.length, observedAt },
  }, { capturedAt: observedAt }) };
}

// LootRolls: a Need/Greed roll, its context exactly as the add-on builds it.
function lootRoll({ characterId, rollKey, item, outcome = "offered", startedAt, pinned = null, instance = DEADMINES }) {
  return { streamKey: `loot_roll:${characterId}:${rollKey}`, kind: "event", envelope: envelope("loot_roll", characterId, {
    schemaVersion: 1, rollKey: `${characterId}:${rollKey}`, evidence: "group_roll", outcome, startedAt,
    item: { itemId: item.itemId, itemKey: `i:${item.itemId}`, name: item.name, qualityId: item.qualityId, quantity: 1, bindOnPickUp: true },
    ...(outcome === "won" ? { acquired: { basis: "chat_loot_self" } } : {}),
    context: { ...(instance ? { instance } : {}), dungeonRun: { runId: "run-ash-1" },
      ...(pinned ? { source: { npcId: pinned.npcId, name: pinned.name, basis: "loot_window_single_source", role: "boss", roleBasis: "atlas_npc_id" } } : {}),
      attribution: pinned ? "loot_window_single_source" : "unattributed",
      encounter: { id: 2747, name: "Edwin VanCleef", secondsSinceEnd: 12 } },
  }, { capturedAt: startedAt }) };
}

async function sent(request, token, record, revision = 1, key = null) {
  const response = await upload(request, token, { ...record, revision }, key);
  assert.ok([200, 201].includes(response.status), `${record.streamKey}: ${response.status} ${response.text}`);
  return response;
}

const rows = (itemId) => withGuildDatabase((db) => db.prepare(`SELECT source_kind AS kind, source_id AS id, provenance, evidence_count AS count
  FROM dungeon_loot_entries WHERE item_id = ? ORDER BY source_kind, provenance`).all(itemId).map((row) => ({ ...row })));
const telemetryDigest = () => withGuildDatabase((db) => createHash("sha256").update(JSON.stringify(db.prepare(`SELECT id, stream_key, revision, envelope_json
  FROM guildweaver_telemetry_records ORDER BY id`).all())).digest("hex"));

async function publicDungeon(request, id = 36) {
  const response = await request(`${PUBLIC}/${id}`);
  assert.equal(response.status, 200, response.text);
  return response;
}
const sourceOf = (detail, predicate) => detail.sources.find(predicate);
const itemIn = (source, itemId) => source?.items.find((item) => item.itemId === itemId) || null;
// Curated lists by content (the order follows item facts players add).
const ids = (list) => (list || []).map((item) => item.itemId).sort((a, b) => a - b);
const evidence = (item, provenance) => item?.evidence.find((line) => line.provenance === provenance)?.evidenceCount ?? 0;

test("a Deadmines run fills the public atlas: confirmed drops on their creature, everything uncertain on the dungeon, counted once", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  const bram = await connect(request, BRAM);

  // Curated loot already there: the client's journal list for VanCleef, and the Classic reference tables.
  assert.equal((await journalSnapshot(request, ash.token, { encounters: [{ journalEncounterId: 2747, name: "Edwin VanCleef", items: [ITEMS.barb.itemId, ITEMS.cape.itemId] }] })).status, 201);
  const curatedBefore = withGuildDatabase((db) => db.prepare(`SELECT source_kind, source_id, item_id, provenance, evidence_count, status FROM dungeon_loot_entries
    WHERE provenance IN ('encounter_journal', 'external') ORDER BY id`).all().map((row) => ({ ...row })));
  const before = (await publicDungeon(request)).json;
  const referenceBefore = before.atlas.bosses.map((boss) => ({ name: boss.name, referenceLoot: ids(boss.referenceLoot), foreverLoot: ids(boss.foreverLoot) }));

  // 1. VanCleef's corpse: every slot tied to it. Bram loots the same corpse (same GUID).
  const vancleef = mobLoot({ creature: VANCLEEF, serial: 1, role: "boss", outputs: [{ itemId: ITEMS.cape.itemId, name: ITEMS.cape.name, qualityId: 2 },
    { itemId: ITEMS.staff.itemId, name: ITEMS.staff.name, qualityId: 3 }] });
  const first = await sent(request, ash.token, vancleef, 1, "retry-me");
  // The bridge retries after a lost response (same Idempotency-Key), then a reconnect re-sends the stream.
  await sent(request, ash.token, vancleef, 1, "retry-me");
  await sent(request, ash.token, vancleef, 2);
  assert.ok(first.json);
  await sent(request, bram.token, { ...vancleef, streamKey: vancleef.streamKey.replace("character-rook", "character-thorn"),
    envelope: { ...vancleef.envelope, characterId: "character-thorn", installationId: "install-character-thorn", locale: "deDE" } });
  // A trash pack: Defias Pirate, its own corpse.
  await sent(request, ash.token, mobLoot({ creature: PIRATE, serial: 2, role: "other", outputs: [{ itemId: ITEMS.shield.itemId, name: ITEMS.shield.name, qualityId: 3 }] }));
  // A window where one slot's corpse could not be confirmed.
  const mixed = mobLoot({ creature: PIRATE, serial: 3, role: "other", outputs: [{ itemId: ITEMS.belt.itemId, name: ITEMS.belt.name, attribution: "uncertain" }] });
  await sent(request, ash.token, mixed);

  // 2. Hidden GUIDs: a window with no readable corpse, and a loot message for a group member.
  const window = dungeonLoot({ observationId: "w:1791761500.4", observedAt: 1791761500, outputs: [{ itemId: ITEMS.barb.itemId, name: ITEMS.barb.name, qualityId: 3 },
    { itemId: FOREVER_RING }] });
  await sent(request, ash.token, window);
  await sent(request, ash.token, window, 2);
  // A newer revision of the same window (a slot read later) adds only what it did not hold.
  await sent(request, ash.token, { ...window, envelope: { ...window.envelope, payload: { ...window.envelope.payload,
    outputs: [...window.envelope.payload.outputs, { itemId: ITEMS.linen.itemId, name: ITEMS.linen.name, qualityId: 1, quantity: 2, isQuestItem: false }] } } }, 3);
  // Bram's client saw the same window 30 seconds later: the same sighting.
  await sent(request, bram.token, dungeonLoot({ characterId: "character-thorn", observationId: "w:1791761530.1", observedAt: 1791761530,
    outputs: [{ itemId: FOREVER_RING }, { itemId: ITEMS.barb.itemId }] }));
  await sent(request, ash.token, dungeonLoot({ observationId: "c:1791761600.5", evidence: "chat_loot", recipient: "group_member", observedAt: 1791761600,
    outputs: [{ itemId: ITEMS.buckler.itemId, name: ITEMS.buckler.name, qualityId: 2 }] }));

  // 3. A group roll: the looter's client pinned it on VanCleef (one corpse held it), Bram's could not.
  //    Bram won it; Ash's client reports "not_won" for the same roll later.
  const ashRoll = lootRoll({ characterId: "character-rook", rollKey: "1791761700.2.1", item: ITEMS.ringA, startedAt: 1791761700, pinned: VANCLEEF });
  await sent(request, ash.token, ashRoll);
  await sent(request, bram.token, lootRoll({ characterId: "character-thorn", rollKey: "1791761701.7.3", item: ITEMS.ringA, startedAt: 1791761701 }));
  await sent(request, ash.token, { ...ashRoll, envelope: { ...ashRoll.envelope, payload: { ...ashRoll.envelope.payload, outcome: "not_won" } } }, 2);
  await sent(request, bram.token, lootRoll({ characterId: "character-thorn", rollKey: "1791761701.7.3", item: ITEMS.ringA, startedAt: 1791761701, outcome: "won" }), 2);
  // A roll only someone else won, never offered to Ash's own window.
  await sent(request, ash.token, lootRoll({ characterId: "character-rook", rollKey: "1791762900.3.2", item: ITEMS.ringB, startedAt: 1791762900, outcome: "not_won" }));
  // One drop, two pieces of evidence from Ash's client in the same run (context.dungeonRun.runId):
  // the window that showed the barb, then its roll, decided after a /reload (a newer revision of the same roll) ...
  const barbRoll = lootRoll({ characterId: "character-rook", rollKey: "1791761505.4.1", item: ITEMS.barb, startedAt: 1791761505 });
  await sent(request, ash.token, barbRoll);
  await sent(request, ash.token, { ...barbRoll, envelope: { ...barbRoll.envelope, payload: { ...barbRoll.envelope.payload, outcome: "not_won" } } }, 4);
  // ... VanCleef's staff, seen on his corpse and then rolled for ...
  await sent(request, ash.token, lootRoll({ characterId: "character-rook", rollKey: "1791761410.5.1", item: ITEMS.staff, startedAt: 1791761410, pinned: VANCLEEF }));
  // ... and the ring B roll, whose window arrives after it (the bridge's order is not the game's).
  await sent(request, ash.token, dungeonLoot({ observationId: "w:1791762899.8", observedAt: 1791762899, outputs: [{ itemId: ITEMS.ringB.itemId }] }));

  // The database: each piece of evidence where its attribution allows, counted once.
  assert.deepEqual(rows(ITEMS.cape.itemId), [{ kind: "creature", id: 639, provenance: "loot_window", count: 1 },
    { kind: "encounter", id: 2747, provenance: "encounter_journal", count: 1 }]);
  assert.deepEqual(rows(ITEMS.shield.itemId), [{ kind: "creature", id: 657, provenance: "loot_window", count: 1 }]);
  assert.deepEqual(rows(ITEMS.belt.itemId), [{ kind: "instance", id: 0, provenance: "loot_window", count: 1 }]);
  assert.deepEqual(rows(ITEMS.barb.itemId), [{ kind: "encounter", id: 2747, provenance: "encounter_journal", count: 1 },
    { kind: "instance", id: 0, provenance: "loot_window", count: 1 }], "the window and its roll are one drop");
  assert.deepEqual(rows(ITEMS.staff.itemId), [{ kind: "creature", id: 639, provenance: "loot_window", count: 1 }], "the boss's drop and its roll are one drop");
  assert.deepEqual(rows(ITEMS.linen.itemId), [{ kind: "instance", id: 0, provenance: "loot_window", count: 1 }]);
  assert.deepEqual(rows(FOREVER_RING), [{ kind: "instance", id: 0, provenance: "loot_window", count: 1 }]);
  assert.deepEqual(rows(ITEMS.buckler.itemId), [{ kind: "instance", id: 0, provenance: "loot_window", count: 1 }]);
  assert.deepEqual(rows(ITEMS.ringA.itemId), [{ kind: "instance", id: 0, provenance: "group_roll", count: 1 }], "one roll, seen by two, never on VanCleef");
  assert.deepEqual(rows(ITEMS.ringB.itemId), [{ kind: "instance", id: 0, provenance: "group_roll", count: 1 }],
    "someone else's win is an observation, and its window is the same drop");
  // Every roll stays the player's own record, with its latest outcome.
  assert.deepEqual(withGuildDatabase((db) => db.prepare("SELECT item_id AS itemId, outcome FROM loot_roll_events WHERE member_id = ? ORDER BY started_at").all(ASH.id)
    .map((row) => ({ ...row }))), [{ itemId: ITEMS.staff.itemId, outcome: "offered" }, { itemId: ITEMS.barb.itemId, outcome: "not_won" },
    { itemId: ITEMS.ringA.itemId, outcome: "not_won" }, { itemId: ITEMS.ringB.itemId, outcome: "not_won" }]);
  // Only VanCleef's corpse is a kill in his rate, once however many looted it; only confirmed slots are his public loot.
  const facts = withGuildDatabase((db) => ({
    opportunities: db.prepare("SELECT COUNT(*) AS n FROM loot_opportunities").get().n,
    creatureLoot: db.prepare(`SELECT DISTINCT out.item_id AS itemId FROM game_loot_outputs out JOIN game_loot_observations o ON o.id = out.observation_id
      WHERE o.source_id = 639 ORDER BY out.item_id`).all().map((row) => row.itemId),
  }));
  assert.deepEqual({ ...facts }, { opportunities: 1, creatureLoot: [ITEMS.cape.itemId, ITEMS.staff.itemId] });

  // The public atlas.
  const response = await publicDungeon(request);
  const detail = response.json;
  const boss = sourceOf(detail, (source) => source.boss && source.name === "Edwin VanCleef");
  const pirate = sourceOf(detail, (source) => source.npcIds?.includes(657));
  const dungeon = sourceOf(detail, (source) => source.kind === "unknown");
  assert.equal(itemIn(boss, ITEMS.cape.itemId).confidence, "confirmed");
  assert.equal(evidence(itemIn(boss, ITEMS.cape.itemId), "loot_window"), 1);
  assert.equal(itemIn(boss, ITEMS.staff.itemId).confidence, "confirmed", "a drop no curated list has: a new relationship");
  assert.equal(itemIn(pirate, ITEMS.shield.itemId).confidence, "confirmed");
  assert.equal(dungeon.name, null);
  for (const itemId of [ITEMS.belt.itemId, ITEMS.barb.itemId, FOREVER_RING, ITEMS.buckler.itemId, ITEMS.ringA.itemId, ITEMS.ringB.itemId]) {
    assert.equal(itemIn(dungeon, itemId)?.confidence, "reported", `item ${itemId} on the dungeon`);
    for (const source of detail.sources.filter((entry) => entry.kind !== "unknown")) {
      assert.equal(source.items.some((item) => item.itemId === itemId && item.evidence.some((line) => line.provenance !== "encounter_journal")), false,
        `item ${itemId} never observed on ${source.name}`);
    }
  }
  assert.equal(evidence(itemIn(dungeon, ITEMS.ringA.itemId), "group_roll"), 1);
  assert.equal(evidence(itemIn(dungeon, ITEMS.barb.itemId), "loot_window"), 1);
  const vancleefAtlas = detail.atlas.bosses.find((entry) => entry.npcId === 639);
  assert.ok(vancleefAtlas.loot.includes(`i:${ITEMS.cape.itemId}`));
  assert.equal(vancleefAtlas.loot.includes(`i:${ITEMS.ringA.itemId}`), false);
  // No invented rates, no players.
  assert.equal(JSON.stringify(detail).includes("observedLoot"), false);
  for (const secret of [ASH.id, BRAM.id, "character-rook", "character-thorn", "Live Realm", "run-ash-1", "install-character-rook", "Creature-0-1-36"]) {
    assert.equal(response.text.includes(secret), false, secret);
  }

  // 5. Curated loot is untouched: the journal's rows and the reference tables are as they were.
  assert.deepEqual(withGuildDatabase((db) => db.prepare(`SELECT source_kind, source_id, item_id, provenance, evidence_count, status FROM dungeon_loot_entries
    WHERE provenance IN ('encounter_journal', 'external') ORDER BY id`).all().map((row) => ({ ...row }))), curatedBefore);
  assert.deepEqual(detail.atlas.bosses.map((entry) => ({ name: entry.name, referenceLoot: ids(entry.referenceLoot),
    foreverLoot: ids(entry.foreverLoot) })), referenceBefore);

  // 9. The Forever ring arrived without a name; the website shows its id until the game describes it.
  assert.equal(itemIn(dungeon, FOREVER_RING).nameKnown, false);
  await sent(request, ash.token, { streamKey: `game_item_definition:item:${FOREVER_RING}`, kind: "state", envelope: envelope("game_item_definition", "character-rook", {
    schemaVersion: 1, basis: "base_item_id", reference: `item:${FOREVER_RING}`,
    item: { itemId: FOREVER_RING, name: "Gloomshard Band", qualityId: 3, iconFileDataId: 133345, itemLevel: 24, requiredLevel: 19, bindType: 1, equipLocation: "INVTYPE_FINGER",
      itemClass: { id: 4, name: "Armor" }, itemSubclass: { id: 0, name: "Miscellaneous" },
      tooltip: { source: "GameTooltip", method: "SetHyperlink", complete: true, rendered: true, lines: [{ left: "Gloomshard Band" }, { left: "Binds when picked up" }, { left: "Finger" }, { left: "+4 Agility" }] } },
  }, { capturedAt: 1791763000 }) });
  const enriched = itemIn(sourceOf((await publicDungeon(request)).json, (source) => source.kind === "unknown"), FOREVER_RING);
  assert.deepEqual({ name: enriched.name, nameKnown: enriched.nameKnown, qualityId: enriched.qualityId, slot: enriched.slot },
    { name: "Gloomshard Band", nameKnown: true, qualityId: 3, slot: "Finger" });
  assert.equal(evidence(enriched, "loot_window"), 1, "item facts never add a sighting");

  // What the website renders (frontend/src/Player/Dungeons/__tests__/DungeonObservedLoot.test.jsx):
  // the committed public response must stay what this pipeline serves.
  const served = (await publicDungeon(request)).json;
  const shape = (body) => body.sources.map((source) => ({ kind: source.kind, boss: source.boss, name: source.name, npcIds: source.npcIds,
    items: source.items.map((item) => ({ itemId: item.itemId, name: item.name, confidence: item.confidence,
      evidence: item.evidence.map((line) => [line.provenance, line.evidenceCount]) })) }));
  if (process.env.UPDATE_PIPELINE_FIXTURE === "1") fs.writeFileSync(FRONTEND_FIXTURE, `${JSON.stringify(served, null, 2)}\n`);
  assert.deepEqual(shape(JSON.parse(fs.readFileSync(FRONTEND_FIXTURE, "utf8"))), shape(served),
    "the frontend fixture is stale: rerun this test with UPDATE_PIPELINE_FIXTURE=1");
}));

test("dungeon identity survives ingestion; observations without one are kept and never guessed into a dungeon", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  // The client hid the instance's name (a secret value): the atlas names it.
  const { name, ...nameless } = WAILING;
  assert.equal(name, "Wailing Caverns");
  await sent(request, ash.token, dungeonLoot({ observationId: "w:1791761400.1", observedAt: 1791761400, instance: nameless, outputs: [{ itemId: ITEMS.belt.itemId }] }));
  // An older add-on that sent no instance type: the atlas knows instance 43 as a dungeon.
  const { type, ...untyped } = WAILING;
  assert.equal(type, "party");
  await sent(request, ash.token, mobLoot({ creature: { npcId: 3671, name: "Lady Anacondra" }, serial: 5, instance: untyped, outputs: [{ itemId: ITEMS.ringA.itemId }] }));
  assert.deepEqual(rows(ITEMS.belt.itemId), [{ kind: "instance", id: 0, provenance: "loot_window", count: 1 }]);
  assert.deepEqual(rows(ITEMS.ringA.itemId), [{ kind: "creature", id: 3671, provenance: "loot_window", count: 1 }]);
  assert.deepEqual(withGuildDatabase((db) => ({ ...db.prepare("SELECT instance_id, name, instance_type FROM dungeon_loot_instances").get() })),
    { instance_id: 43, name: "Wailing Caverns", instance_type: "party" });
  const detail = (await publicDungeon(request, 43)).json;
  assert.equal(detail.instance.name, "Wailing Caverns");
  assert.ok(itemIn(sourceOf(detail, (source) => source.kind === "unknown"), ITEMS.belt.itemId));

  const before = withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM dungeon_loot_entries").get().n);
  // No instance at all, or an open-world one: accepted and stored, never in the catalog.
  const lost = await upload(request, ash.token, { ...dungeonLoot({ observationId: "w:1791761900.2", observedAt: 1791761900, instance: null, outputs: [{ itemId: ITEMS.staff.itemId }] }), revision: 1 });
  assert.equal(lost.status, 201, lost.text);
  const roll = await upload(request, ash.token, { ...lootRoll({ characterId: "character-rook", rollKey: "1791761950.1.1", item: ITEMS.staff, startedAt: 1791761950, instance: null }), revision: 1 });
  assert.equal(roll.status, 201, roll.text);
  await sent(request, ash.token, mobLoot({ creature: { npcId: 299, name: "Young Wolf" }, serial: 6, instance: { instanceId: 0, name: "Eastern Kingdoms", type: "none" },
    outputs: [{ itemId: ITEMS.staff.itemId }] }));
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM dungeon_loot_entries").get().n), before);
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM guildweaver_telemetry_records WHERE event_type IN ('dungeon_loot', 'loot_roll')").get().n), 3);
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT instance_id FROM loot_roll_events").get().instance_id), null);
}));

test("stored telemetry and older catalog rows are reused on deploy, read-only, once", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  await sent(request, ash.token, mobLoot({ creature: VANCLEEF, serial: 11, outputs: [{ itemId: ITEMS.cape.itemId }, { itemId: ITEMS.belt.itemId, attribution: "uncertain" }] }));
  await sent(request, ash.token, dungeonLoot({ observationId: "w:1791761500.9", observedAt: 1791761500, outputs: [{ itemId: ITEMS.barb.itemId }] }));
  // As an older server left it: the telemetry is stored, the catalog never received it ...
  withGuildTransaction((db) => {
    db.prepare("DELETE FROM dungeon_loot_entries").run();
    db.prepare("DELETE FROM dungeon_loot_sightings").run();
    // ... and a roll it pinned on the creature a client named.
    db.prepare(`INSERT INTO dungeon_loot_entries (instance_id, difficulty_id, source_kind, source_id, source_name, item_id, provenance, evidence_count,
      first_seen_at, last_seen_at, first_build, last_build, status, revision) VALUES (36, 1, 'creature', 639, 'Edwin VanCleef', ?, 'group_roll', 2,
      '2026-11-01T00:00:00.000Z', '2026-11-02T00:00:00.000Z', '70338', '70338', 'active', 1)`).run(ITEMS.ringA.itemId);
  });
  const digest = telemetryDigest();

  // The deploy's startup phase (src/index.js: observed_loot_backfill).
  const first = withGuildDatabase(backfillObservedDungeonLootInDatabase);
  assert.deepEqual(first, { status: "complete", windows: 1, dungeonLoot: 1, counted: 3, opportunities: 0 });
  assert.equal(withGuildDatabase(backfillObservedDungeonLootInDatabase).status, "already-complete");
  // Forced to run again (its marker removed): nothing is counted twice.
  withGuildTransaction((db) => db.prepare("DELETE FROM app_meta WHERE key = ?").run(OBSERVED_LOOT_BACKFILL_KEY));
  assert.equal(withGuildDatabase(backfillObservedDungeonLootInDatabase).counted, 0);
  assert.equal(telemetryDigest(), digest, "stored telemetry is only read");

  assert.deepEqual(rows(ITEMS.cape.itemId), [{ kind: "creature", id: 639, provenance: "loot_window", count: 1 }]);
  assert.deepEqual(rows(ITEMS.belt.itemId), [{ kind: "instance", id: 0, provenance: "loot_window", count: 1 }]);
  assert.deepEqual(rows(ITEMS.barb.itemId), [{ kind: "instance", id: 0, provenance: "loot_window", count: 1 }]);
  // The old pinned roll is read as the dungeon's, its row left as it was.
  assert.deepEqual(rows(ITEMS.ringA.itemId), [{ kind: "creature", id: 639, provenance: "group_roll", count: 2 }]);
  const detail = (await publicDungeon(request)).json;
  const dungeon = sourceOf(detail, (source) => source.kind === "unknown");
  assert.equal(itemIn(dungeon, ITEMS.ringA.itemId).confidence, "reported");
  assert.equal(evidence(itemIn(dungeon, ITEMS.ringA.itemId), "group_roll"), 2);
  assert.equal(itemIn(sourceOf(detail, (source) => source.name === "Edwin VanCleef"), ITEMS.ringA.itemId), null);
  assert.equal(itemIn(sourceOf(detail, (source) => source.name === "Edwin VanCleef"), ITEMS.cape.itemId).confidence, "confirmed");
}));
