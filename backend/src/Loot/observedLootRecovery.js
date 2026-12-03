// Historical recovery of dungeon loot evidence (scripts/recoverObservedDungeonLoot.mjs,
// docs/observed-dungeon-loot.md, "Recovering older observations").
//
// Finds dungeon loot that stored telemetry proves but the catalog
// (dungeon_loot_entries) or the observed drop rates (loot_opportunities)
// never received: corpses recorded before those tables existed, windows
// whose instance the add-on did not yet label as a dungeon, and the like.
//
// scanObservedLootInDatabase only reads. applyObservedLootRecoveryInDatabase
// projects what the scan found through the live ingestion functions
// (projectLootWindowInDatabase, recordLootOpportunityInDatabase), which
// count each corpse once, so running it twice changes nothing the second
// time. Reports name no player, character, account or GUID: only counts.

import { createHash } from "node:crypto";

import { loadAtlas } from "../Atlas/atlasData.js";
import { parseTelemetryJson } from "../Character/Telemetry/telemetryJson.js";
import { gameBuildKey } from "../GameData/gameDataCatalog.js";
import { gameInteger, gameText, validMobLoot } from "../GameData/publicGameDataModel.js";
import { outputsByAttribution } from "./lootAttribution.js";
import { projectLootWindowInDatabase, recordDungeonLootInDatabase } from "./lootCatalogRepository.js";
import { observedDungeon } from "./dungeonIdentity.js";
import { validDungeonLoot } from "./lootModel.js";
import { atlasCreatureIds, recordLootOpportunityInDatabase } from "./lootObservationRepository.js";

const hash = (parts) => createHash("sha256").update(parts.map((part) => String(part ?? "")).join("\u001f")).digest("hex");

const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

// Atlas dungeons by instance id, with the type the catalog uses.
function atlasInstances() {
  const out = new Map();
  for (const dungeon of loadAtlas().atlas.dungeons) {
    out.set(Number(dungeon.instanceId), { name: dungeon.name, type: dungeon.kind === "raid" ? "raid" : "party",
      bosses: new Set(dungeon.bosses.map((boss) => Number(boss.npcId)).filter(Boolean)),
      bossNames: new Map(dungeon.bosses.filter((boss) => boss.npcId).map((boss) => [Number(boss.npcId), boss.name])) });
  }
  return out;
}

// The window's instance as the catalog needs it, read as live ingestion
// reads it (Loot/dungeonIdentity.js). Null outside dungeons.
const instanceOf = (raw) => observedDungeon(raw);

function decode(row) {
  return parseTelemetryJson(row.envelope_json, null);
}

