// Stores combat_encounter_batch summaries (docs/combat-lab/contracts.md, C1)
// in combat_encounters and keeps them bounded.
//
// - Keyed by (character, encounterKey). A resend changes nothing; a summary
//   sent again only replaces the stored one when it parsed more log lines.
// - At most DAILY_CAP new encounters per character per UTC day (by receipt),
//   and CHARACTER_CAP stored per character: the oldest non-boss encounters go
//   first, then the oldest bosses.
// - A batch for a character the website does not know yet waits in its raw
//   telemetry record and is replayed when the character is created
//   (replayPendingCombatEncountersInDatabase, called from the read model's
//   replay). Raw combat records are bounded per device: the newest
//   RAW_BATCHES_PER_DEVICE processed batches, and separately the newest
//   PENDING_BATCHES_PER_DEVICE still waiting for their character.
// - dungeonRunId is a hint: it is kept only when it names a run of the same
//   character. Otherwise the encounter is matched to a run of that character
//   whose window (±120 s) contains its start, in the same instance when both
//   know it. A run that arrives after its encounters links them then.

import { gunzipSync, gzipSync } from "node:zlib";
import { telemetryPayloadSchemaVersion } from "../Character/Telemetry/envelope.js";
import { parseTelemetryJson } from "../Character/Telemetry/telemetryJson.js";
import { dungeonRunKey } from "../Dungeon/dungeonRunModel.js";
import { COMBAT_EVENT_TYPE, COMBAT_PAYLOAD_SCHEMA_VERSIONS, batchIdOf, sanitizeEncounter } from "./combatEncounterModel.js";

export const CHARACTER_CAP = 2000;
export const DAILY_CAP = 500;
export const RAW_BATCHES_PER_DEVICE = 50;
export const PENDING_BATCHES_PER_DEVICE = 200;
export const DUNGEON_WINDOW_SECONDS = 120;
// Summaries are a few KB; above this they are stored gzip (like
// character_sections' large payloads), below it as plain JSON text.
export const SUMMARY_COMPRESS_OVER_BYTES = 1024;

const MAX_REJECTIONS_REPORTED = 10;

