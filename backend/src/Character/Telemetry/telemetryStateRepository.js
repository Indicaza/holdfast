import { withGuildDatabase } from "../../Data/database.js";
import { effectiveCaptureTimeSql } from "../captureTime.js";
import { encodeTelemetryJson, parseTelemetryJson } from "./telemetryJson.js";

const RAW_RECORDS_PER_STREAM = 20;
const RAW_RECORDS_GLOBAL = 5000;
const STORED_CAPTURE_TIME = effectiveCaptureTimeSql(
  "guildweaver_telemetry_latest_state.captured_at",
  "guildweaver_telemetry_latest_state.received_at",
);
// Recipe books make some states close to a megabyte, so a stream's raw history
// is also capped by size. The newest record is always kept.
const RAW_BYTES_PER_STREAM = 2 * 1024 * 1024;
// Numeric capture times below this are Unix seconds; the rest are milliseconds.
const FIRST_MILLISECOND_TIMESTAMP = 100_000_000_000;

function boundedText(value, maxLength = 240) {
  return String(value ?? "").trim().slice(0, maxLength);
}

function normalizeCapturedAt(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = value < FIRST_MILLISECOND_TIMESTAMP ? value * 1000 : value;
    const date = new Date(milliseconds);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function buildStateKey({ memberId, deviceId, rawCharacterId, eventType, streamKey }) {
  if (rawCharacterId) {
    return `character:${boundedText(memberId, 160)}:${boundedText(rawCharacterId, 200)}:${boundedText(eventType, 120)}`;
  }
  return `stream:${boundedText(deviceId, 160)}:${boundedText(streamKey, 240)}`;
}

function stateFromRow(row) {
  if (!row) return null;
  return {
    stateKey: row.state_key,
    memberId: row.member_id,
    deviceId: row.device_id,
    rawCharacterId: row.raw_character_id,
    canonicalCharacterId: row.canonical_character_id,
    eventType: row.event_type,
    handlerName: row.handler_name,
    streamKey: row.stream_key,
    revision: Number(row.revision),
    envelopeSchemaVersion: Number(row.envelope_schema_version),
    payloadSchemaVersion: Number(row.payload_schema_version),
    capturedAt: row.captured_at,
    receivedAt: row.received_at,
    recordId: row.record_id === null ? null : Number(row.record_id),
    // Envelope metadata; the canonical payload is in `payload` and the raw
    // one in the record (recordId).
    envelope: parseTelemetryJson(row.envelope_json),
    payload: parseTelemetryJson(row.payload_json),
  };
}

export function advanceTelemetryStreamHead({
  deviceId,
  streamKey,
  revision,
  idempotencyKey,
  receivedAt,
}) {
  return withGuildDatabase((db) => {
    db.prepare(`
      INSERT INTO guildweaver_telemetry_stream_heads (
        device_id, stream_key, revision, idempotency_key, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(device_id, stream_key) DO UPDATE SET
        revision = excluded.revision,
        idempotency_key = excluded.idempotency_key,
        updated_at = excluded.updated_at
      WHERE excluded.revision >= guildweaver_telemetry_stream_heads.revision
    `).run(
      boundedText(deviceId, 160),
      boundedText(streamKey, 240),
      Number(revision),
      boundedText(idempotencyKey, 240),
      receivedAt,
    );
  });
}

export function storeLatestTelemetryState({
  memberId,
  deviceId,
  rawCharacterId,
  canonicalCharacterId,
  eventType,
  handlerName,
  streamKey,
  revision,
  envelopeSchemaVersion,
  payloadSchemaVersion,
  capturedAt,
  receivedAt,
  recordId,
  envelope,
  payload,
}) {
  return withGuildDatabase((db) => {
    const stateKey = buildStateKey({ memberId, deviceId, rawCharacterId, eventType, streamKey });
    const normalizedCapturedAt = normalizeCapturedAt(capturedAt);

    db.prepare(`
      INSERT INTO guildweaver_telemetry_latest_state (
        state_key, member_id, device_id, raw_character_id, canonical_character_id,
        event_type, handler_name, stream_key, revision, envelope_schema_version,
        payload_schema_version, captured_at, received_at, record_id, envelope_json, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(state_key) DO UPDATE SET
        canonical_character_id = excluded.canonical_character_id,
        handler_name = excluded.handler_name,
        stream_key = excluded.stream_key,
        revision = excluded.revision,
        envelope_schema_version = excluded.envelope_schema_version,
        payload_schema_version = excluded.payload_schema_version,
        captured_at = excluded.captured_at,
        received_at = excluded.received_at,
        record_id = excluded.record_id,
        envelope_json = excluded.envelope_json,
        payload_json = excluded.payload_json
      WHERE
        excluded.captured_at > (${STORED_CAPTURE_TIME}) OR
        (
          excluded.captured_at = (${STORED_CAPTURE_TIME}) AND
          excluded.received_at >= guildweaver_telemetry_latest_state.received_at
        )
    `).run(
      stateKey,
      boundedText(memberId, 160),
      boundedText(deviceId, 160),
      boundedText(rawCharacterId, 200),
      boundedText(canonicalCharacterId, 200),
      boundedText(eventType, 120),
      boundedText(handlerName || "opaque", 120),
      boundedText(streamKey, 240),
      Number(revision),
      Number(envelopeSchemaVersion) || 0,
      Number(payloadSchemaVersion) || 1,
      normalizedCapturedAt,
      receivedAt,
      recordId || null,
      // The payload has its own column; the envelope keeps only its metadata.
      encodeTelemetryJson({ ...(envelope ?? {}), payload: undefined }),
      encodeTelemetryJson(payload ?? {}),
    );

    return stateFromRow(
      db.prepare("SELECT * FROM guildweaver_telemetry_latest_state WHERE state_key = ? LIMIT 1").get(stateKey),
    );
  });
}

export function readLatestTelemetryState({ memberId = "", characterId = "", eventType = "" } = {}) {
  return withGuildDatabase((db) => {
    const clauses = [];
    const params = [];
    if (memberId) {
      clauses.push("member_id = ?");
      params.push(boundedText(memberId, 160));
    }
    if (characterId) {
      clauses.push("(raw_character_id = ? OR canonical_character_id = ?)");
      params.push(boundedText(characterId, 200), boundedText(characterId, 200));
    }
    if (eventType) {
      clauses.push("event_type = ?");
      params.push(boundedText(eventType, 120));
    }

    const rows = db.prepare(`
      SELECT * FROM guildweaver_telemetry_latest_state
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY received_at DESC, event_type ASC
    `).all(...params);
    return rows.map(stateFromRow);
  });
}

export function pruneRawTelemetryHistory({ deviceId, streamKey }) {
  return withGuildDatabase((db) => {
    db.prepare(`
      DELETE FROM guildweaver_telemetry_records
      WHERE device_id = ? AND stream_key = ? AND id NOT IN (
        SELECT id FROM guildweaver_telemetry_records
        WHERE device_id = ? AND stream_key = ?
        ORDER BY received_at DESC, id DESC
        LIMIT ?
      )
    `).run(
      boundedText(deviceId, 160),
      boundedText(streamKey, 240),
      boundedText(deviceId, 160),
      boundedText(streamKey, 240),
      RAW_RECORDS_PER_STREAM,
    );

    db.prepare(`
      DELETE FROM guildweaver_telemetry_records
      WHERE id IN (
        SELECT id FROM (
          SELECT
            id,
            ROW_NUMBER() OVER newest AS position,
            SUM(length(envelope_json)) OVER newest AS retained_bytes
          FROM guildweaver_telemetry_records
          WHERE device_id = ? AND stream_key = ?
          WINDOW newest AS (ORDER BY received_at DESC, id DESC)
        )
        WHERE position > 1 AND retained_bytes > ?
      )
    `).run(boundedText(deviceId, 160), boundedText(streamKey, 240), RAW_BYTES_PER_STREAM);

    db.prepare(`
      DELETE FROM guildweaver_telemetry_records
      WHERE id NOT IN (
        SELECT id FROM guildweaver_telemetry_records
        ORDER BY received_at DESC, id DESC
        LIMIT ?
      )
    `).run(RAW_RECORDS_GLOBAL);
  });
}

export const telemetryRetention = Object.freeze({
  rawRecordsPerStream: RAW_RECORDS_PER_STREAM,
  rawRecordsGlobal: RAW_RECORDS_GLOBAL,
  rawBytesPerStream: RAW_BYTES_PER_STREAM,
});
