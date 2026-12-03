import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { guildDatabaseFile, withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { applyObservedLootRecoveryInDatabase, scanObservedLootInDatabase } from "../src/Loot/observedLootRecovery.js";
import { withHttpApp } from "../testSupport/httpHarness.js";
import { BUILD, DEADMINES, ITEMS, connect, mobLootFixture, post, seedItems } from "../testSupport/lootHarness.js";

// The historical recovery (scripts/recoverObservedDungeonLoot.mjs): a dry run
// writes nothing and names nobody; --apply goes through the live projection
// and is idempotent.

const SCRIPT = fileURLToPath(new URL("../scripts/recoverObservedDungeonLoot.mjs", import.meta.url));
const ASH = { id: "discord-recovery-ash", username: "ashrecovery" };

let serial = 0;
function corpse(request, token, { npcId = 639, name = "Edwin VanCleef", items, instance = DEADMINES }) {
  serial += 1;
  const guid = `Creature-0-1-${instance.instanceId}-3-${npcId}-${String(700000 + serial)}`;
  const envelope = structuredClone(mobLootFixture);
  Object.assign(envelope, { characterId: "character-rook", gameBuild: BUILD, capturedAt: 1791761400 + serial });
  envelope.payload.observationId = guid;
  envelope.payload.source = { guid, npcId, name, kind: "creature" };
  envelope.payload.outputs = items.map((itemId) => ({ itemId, quantity: 1, isQuestItem: false }));
  envelope.payload.context = { ...envelope.payload.context, instance };
  envelope.payload.capture = { ...envelope.payload.capture, inspection: "complete", slotCount: items.length };
  return post(request, token, { streamKey: `mob_loot:character-rook:${guid}`, kind: "event", revision: 1, envelope }).then((response) => Object.assign(response, { guid }));
}

const state = () => withGuildDatabase((db) => ({
  entries: db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(evidence_count), 0) AS evidence FROM dungeon_loot_entries").get(),
  opportunities: db.prepare("SELECT COUNT(*) AS n FROM loot_opportunities").get().n,
}));

test("recovery finds stored dungeon loot the catalog and rates never received, and applies it once", () => withHttpApp(async ({ request }) => {
  seedItems();
  const ash = await connect(request, ASH);
  // Live: projected at once, nothing to recover.
  const live = await corpse(request, ash.token, { items: [ITEMS.barb.itemId] });
  assert.equal(live.status, 201, live.text);
  // An older add-on that did not label the dungeon: this server reads the
  // atlas dungeon from its instance id, as the recovery does.
  const { type, ...unlabelled } = DEADMINES;
  assert.equal(type, "party");
  const old = await corpse(request, ash.token, { items: [ITEMS.cape.itemId], instance: unlabelled });
  assert.equal(old.status, 201, old.text);
  const capeRows = () => withGuildDatabase((db) => db.prepare("SELECT source_kind, source_id, evidence_count FROM dungeon_loot_entries WHERE item_id = ?")
    .all(ITEMS.cape.itemId).map((row) => ({ ...row })));
  assert.deepEqual(capeRows(), [{ source_kind: "creature", source_id: 639, evidence_count: 1 }]);
  // An older server stored that window but never projected it into the catalog.
  withGuildTransaction((db) => {
    db.prepare("DELETE FROM dungeon_loot_entries WHERE item_id = ?").run(ITEMS.cape.itemId);
    db.prepare("DELETE FROM dungeon_loot_sightings").run();
  });
  // A kill recorded before the observed rates existed (migration 25 had no backfill).
  withGuildTransaction((db) => db.prepare("DELETE FROM loot_opportunities").run());
  // Open-world loot is never dungeon loot.
  await corpse(request, ash.token, { npcId: 1, name: "Wolf", items: [ITEMS.linen.itemId], instance: { instanceId: 0, name: "Elwynn", type: "none" } });

  const before = JSON.stringify(state());
  const file = guildDatabaseFile();
  const readOnly = new DatabaseSync(file, { readOnly: true });
  let report;
  try {
    report = scanObservedLootInDatabase(readOnly);
    assert.throws(() => readOnly.exec("CREATE TABLE written (a)"), /readonly|read-only/i, "the dry run cannot write");
  } finally {
    readOnly.close();
  }
  assert.equal(JSON.stringify(state()), before, "a scan writes nothing");
  assert.equal(report.scanned.mobLootRecords, 3);
  assert.equal(report.scanned.outsideDungeons, 1);
  assert.equal(report.scanned.inferredInstance, 1);
  assert.deepEqual(report.missing, { windowEntries: 1, unattributedEntries: 0, opportunities: 2, dungeonLootObservations: 0 });
  const [cape] = report.candidates;
  assert.deepEqual({ itemId: cape.itemId, confidence: cape.confidence, reason: cape.reason, source: cape.source, evidence: cape.evidence }, {
    itemId: ITEMS.cape.itemId, confidence: "confirmed", reason: "loot_window_not_in_catalog",
    source: { kind: "creature", npcId: 639, name: "Edwin VanCleef", boss: true }, evidence: { corpses: 1, observers: 1, builds: ["70338"] },
  });
  const { work, ...printable } = report;
  const text = JSON.stringify(printable);
  for (const secret of [ASH.id, ASH.username, "character-rook", live.guid, old.guid, "Live Realm", "install-fixture"]) assert.equal(text.includes(secret), false, secret);

  // The CLI's dry run says the same, and still writes nothing.
  const cli = JSON.parse(execFileSync(process.execPath, [SCRIPT, "--db", file, "--json"], { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" } }));
  assert.equal(cli.mode, "dry-run");
  assert.deepEqual(cli.missing, report.missing);
  assert.equal(JSON.stringify(state()), before);
  // It refuses to write where production runs.
  assert.throws(() => execFileSync(process.execPath, [SCRIPT, "--db", file, "--apply"], { encoding: "utf8", stdio: "pipe", env: { ...process.env, NODE_ENV: "production" } }),
    /Refusing to write/);

  const applied = withGuildDatabase((db) => applyObservedLootRecoveryInDatabase(db, report));
  assert.deepEqual(applied, { windows: 1, dungeonLoot: 0, counted: 1, opportunities: 2 });
  assert.deepEqual(capeRows(), [{ source_kind: "creature", source_id: 639, evidence_count: 1 }]);
  // Nothing left, and applying again changes nothing.
  const again = withGuildDatabase((db) => scanObservedLootInDatabase(db));
  assert.deepEqual(again.missing, { windowEntries: 0, unattributedEntries: 0, opportunities: 0, dungeonLootObservations: 0 });
  const settled = JSON.stringify(state());
  withGuildDatabase((db) => applyObservedLootRecoveryInDatabase(db, report));
  assert.equal(JSON.stringify(state()), settled, "applying the same report twice counts nothing twice");
}));