function text(value, max = 160) {
  return String(value ?? "").trim().slice(0, max);
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

export function encodeSummary(summary) {
  const json = JSON.stringify(summary);
  return Buffer.byteLength(json, "utf8") > SUMMARY_COMPRESS_OVER_BYTES ? gzipSync(json) : json;
}

export function decodeSummary(stored) {
  try {
    if (stored === null || stored === undefined) return null;
    return JSON.parse(typeof stored === "string" ? stored : gunzipSync(Buffer.from(stored)).toString("utf8"));
  } catch {
    return null;
  }
}

function gameBuildOf(envelope) {
  const build = envelope?.gameBuild;
  if (!build || typeof build !== "object") return "";
  return text([build.version, build.build].filter((part) => typeof part === "string" || Number.isFinite(part)).join("."), 40);
}

function observedAtOf(envelope, receivedAt) {
  const captured = Number(envelope?.capturedAt);
  if (Number.isFinite(captured) && captured > 0) {
    const date = new Date(captured < 100_000_000_000 ? captured * 1000 : captured);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return receivedAt;
}

// The website character this batch belongs to: the uploader's own, through
// the alias the transport resolved. Never another account's.
function ownedCharacterId(db, memberId, canonicalCharacterId) {
  if (!canonicalCharacterId) return null;
  const row = db.prepare("SELECT id FROM characters WHERE id = ? AND member_id = ?").get(text(canonicalCharacterId, 200), text(memberId));
  return row?.id || null;
}

// Every addon character id of this website character (several computers).
function rawCharacterIds(db, memberId, characterId, rawCharacterId) {
  const ids = new Set(rawCharacterId ? [text(rawCharacterId, 240)] : []);
  if (tableExists(db, "guildweaver_character_aliases")) {
    for (const row of db.prepare("SELECT DISTINCT raw_character_id FROM guildweaver_character_aliases WHERE member_id = ? AND character_id = ?")
      .all(text(memberId), characterId)) ids.add(row.raw_character_id);
  }
  return [...ids].filter(Boolean);
}

function dungeonRunFor(db, { memberId, rawIds, summary }) {
  if (!rawIds.length || !tableExists(db, "dungeon_runs")) return null;
  const inList = rawIds.map(() => "?").join(", ");
  if (summary.dungeonRunId) {
    const hinted = db.prepare(`SELECT run_id FROM dungeon_runs WHERE member_id = ? AND run_id = ? AND raw_character_id IN (${inList}) LIMIT 1`)
      .get(text(memberId), summary.dungeonRunId, ...rawIds);
    if (hinted) return hinted.run_id;
  }
  const start = Math.floor(Date.parse(summary.startedAt) / 1000);
  const zoneInstance = summary.zone?.instanceId ?? null;
  const candidates = db.prepare(`
    SELECT run_id, instance_id FROM dungeon_runs
    WHERE member_id = ? AND raw_character_id IN (${inList})
      AND started_at - ? <= ? AND COALESCE(ended_at, last_active_at, started_at + duration_seconds) + ? >= ?
    ORDER BY started_at DESC, id DESC LIMIT 10
  `).all(text(memberId), ...rawIds, DUNGEON_WINDOW_SECONDS, start, DUNGEON_WINDOW_SECONDS, start);
  const sameInstance = candidates.find((run) => zoneInstance !== null && run.instance_id === zoneInstance);
  if (sameInstance) return sameInstance.run_id;
  const compatible = candidates.find((run) => zoneInstance === null || run.instance_id === null);
  return compatible ? compatible.run_id : null;
}

function rowValues(summary, { characterId, batchId, envelope, payloadSchemaVersion, receivedAt, dungeonRunId }) {
  const c = summary.completeness;
  return {
    character_id: characterId, encounter_key: summary.encounterKey, batch_id: batchId,
    started_at: summary.startedAt, ended_at: summary.endedAt, duration_ms: summary.durationMs,
    kind: summary.kind, outcome: summary.outcome, tags: JSON.stringify(summary.tags),
    encounter_id: summary.encounter?.encounterId ?? null, encounter_name: summary.encounter?.name || "",
    zone_instance_id: summary.zone?.instanceId ?? null, zone_name: summary.zone?.name || "",
    dungeon_run_id: dungeonRunId, player_level: summary.player.level, class_id: summary.player.classId, role: summary.player.role,
    dps: summary.rates.dps, hps: summary.rates.hps, dtps: summary.rates.dtps,
    damage_done: summary.totals.damageDone, healing_done: summary.totals.healingDone, damage_taken: summary.totals.damageTaken,
    deaths: summary.totals.deaths, lines_parsed: c.linesParsed, lines_unparsed: c.linesUnparsed, truncated: c.truncated,
    missing_start: c.missingStart ? 1 : 0, missing_end: c.missingEnd ? 1 : 0, advanced: c.advanced ? 1 : 0,
    player_identified: c.playerIdentified ? 1 : 0,
    game_build: gameBuildOf(envelope), realm: text(envelope?.realm, 120), observed_at: observedAtOf(envelope, receivedAt),
    received_at: receivedAt, updated_at: receivedAt, payload_schema_version: payloadSchemaVersion,
    summary_json: encodeSummary(summary),
  };
}

// Keeps the newest raw combat batches of a device. Every batch is unique, so
// the per-stream bound never applies, and these records are large. A batch
// still waiting for its character (its record names no character of the
// account) is not counted against that: pending batches have their own,
// larger bound (oldest dropped, logged), so they survive until the character
// appears however much else the device sends meanwhile.
const PENDING = `NOT EXISTS (SELECT 1 FROM characters c WHERE c.id = r.character_id AND c.member_id = r.member_id)`;

export function pruneCombatRawRecordsInDatabase(db, deviceId, { keep = RAW_BATCHES_PER_DEVICE, keepPending = PENDING_BATCHES_PER_DEVICE } = {}) {
  const device = text(deviceId);
  const prune = (pending, limit) => db.prepare(`
    DELETE FROM guildweaver_telemetry_records WHERE id IN (
      SELECT r.id FROM guildweaver_telemetry_records r
      WHERE r.device_id = ? AND r.event_type = ? AND ${pending ? "" : "NOT "}${PENDING}
      ORDER BY r.received_at DESC, r.id DESC LIMIT -1 OFFSET ?
    )
  `).run(device, COMBAT_EVENT_TYPE, limit).changes;
  const processed = prune(false, keep);
  const pending = prune(true, keepPending);
  if (pending) {
    console.warn(JSON.stringify({ event: "combat_pending_batches_dropped", deviceId: device, dropped: pending, kept: keepPending }));
  }
  return { processed, pending };
}

// Oldest non-boss encounters first, then the oldest bosses.
export function pruneCharacterEncountersInDatabase(db, characterId, cap = CHARACTER_CAP) {
  const { count } = db.prepare("SELECT COUNT(*) AS count FROM combat_encounters WHERE character_id = ?").get(characterId);
  if (count <= cap) return 0;
  return db.prepare(`
    DELETE FROM combat_encounters WHERE id IN (
      SELECT id FROM combat_encounters WHERE character_id = ?
      ORDER BY (kind = 'boss') ASC, started_at ASC, id ASC LIMIT ?
    )
  `).run(characterId, count - cap).changes;
}

function utcDayStart(iso) {
  const ms = Date.parse(iso);
  const date = Number.isFinite(ms) ? new Date(ms) : new Date();
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())).toISOString();
}