function isoOf(capturedAt) {
  const number = Number(capturedAt);
  const at = new Date(Number.isFinite(number) ? (number > 1e11 ? number : number * 1000) : capturedAt);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

// Every stored mob_loot window inside a dungeon, newest record per corpse
// and observer, with what the catalog and the rates lack of it.
export function scanObservedLootInDatabase(db, { limit = Infinity } = {}) {
  const atlas = atlasInstances();
  const creatures = atlasCreatureIds();
  const report = {
    schemaVersion: 1,
    scanned: { mobLootRecords: 0, dungeonLootRecords: 0, invalid: 0, outsideDungeons: 0, inferredInstance: 0, corpses: 0 },
    missing: { windowEntries: 0, unattributedEntries: 0, opportunities: 0, dungeonLootObservations: 0 },
    candidates: [],
    // Kept for --apply, never printed: the records to project again.
    work: [],
  };
  if (!tableExists(db, "guildweaver_telemetry_records")) return report;
  const hasEntries = tableExists(db, "dungeon_loot_entries");
  const hasOpportunities = tableExists(db, "loot_opportunities");
  const entry = hasEntries ? db.prepare(`SELECT 1 FROM dungeon_loot_entries WHERE instance_id = ? AND difficulty_id = ? AND source_kind = ? AND source_id = ?
    AND item_id = ? AND provenance = 'loot_window' LIMIT 1`) : null;
  const opportunity = hasOpportunities ? db.prepare("SELECT 1 FROM loot_opportunities WHERE opportunity_key = ?") : null;
  const candidates = new Map();
  const corpses = new Set();
  const rows = db.prepare(`SELECT id, member_id, envelope_json FROM guildweaver_telemetry_records WHERE event_type = 'mob_loot' AND kind = 'event'
    ORDER BY received_at DESC, id DESC`).iterate();
  for (const row of rows) {
    if (report.scanned.mobLootRecords >= limit) break;
    report.scanned.mobLootRecords += 1;
    const envelope = decode(row);
    if (!envelope || !validMobLoot({ kind: "event", envelope, payloadSchemaVersion: envelope.payloadSchemaVersion })) {
      report.scanned.invalid += 1;
      continue;
    }
    const payload = envelope.payload;
    const place = instanceOf(payload.context?.instance);
    if (!place) {
      report.scanned.outsideDungeons += 1;
      continue;
    }
    if (place.inferred) report.scanned.inferredInstance += 1;
    const { instance } = place;
    const build = gameBuildKey(envelope.gameBuild);
    const corpseKey = hash(["corpse", build, envelope.region, envelope.realm, payload.source.guid]);
    const observerKey = hash(["observer", row.member_id]);
    corpses.add(corpseKey);
    const npcId = Number(payload.source.npcId);
    const { confirmed, unconfirmed } = outputsByAttribution(payload);
    const at = isoOf(envelope.capturedAt);
    const note = (key, fields) => {
      const candidate = candidates.get(key) || { ...fields, corpses: new Set(), observers: new Set(), builds: new Set(), firstSeenAt: at, lastSeenAt: at };
      candidate.corpses.add(corpseKey);
      candidate.observers.add(observerKey);
      if (build) candidate.builds.add(build);
      if (at && (!candidate.firstSeenAt || at < candidate.firstSeenAt)) candidate.firstSeenAt = at;
      if (at && (!candidate.lastSeenAt || at > candidate.lastSeenAt)) candidate.lastSeenAt = at;
      candidates.set(key, candidate);
    };
    const missingWindow = confirmed.map((output) => gameInteger(output.itemId, 1))
      .filter((itemId) => itemId && !(entry && entry.get(instance.instanceId, instance.difficultyId, "creature", npcId, itemId)));
    const missingUnattributed = unconfirmed.map((output) => gameInteger(output.itemId, 1))
      .filter((itemId) => itemId && !(entry && entry.get(instance.instanceId, instance.difficultyId, "instance", 0, itemId)));
    const quest = new Set(payload.outputs.filter((output) => output?.isQuestItem === true).map((output) => gameInteger(output.itemId, 1)));
    const dungeon = atlas.get(instance.instanceId);
    const sourceFields = { instanceId: instance.instanceId, dungeon: instance.name || dungeon?.name || null, difficultyId: instance.difficultyId };
    for (const itemId of missingWindow) {
      if (quest.has(itemId)) continue;
      note(`w:${instance.instanceId}:${instance.difficultyId}:${npcId}:${itemId}`, { ...sourceFields, itemId, confidence: "confirmed", reason: "loot_window_not_in_catalog",
        source: { kind: "creature", npcId, name: gameText(payload.source.name, 120) || dungeon?.bossNames.get(npcId) || null, boss: Boolean(dungeon?.bosses.has(npcId)) } });
    }
    for (const itemId of missingUnattributed) {
      if (quest.has(itemId)) continue;
      note(`u:${instance.instanceId}:${instance.difficultyId}:${itemId}`, { ...sourceFields, itemId, confidence: "reported", reason: "unattributed_sighting_not_in_catalog",
        source: { kind: "unknown", npcId: null, name: null, boss: false } });
    }
    const missingOpportunity = creatures.has(npcId) && build && opportunity && !opportunity.get(corpseKey);
    if (missingOpportunity) note(`o:${corpseKey}`, { ...sourceFields, itemId: null, confidence: "confirmed", reason: "kill_not_in_observed_rates",
      source: { kind: "creature", npcId, name: gameText(payload.source.name, 120) || dungeon?.bossNames.get(npcId) || null, boss: Boolean(dungeon?.bosses.has(npcId)) } });
    if (missingWindow.length || missingUnattributed.length || missingOpportunity) {
      report.work.push({ envelope: place.inferred ? { ...envelope, payload: { ...payload, context: { ...payload.context, instance } } } : envelope,
        memberId: row.member_id, itemIds: missingWindow, unattributed: missingUnattributed.length > 0, opportunity: Boolean(missingOpportunity) });
    }
  }
  report.scanned.corpses = corpses.size;
  scanDungeonLoot(db, report, { atlas, limit, note: (key, fields, at, observer, build, observation) => {
    const candidate = candidates.get(key) || { ...fields, corpses: new Set(), observers: new Set(), builds: new Set(), firstSeenAt: at, lastSeenAt: at };
    candidate.corpses.add(observation);
    candidate.observers.add(observer);
    if (build) candidate.builds.add(build);
    if (at && (!candidate.firstSeenAt || at < candidate.firstSeenAt)) candidate.firstSeenAt = at;
    if (at && (!candidate.lastSeenAt || at > candidate.lastSeenAt)) candidate.lastSeenAt = at;
    candidates.set(key, candidate);
  } });
  for (const candidate of candidates.values()) {
    if (candidate.reason === "loot_window_not_in_catalog") report.missing.windowEntries += 1;
    else if (candidate.reason === "unattributed_sighting_not_in_catalog") report.missing.unattributedEntries += 1;
    else if (candidate.reason === "kill_not_in_observed_rates") report.missing.opportunities += 1;
  }
  report.candidates = [...candidates.values()].filter((candidate) => candidate.reason !== "kill_not_in_observed_rates").map(({ corpses: seen, observers, builds, ...rest }) => ({
    ...rest, evidence: { corpses: seen.size, observers: observers.size, builds: [...builds].sort() },
  })).sort((a, b) => a.instanceId - b.instanceId || a.difficultyId - b.difficultyId || String(a.source.npcId ?? "").localeCompare(String(b.source.npcId ?? "")) || a.itemId - b.itemId);
  return report;
}

// Stored dungeon_loot observations (items with no readable source) whose
// observation the catalog never counted. Each becomes, at most, a sighting
// in the dungeon under no source; "corpses" in their evidence counts
// observations, since they have no corpse.
function scanDungeonLoot(db, report, { atlas, limit, note }) {
  const counted = tableExists(db, "dungeon_loot_sightings") ? db.prepare("SELECT 1 FROM dungeon_loot_sightings WHERE sighting_key = ?") : null;
  const rows = db.prepare(`SELECT id, member_id, character_id, envelope_json FROM guildweaver_telemetry_records WHERE event_type = 'dungeon_loot' AND kind = 'event'
    ORDER BY received_at DESC, id DESC`).iterate();
  for (const row of rows) {
    if (report.scanned.dungeonLootRecords >= limit) break;
    report.scanned.dungeonLootRecords += 1;
    const envelope = decode(row);
    if (!envelope || !validDungeonLoot({ kind: "event", envelope, payloadSchemaVersion: envelope.payloadSchemaVersion })) {
      report.scanned.invalid += 1;
      continue;
    }
    const payload = envelope.payload;
    const place = instanceOf(payload.context?.instance);
    if (!place) {
      report.scanned.outsideDungeons += 1;
      continue;
    }
    const characterId = String(envelope.characterId || row.character_id || "");
    // The same key live ingestion writes for this observer and observation.
    const observerKey = createHash("sha256").update(JSON.stringify(["dungeon_loot", String(row.member_id), characterId, payload.observationId])).digest("hex");
    if (counted && counted.get(observerKey)) continue;
    if (place.inferred) report.scanned.inferredInstance += 1;
    const { instance } = place;
    const build = gameBuildKey(envelope.gameBuild);
    const at = isoOf(payload.capture?.observedAt ?? envelope.capturedAt);
    report.missing.dungeonLootObservations += 1;
    for (const output of payload.outputs) {
      const itemId = gameInteger(output?.itemId, 1);
      if (!itemId || output.isQuestItem === true) continue;
      note(`d:${instance.instanceId}:${instance.difficultyId}:${itemId}`, { instanceId: instance.instanceId, dungeon: instance.name || atlas.get(instance.instanceId)?.name || null,
        difficultyId: instance.difficultyId, itemId, confidence: "reported", reason: `dungeon_loot_${payload.evidence}_not_counted`,
        source: { kind: "unknown", npcId: null, name: null, boss: false } }, at, hash(["observer", row.member_id]), build, observerKey);
    }
    report.work.push({ dungeonLoot: true, envelope: place.inferred ? { ...envelope, payload: { ...payload, context: { ...payload.context, instance } } } : envelope,
      memberId: row.member_id, rawCharacterId: characterId });
  }
}

// Projects what a scan found, through the live ingestion functions. Needs a
// writable, migrated database (dungeon_loot_sightings). `onApplied(db,
// applied)` runs inside the same transaction.
export function applyObservedLootRecoveryInDatabase(db, report, { onApplied = null } = {}) {
  if (!tableExists(db, "dungeon_loot_sightings")) throw new Error("This database has not been migrated to version 32 (dungeon_loot_sightings).");
  const applied = { windows: 0, dungeonLoot: 0, counted: 0, opportunities: 0 };
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const work of report.work) {
      if (work.dungeonLoot) {
        const result = recordDungeonLootInDatabase(db, { envelope: work.envelope, memberId: work.memberId, rawCharacterId: work.rawCharacterId });
        applied.dungeonLoot += 1;
        applied.counted += result.counted || 0;
        continue;
      }
      if (work.itemIds.length || work.unattributed) {
        const result = projectLootWindowInDatabase(db, { envelope: work.envelope, itemIds: work.itemIds, includeUnconfirmed: work.unattributed,
          memberId: work.memberId });
        applied.windows += 1;
        applied.counted += result.counted || 0;
      }
      if (work.opportunity && recordLootOpportunityInDatabase(db, { envelope: work.envelope, memberId: work.memberId })) applied.opportunities += 1;
    }
    if (onApplied) onApplied(db, applied);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return applied;
}

