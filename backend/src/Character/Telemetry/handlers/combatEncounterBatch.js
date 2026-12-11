import { COMBAT_EVENT_TYPE, COMBAT_PAYLOAD_SCHEMA_VERSIONS, validCombatBatch } from "../../../CombatLab/combatEncounterModel.js";
import { recordCombatEncounterBatchInDatabase } from "../../../CombatLab/combatEncounterRepository.js";

// combat_encounter_batch: up to 25 combat encounter summaries from the
// Bridge's combat log reader (docs/combat-lab/contracts.md, C1). Personal
// data: stored against the uploading account's own character only. A batch
// that is not a batch is refused; an unknown payloadSchemaVersion is kept as
// a raw record and ignored; a bad encounter is skipped, the rest are stored.
export const combatEncounterBatchTelemetryHandler = {
  eventType: COMBAT_EVENT_TYPE,
  validate({ kind, envelope, payloadSchemaVersion }) {
    if (kind !== "event") return { ok: false, error: "invalid_combat_encounter_batch" };
    if (!COMBAT_PAYLOAD_SCHEMA_VERSIONS.includes(Number(payloadSchemaVersion))) return { ok: true };
    if (!String(envelope?.characterId || "").trim()) return { ok: false, error: "telemetry_character_id_required" };
    return validCombatBatch(envelope?.payload) ? { ok: true } : { ok: false, error: "invalid_combat_encounter_batch" };
  },
  canonicalize({ envelope }) {
    return envelope.payload;
  },
  recordEvent: recordCombatEncounterBatchInDatabase,
};