function storeEncounters(db, { characterId, memberId, rawCharacterId, envelope, payloadSchemaVersion, receivedAt }) {
  const payload = envelope.payload;
  const batchId = batchIdOf(payload);
  const receivedAtMs = Date.parse(receivedAt);
  const rawIds = rawCharacterIds(db, memberId, characterId, rawCharacterId);
  const report = { characterId, created: 0, updated: 0, unchanged: 0, rejected: 0, capped: 0, pruned: 0, rejections: [] };
  let today = db.prepare("SELECT COUNT(*) AS count FROM combat_encounters WHERE character_id = ? AND received_at >= ?")
    .get(characterId, utcDayStart(receivedAt)).count;
  const existing = db.prepare("SELECT id, lines_parsed FROM combat_encounters WHERE character_id = ? AND encounter_key = ?");

  for (const raw of payload.encounters) {
    const { summary, error } = sanitizeEncounter(raw, { receivedAtMs: Number.isFinite(receivedAtMs) ? receivedAtMs : Date.now() });
    if (!summary) {
      report.rejected += 1;
      if (report.rejections.length < MAX_REJECTIONS_REPORTED) report.rejections.push(error);
      continue;
    }
    const stored = existing.get(characterId, summary.encounterKey);
    if (stored && summary.completeness.linesParsed <= Number(stored.lines_parsed)) {
      report.unchanged += 1;
      continue;
    }
    if (!stored && today >= DAILY_CAP) {
      report.capped += 1;
      continue;
    }
    const values = rowValues(summary, {
      characterId, batchId, envelope, payloadSchemaVersion, receivedAt,
      dungeonRunId: dungeonRunFor(db, { memberId, rawIds, summary }),
    });
    if (stored) {
      // The first receipt time stays: it is what the daily cap counted.
      const columns = Object.keys(values).filter((column) => !["character_id", "encounter_key", "received_at"].includes(column));
      db.prepare(`UPDATE combat_encounters SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`)
        .run(...columns.map((column) => values[column]), stored.id);
      report.updated += 1;
    } else {
      const columns = Object.keys(values);
      db.prepare(`INSERT INTO combat_encounters (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
        .run(...columns.map((column) => values[column]));
      report.created += 1;
      today += 1;
    }
  }
  report.pruned = pruneCharacterEncountersInDatabase(db, characterId);
  return report;
}

/**
 * The telemetry handler's recordEvent. Returns `{ status, combat }`, where
 * status is "recorded", "unchanged", "pending_character" or
 * "ignored_payload_schema", and combat counts what happened to each encounter.
 */
export function recordCombatEncounterBatchInDatabase(db, { envelope, memberId, deviceId, rawCharacterId, canonicalCharacterId, receivedAt }) {
  if (deviceId) pruneCombatRawRecordsInDatabase(db, deviceId);
  const payloadSchemaVersion = telemetryPayloadSchemaVersion(envelope);
  if (!COMBAT_PAYLOAD_SCHEMA_VERSIONS.includes(payloadSchemaVersion)) {
    return { status: "ignored_payload_schema", combat: { status: "ignored_payload_schema", payloadSchemaVersion } };
  }
  const characterId = ownedCharacterId(db, memberId, canonicalCharacterId);
  if (!characterId) return { status: "pending_character", combat: { status: "pending_character" } };
  const report = storeEncounters(db, { characterId, memberId, rawCharacterId, envelope, payloadSchemaVersion, receivedAt });
  const status = report.created || report.updated ? "recorded" : "unchanged";
  return { status, combat: { status, ...report } };
}

// Batches that arrived before their character existed, still in the raw
// records (under the addon's character id, or already re-pointed at the new
// character by the alias). Idempotent: stored encounters stay unchanged.
export function replayPendingCombatEncountersInDatabase(db, { memberId, rawCharacterId, characterId }) {
  if (!rawCharacterId || !characterId || !tableExists(db, "combat_encounters")) return 0;
  const rows = db.prepare(`
    SELECT id, envelope_json, received_at FROM guildweaver_telemetry_records
    WHERE member_id = ? AND event_type = ? AND kind = 'event' AND character_id IN (?, ?)
    ORDER BY id
  `).all(text(memberId), COMBAT_EVENT_TYPE, text(rawCharacterId, 200), characterId);
  let replayed = 0;
  for (const row of rows) {
    const envelope = parseTelemetryJson(row.envelope_json, null);
    if (!envelope?.payload || !Array.isArray(envelope.payload.encounters)) continue;
    if (String(envelope.characterId || "").trim() !== text(rawCharacterId, 200)) continue;
    const result = recordCombatEncounterBatchInDatabase(db, {
      envelope, memberId, deviceId: "", rawCharacterId, canonicalCharacterId: characterId, receivedAt: row.received_at,
    });
    if (result.status === "recorded" || result.status === "unchanged") {
      db.prepare("UPDATE guildweaver_telemetry_records SET character_id = ? WHERE id = ?").run(characterId, row.id);
      replayed += 1;
    }
  }
  return replayed;
}

// A dungeon run that arrived after encounters inside it links them now.
export function linkCombatEncountersToDungeonRunInDatabase(db, { memberId, envelope }) {
  if (!tableExists(db, "combat_encounters") || !tableExists(db, "guildweaver_character_aliases")) return 0;
  const runId = envelope?.payload?.runId;
  if (typeof runId !== "string") return 0;
  const run = db.prepare(`
    SELECT run_id, raw_character_id, instance_id, started_at, COALESCE(ended_at, last_active_at, started_at + duration_seconds) AS ends_at
    FROM dungeon_runs WHERE run_key = ?
  `).get(dungeonRunKey(memberId, envelope.installationId, runId));
  if (!run) return 0;
  const characters = db.prepare(`
    SELECT DISTINCT a.character_id FROM guildweaver_character_aliases a
    JOIN characters c ON c.id = a.character_id AND c.member_id = a.member_id
    WHERE a.member_id = ? AND a.raw_character_id = ?
  `).all(text(memberId), run.raw_character_id).map((row) => row.character_id);
  const from = new Date((Number(run.started_at) - DUNGEON_WINDOW_SECONDS) * 1000).toISOString();
  const to = new Date((Number(run.ends_at) + DUNGEON_WINDOW_SECONDS + 1) * 1000).toISOString();
  let linked = 0;
  for (const characterId of characters) {
    linked += db.prepare(`
      UPDATE combat_encounters SET dungeon_run_id = ?
      WHERE character_id = ? AND dungeon_run_id IS NULL AND started_at >= ? AND started_at < ?
        AND (? IS NULL OR zone_instance_id IS NULL OR zone_instance_id = ?)
    `).run(run.run_id, characterId, from, to, run.instance_id, run.instance_id).changes;
  }
  return linked;
}
