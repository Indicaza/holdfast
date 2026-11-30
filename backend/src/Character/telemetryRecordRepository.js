import { isDeepStrictEqual } from "node:util";
import { withGuildDatabase } from "../Data/database.js";
import { effectiveCaptureTime } from "./captureTime.js";
import { applyTalentDefinitionInDatabase } from "./ReadModel/sectionStore.js";
import { decodeTelemetryJson, encodeTelemetryJson, parseTelemetryJson } from "./Telemetry/telemetryJson.js";

const FORBIDDEN_KEYS = new Set([
  "accountid",
  "accountids",
  "battletag",
  "battletags",
  "whisper",
  "whispers",
  "chatlog",
  "chatlogs",
  "privatemessage",
  "privatemessages",
]);

const MAX_SANITIZE_DEPTH = 32;
// Numeric capture times below this are Unix seconds; the rest are milliseconds.
const FIRST_MILLISECOND_TIMESTAMP = 100_000_000_000;
const PLAYER_GUID_PATTERN = /Player-\d+-[A-F0-9]+/gi;

function normalizedKey(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function sanitizeTelemetryValue(value, depth = 0) {
  if (depth > MAX_SANITIZE_DEPTH) return null;
  if (typeof value === "string") return value.replace(PLAYER_GUID_PATTERN, "Player-REDACTED");
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeTelemetryValue(entry, depth + 1));
  }
  if (!value || typeof value !== "object") return value;

  const sanitized = {};
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(normalizedKey(key))) continue;
    sanitized[key] = sanitizeTelemetryValue(entry, depth + 1);
  }
  return sanitized;
}

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, parsed));
}

function boundedText(value, maxLength = 256) {
  return String(value ?? "").trim().slice(0, maxLength);
}

