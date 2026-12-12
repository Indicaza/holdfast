import { readArchiveIngestionGate } from "../../../Archive/ingestionGate.js";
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

// The storage controller's reasons that are about the disk itself. Combat
// summaries are not Auction House data, so the Auction House budget and the
// archive backlog do not stop them; a disk that is running out does.
export const COMBAT_PAUSE_REASONS = Object.freeze(["disk_low", "runway_short", "wal_large"]);
// As auction_scan: how long a paused answer asks the uploader to wait.
export const COMBAT_PAUSED_RETRY_SECONDS = 900;

// Whether a combat_encounter_batch may be ingested now, decided before
// anything is persisted. Paused only while the storage controller has
// paused ingestion for one of COMBAT_PAUSE_REASONS; throttled is admitted
// (summaries are small and capped per character). A gate that cannot be
// read says nothing about the disk and does not stop combat uploads.
export function combatEncounterAdmission({ readGate = readArchiveIngestionGate } = {}) {
  let gate;
  try {
    gate = readGate();
  } catch {
    return { allowed: true, state: "unknown", reason: "gate_unavailable" };
  }
  const paused = gate?.state === "paused" && COMBAT_PAUSE_REASONS.includes(gate.reason);
  return { allowed: !paused, state: gate?.state ?? "normal", reason: gate?.reason ?? "ok" };
}
