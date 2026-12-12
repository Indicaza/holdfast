import { mobLootTelemetryHandler } from "./handlers/mobLoot.js";
import { gameItemDefinitionTelemetryHandler } from "./handlers/gameItemDefinition.js";
import { characterTelemetryHandler } from "./handlers/character.js";
import { equipmentTelemetryHandler } from "./handlers/equipment.js";
import { gatheringLootTelemetryHandler } from "./handlers/gatheringLoot.js";
import { farmingSessionTelemetryHandler } from "./handlers/farmingSession.js";
import { dungeonRunTelemetryHandler } from "./handlers/dungeonRun.js";
import { auctionScanTelemetryHandler } from "./handlers/auctionScan.js";
import { inventorySnapshotTelemetryHandler } from "./handlers/inventorySnapshot.js";
import { professionSnapshotTelemetryHandler } from "./handlers/professionSnapshot.js";
import { professionsTelemetryHandler } from "./handlers/professions.js";
import { statsTelemetryHandler } from "./handlers/stats.js";
import { talentsTelemetryHandler } from "./handlers/talents.js";
import { lootRollTelemetryHandler } from "./handlers/lootRoll.js";
import { dungeonLootTelemetryHandler } from "./handlers/dungeonLoot.js";
import { lootCatalogSnapshotTelemetryHandler } from "./handlers/lootCatalogSnapshot.js";
import { questStateTelemetryHandler } from "./handlers/questState.js";
import { combatEncounterBatchTelemetryHandler } from "./handlers/combatEncounterBatch.js";

const handlers = new Map(
  [
    characterTelemetryHandler,
    statsTelemetryHandler,
    equipmentTelemetryHandler,
    professionsTelemetryHandler,
    professionSnapshotTelemetryHandler,
    talentsTelemetryHandler,
    inventorySnapshotTelemetryHandler,
    gatheringLootTelemetryHandler,
    farmingSessionTelemetryHandler,
    dungeonRunTelemetryHandler,
    auctionScanTelemetryHandler,
    mobLootTelemetryHandler,
    gameItemDefinitionTelemetryHandler,
    lootRollTelemetryHandler,
    dungeonLootTelemetryHandler,
    lootCatalogSnapshotTelemetryHandler,
    questStateTelemetryHandler,
    combatEncounterBatchTelemetryHandler,
  ].map((handler) => [handler.eventType, handler]),
);

export function telemetryHandlerFor(eventType) {
  return handlers.get(String(eventType || "").trim()) || null;
}

export function validateTelemetryDomain(record) {
  const handler = telemetryHandlerFor(record?.eventType);
  if (!handler) return { ok: true, handler: null };
  const result = handler.validate(record);
  return result.ok ? { ok: true, handler } : { ...result, handler };
}

export function canonicalTelemetryPayload(record) {
  const handler = telemetryHandlerFor(record?.eventType);
  return handler ? handler.canonicalize(record) : record?.envelope?.payload;
}

export function knownTelemetryEventTypes() {
  return [...handlers.keys()];
}