function isoDateOrEmpty(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function normalizeCapturedAt(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = value < FIRST_MILLISECOND_TIMESTAMP ? value * 1000 : value;
    const date = new Date(milliseconds);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

export function telemetryDomain(eventType) {
  const normalized = boundedText(eventType, 120).toLowerCase();
  return (
    normalized.replace(/_(snapshot|observation|completed|learned|entered|killed|definition)$/, "") ||
    "unknown"
  );
}

function payloadFromRow(row) {
  const envelope = parseTelemetryJson(row?.envelope_json);
  return envelope?.payload && typeof envelope.payload === "object" && !Array.isArray(envelope.payload)
    ? envelope.payload
    : {};
}

function summaryFromRow(row) {
  const payload = payloadFromRow(row);
  const characterName = boundedText(row.character_name || payload.name, 96);
  const memberName = boundedText(row.member_name, 96);
  const className = boundedText(row.class_name || payload.class?.name || payload.class, 48);
  const spec = boundedText(row.spec || payload.specialization?.name || payload.spec?.name || payload.spec, 64);

  return {
    id: Number(row.id),
    deviceId: row.device_id,
    memberId: row.member_id,
    memberName,
    characterName,
    className,
    spec,
    streamKey: row.stream_key,
    kind: row.kind,
    revision: Number(row.revision),
    eventType: row.event_type,
    domain: row.domain,
    schemaVersion: Number(row.schema_version),
    characterId: row.character_id || "",
    installationId: row.installation_id || "",
    realm: row.realm || payload.realm || "",
    region: row.region || payload.region || "",
    capturedAt: row.captured_at,
    receivedAt: row.received_at,
    payloadBytes: Buffer.byteLength(decodeTelemetryJson(row.envelope_json) || "", "utf8"),
  };
}

function detailFromRow(row) {
  if (!row) return null;
  const envelope = parseTelemetryJson(row.envelope_json);
  return {
    ...summaryFromRow(row),
    envelope,
    payload: envelope?.payload && typeof envelope.payload === "object" ? envelope.payload : {},
  };
}

function selectTelemetryRecords() {
  return `
    SELECT
      records.*,
      members.display_name AS member_name,
      COALESCE(direct_character.name, anonymous_character.name, '') AS character_name,
      COALESCE(direct_character.class_name, anonymous_character.class_name, '') AS class_name,
      COALESCE(direct_character.spec, anonymous_character.spec, '') AS spec
    FROM guildweaver_telemetry_records records
    LEFT JOIN members ON members.id = records.member_id
    LEFT JOIN characters direct_character
      ON direct_character.id = records.character_id AND direct_character.member_id = records.member_id
    LEFT JOIN characters anonymous_character
      ON anonymous_character.id = ('guildweaver-id:' || records.character_id) AND anonymous_character.member_id = records.member_id
  `;
}

export function recordTelemetry({
  deviceId,
  memberId,
  idempotencyKey,
  streamKey,
  kind,
  revision,
  envelope,
  receivedAt = new Date().toISOString(),
}) {
  return withGuildDatabase((db) => {
    const sanitizedEnvelope = sanitizeTelemetryValue(envelope);
    const eventType = boundedText(sanitizedEnvelope?.eventType, 120);
    const normalizedKind = kind === "event" ? "event" : "state";
    const normalizedRevision = boundedInteger(revision, 0, 1, Number.MAX_SAFE_INTEGER);
    const normalizedStreamKey = boundedText(streamKey, 240);
    const normalizedIdempotencyKey = boundedText(idempotencyKey, 240);

    if (!eventType || !normalizedStreamKey || !normalizedRevision || !normalizedIdempotencyKey) {
      return { status: "invalid" };
    }

    const existingRecord = db.prepare("SELECT * FROM guildweaver_telemetry_records WHERE idempotency_key = ?").get(normalizedIdempotencyKey);
    if (existingRecord) {
      const hasDifferentIdentity =
        existingRecord.member_id !== boundedText(memberId, 160) ||
        existingRecord.stream_key !== normalizedStreamKey ||
        existingRecord.revision !== normalizedRevision ||
        existingRecord.kind !== normalizedKind ||
        existingRecord.event_type !== eventType;
      if (hasDifferentIdentity) {
        return { status: "conflict", error: "telemetry_receipt_identity_conflict" };
      }
      const record = detailFromRow(existingRecord);
      if (existingRecord.device_id !== boundedText(deviceId, 160)) {
        const originalEnvelope = record?.envelope;
        const hasDifferentContent =
          !originalEnvelope ||
          boundedText(originalEnvelope.installationId, 200) !== boundedText(sanitizedEnvelope.installationId, 200) ||
          boundedText(originalEnvelope.characterId, 200) !== boundedText(sanitizedEnvelope.characterId, 200) ||
          !isDeepStrictEqual(originalEnvelope.payload, sanitizedEnvelope.payload);
        if (hasDifferentContent) {
          return { status: "conflict", error: "telemetry_receipt_identity_conflict" };
        }
        return { status: "duplicate", record, receiptKey: normalizedIdempotencyKey, replacementDeviceReceipt: true };
      }
      return { status: "duplicate", record, receiptKey: normalizedIdempotencyKey };
    }

    // A device whose revision counter was reset (its SavedVariables were
    // wiped, or the stream was pruned and recreated) reuses revisions with
    // new content. The idempotency key covers the content, so a different key
    // at a taken revision is that reset: newer content replaces the old row
    // instead of being dropped as a duplicate.
    const recordAtSameRevision = db.prepare(`
      SELECT id, captured_at, received_at FROM guildweaver_telemetry_records
      WHERE device_id = ? AND stream_key = ? AND revision = ? AND idempotency_key <> ?
    `).get(boundedText(deviceId, 160), normalizedStreamKey, normalizedRevision, normalizedIdempotencyKey);
    if (recordAtSameRevision) {
      const incomingCapturedAt = effectiveCaptureTime(normalizeCapturedAt(sanitizedEnvelope?.capturedAt), receivedAt);
      const storedCapturedAt = effectiveCaptureTime(recordAtSameRevision.captured_at, recordAtSameRevision.received_at);
      if (incomingCapturedAt < storedCapturedAt) {
        return { status: "conflict", error: "telemetry_revision_conflict" };
      }
      db.prepare("DELETE FROM guildweaver_telemetry_records WHERE id = ?").run(recordAtSameRevision.id);
    }

    const result = db.prepare(`
      INSERT OR IGNORE INTO guildweaver_telemetry_records (
        device_id, member_id, stream_key, kind, revision, event_type, domain,
        schema_version, character_id, installation_id, realm, region,
        captured_at, received_at, idempotency_key, envelope_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      boundedText(deviceId, 160),
      boundedText(memberId, 160),
      normalizedStreamKey,
      normalizedKind,
      normalizedRevision,
      eventType,
      telemetryDomain(eventType),
      boundedInteger(sanitizedEnvelope?.schemaVersion, 0, 0, 100000) || 0,
      boundedText(sanitizedEnvelope?.characterId, 200),
      boundedText(sanitizedEnvelope?.installationId, 200),
      boundedText(sanitizedEnvelope?.realm, 120),
      boundedText(sanitizedEnvelope?.region, 32),
      normalizeCapturedAt(sanitizedEnvelope?.capturedAt),
      receivedAt,
      normalizedIdempotencyKey,
      encodeTelemetryJson(sanitizedEnvelope),
    );

    if (result.changes && eventType === "talent_tree_definition") {
      applyTalentDefinitionInDatabase(db, {
        payload: sanitizedEnvelope.payload,
        capturedAt: normalizeCapturedAt(sanitizedEnvelope?.capturedAt),
        receivedAt,
      });
    }

    const row = db.prepare(`
      SELECT * FROM guildweaver_telemetry_records
      WHERE idempotency_key = ? AND device_id = ? AND member_id = ?
    `).get(normalizedIdempotencyKey, boundedText(deviceId, 160), boundedText(memberId, 160));

    if (!row) throw new Error("Telemetry insert did not persist the expected record");

    return {
      status: result.changes ? "created" : "duplicate",
      record: detailFromRow(row),
      receiptKey: normalizedIdempotencyKey,
    };
  });
}

function buildHistoryFilter({
  q: searchText = "",
  domain = "",
  kind = "",
  eventType = "",
  characterId = "",
  character = "",
  payloadType = "",
  since = "",
} = {}) {
  const clauses = [];
  const params = [];

  if (domain) {
    clauses.push("records.domain = ?");
    params.push(boundedText(domain, 120).toLowerCase());
  }
  if (kind === "state" || kind === "event") {
    clauses.push("records.kind = ?");
    params.push(kind);
  }
  if (eventType) {
    clauses.push("records.event_type = ?");
    params.push(boundedText(eventType, 120));
  }
  if (characterId) {
    clauses.push("records.character_id = ?");
    params.push(boundedText(characterId, 200));
  }

  const characterQuery = boundedText(character, 120).toLowerCase();
  if (characterQuery) {
    const containsPattern = `%${characterQuery}%`;
    clauses.push(`(
      LOWER(records.character_id) LIKE ? OR
      LOWER(COALESCE(direct_character.name, anonymous_character.name, '')) LIKE ? OR
      LOWER(COALESCE(members.display_name, '')) LIKE ? OR
      LOWER(records.envelope_json) LIKE ?
    )`);
    params.push(containsPattern, containsPattern, containsPattern, containsPattern);
  }

  const payloadQuery = boundedText(payloadType, 120).toLowerCase();
  if (payloadQuery) {
    const containsPattern = `%${payloadQuery}%`;
    clauses.push(`(
      LOWER(records.event_type) LIKE ? OR
      LOWER(records.domain) LIKE ? OR
      LOWER(records.stream_key) LIKE ?
    )`);
    params.push(containsPattern, containsPattern, containsPattern);
  }

  const sinceDate = isoDateOrEmpty(since);
  if (sinceDate) {
    clauses.push("records.received_at >= ?");
    params.push(sinceDate);
  }

  const query = boundedText(searchText, 200).toLowerCase();
  if (query) {
    const containsPattern = `%${query}%`;
    clauses.push(`(
      LOWER(records.stream_key) LIKE ? OR LOWER(records.event_type) LIKE ? OR LOWER(records.domain) LIKE ? OR
      LOWER(records.character_id) LIKE ? OR LOWER(records.device_id) LIKE ? OR LOWER(records.realm) LIKE ? OR
      LOWER(records.envelope_json) LIKE ?
    )`);
    params.push(containsPattern, containsPattern, containsPattern, containsPattern, containsPattern, containsPattern, containsPattern);
  }

  return { sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

export function readTelemetryHistory(options = {}) {
  return withGuildDatabase((db) => {
    const limit = boundedInteger(options.limit, 40, 1, 100);
    const offset = boundedInteger(options.offset, 0, 0, 1000000);
    const where = buildHistoryFilter(options);
    const rows = db.prepare(`
      ${selectTelemetryRecords()}
      ${where.sql}
      ORDER BY records.received_at DESC, records.id DESC
      LIMIT ? OFFSET ?
    `).all(...where.params, limit + 1, offset);
    const hasMore = rows.length > limit;
    return {
      records: (hasMore ? rows.slice(0, limit) : rows).map(summaryFromRow),
      pagination: { limit, offset, hasMore },
    };
  });
}

export function readTelemetryRecord(id) {
  return withGuildDatabase((db) => {
    return detailFromRow(
      db.prepare(`${selectTelemetryRecords()} WHERE records.id = ? LIMIT 1`).get(Number(id)),
    );
  });
}

export function readTelemetryCharacters(options = {}) {
  return withGuildDatabase((db) => {
    const limit = boundedInteger(options.limit, 12, 1, 30);
    const query = boundedText(options.q, 120).toLowerCase();
    const rows = db.prepare(`
      ${selectTelemetryRecords()}
      INNER JOIN (
        SELECT character_id, MAX(id) AS latest_id
        FROM guildweaver_telemetry_records
        WHERE character_id <> ''
        GROUP BY character_id
      ) latest ON latest.latest_id = records.id
      ORDER BY records.received_at DESC, records.id DESC
      LIMIT 1000
    `).all();

    const characters = rows
      .map((row) => {
        const summary = summaryFromRow(row);
        return {
          characterId: summary.characterId,
          characterName: summary.characterName || summary.characterId,
          memberName: summary.memberName,
          className: summary.className,
          spec: summary.spec,
          realm: summary.realm,
          lastReceivedAt: summary.receivedAt,
        };
      })
      .filter((character) => {
        if (!query) return true;
        return [
          character.characterName,
          character.memberName,
          character.characterId,
          character.className,
          character.spec,
          character.realm,
        ].some((value) => String(value || "").toLowerCase().includes(query));
      })
      .slice(0, limit);

    return { characters };
  });
}

export function readTelemetrySummary() {
  return withGuildDatabase((db) => {
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const totals = db.prepare(`
      SELECT
        COUNT(*) AS records,
        COUNT(DISTINCT stream_key) AS streams,
        COUNT(DISTINCT device_id) AS devices,
        COUNT(DISTINCT NULLIF(character_id, '')) AS characters,
        SUM(CASE WHEN received_at >= ? THEN 1 ELSE 0 END) AS last_24h,
        MAX(received_at) AS last_received_at
      FROM guildweaver_telemetry_records
    `).get(oneDayAgo);
    const domains = db.prepare(`
      SELECT domain, kind, COUNT(*) AS count, MAX(received_at) AS last_received_at
      FROM guildweaver_telemetry_records
      GROUP BY domain, kind
      ORDER BY domain, kind
    `).all().map((row) => ({
      domain: row.domain,
      kind: row.kind,
      count: Number(row.count),
      lastReceivedAt: row.last_received_at,
    }));
    const eventTypes = db.prepare(`
      SELECT event_type, domain, COUNT(*) AS count, MAX(received_at) AS last_received_at
      FROM guildweaver_telemetry_records
      GROUP BY event_type, domain
      ORDER BY MAX(received_at) DESC, event_type
    `).all().map((row) => ({
      eventType: row.event_type,
      domain: row.domain,
      count: Number(row.count),
      lastReceivedAt: row.last_received_at,
    }));

    return {
      records: Number(totals?.records || 0),
      streams: Number(totals?.streams || 0),
      devices: Number(totals?.devices || 0),
      characters: Number(totals?.characters || 0),
      last24h: Number(totals?.last_24h || 0),
      lastReceivedAt: totals?.last_received_at || null,
      domains,
      eventTypes,
    };
  });
}