// The recovery, once, when the server starts (src/index.js, before the first
// request): stored telemetry that live ingestion never projected into the
// catalog and the observed rates is projected now, with the same functions
// and the same once-per-corpse and once-per-observation counting, so what
// is already counted is never counted again. Stored telemetry is only read.
// The key records that it ran (and what it did); a later change to what
// the recovery finds gives it a new key.
export const OBSERVED_LOOT_BACKFILL_KEY = "observed_dungeon_loot_backfill_v1";

export function backfillObservedDungeonLootInDatabase(db) {
  if (!tableExists(db, "app_meta") || !tableExists(db, "dungeon_loot_sightings")) return { status: "not-migrated" };
  if (db.prepare("SELECT 1 FROM app_meta WHERE key = ?").get(OBSERVED_LOOT_BACKFILL_KEY)) return { status: "already-complete" };
  const report = scanObservedLootInDatabase(db);
  const applied = applyObservedLootRecoveryInDatabase(db, report, { onApplied: (target, result) => target.prepare(`INSERT INTO app_meta (key, value, updated_at)
    VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING`).run(OBSERVED_LOOT_BACKFILL_KEY, JSON.stringify({ scanned: report.scanned, applied: result }), new Date().toISOString()) });
  return { status: "complete", ...applied };
}
