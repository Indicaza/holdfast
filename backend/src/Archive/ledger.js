// The archive ledger of gw-archive/2 (docs/ARCHIVE_PROTOCOL.md, "Ledger
// model", "Receipts", "Legacy archives", "Replicas and permissions").
//
// Every function takes the database handle of its caller's transaction and
// does a bounded amount of index-driven work. Nothing here runs on its own:
// ledgerSealer.js runs sealing on a timer, routes/ledgerRoutes.js serves
// replicas, the scheduler and storage controller call the query helpers.
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  DATASETS,
  LEGACY_DATASETS,
  LIMITS,
  PERIOD_COLUMNS,
  PROTOCOL,
  SOURCES,
  attestationReceiptId,
  canonicalJson,
  dataSha256,
  encodeBatch,
  isBatchId,
  recordData,
  recordFromRow,
  sha256Hex,
} from "./protocol.js";
import { rawRecordData } from "./ledgerRawLog.js";

export const ARCHIVE_DEFAULT_REQUIRED_REPLICAS = 2;
export const ARCHIVE_DEFAULT_PAYLOAD_GRACE_SECONDS = 86400;
export const MAX_REPLICA_SLOT = 62;
const SNAPSHOT_INTERVAL_SECONDS = 86400;
// Envelope overhead (header fields) kept free inside the uncompressed limit.
const ENVELOPE_RESERVE_BYTES = 16 * 1024;

// Production tables of each dataset. `tracked`: carries archive_* columns
// and is journaled by triggers (migration 27).
export const LEDGER_DATASETS = Object.freeze({
  "ah-raw": { table: "market_raw_observations", tracked: true, raw: true },
  "ah-hourly": { table: "market_series_hourly", tracked: true, period: "hour", integerPeriod: true },
  "ah-daily": { table: "market_series_daily", tracked: true, period: "day" },
  "ah-weekly": { table: "market_series_weekly", tracked: true, period: "week" },
  "ah-monthly": { table: "market_series_monthly", tracked: true, period: "month" },
  "ah-current": { table: "market_summaries", tracked: false },
});
export const TRACKED_DATASETS = Object.freeze(Object.keys(LEDGER_DATASETS).filter((name) => LEDGER_DATASETS[name].tracked));

const isoAt = (seconds) => new Date(seconds * 1000).toISOString();
const nowSeconds = () => Math.floor(Date.now() / 1000);

export function requiredReplicaQuorum(env = process.env) {
  const value = Number(env.ARCHIVE_REQUIRED_REPLICAS);
  return Number.isSafeInteger(value) && value >= 1 ? value : ARCHIVE_DEFAULT_REQUIRED_REPLICAS;
}

export function payloadGraceSeconds(env = process.env) {
  const value = Number(env.ARCHIVE_PAYLOAD_GRACE_SECONDS);
  return Number.isSafeInteger(value) && value >= 0 ? value : ARCHIVE_DEFAULT_PAYLOAD_GRACE_SECONDS;
}

function nextJournalSeq(db) {
  db.prepare("UPDATE archive_journal SET seq = seq + 1 WHERE id = 1").run();
  return db.prepare("SELECT seq FROM archive_journal WHERE id = 1").get().seq;
}

export function journalSeqInDatabase(db) {
  return db.prepare("SELECT seq FROM archive_journal WHERE id = 1").get()?.seq ?? 1;
}

// Replicas ---------------------------------------------------------------------------

const replicaView = (row) => row && ({
  replicaId: row.replica_id,
  deviceId: row.device_id,
  memberId: row.member_id,
  label: row.label,
  slot: row.slot,
  required: row.required === 1,
  grantedBy: row.granted_by,
  grantedAt: row.granted_at,
  revokedAt: row.revoked_at ?? null,
  revokedBy: row.revoked_by ?? null,
  lastSeenAt: row.last_seen_at ?? null,
});

function text(value, max) {
  return String(value ?? "").trim().slice(0, max);
}

// Grants the research-replica permission to a paired device. Idempotent: a
// device with an active replica keeps it (label and required are updated).
// A new grant after a revocation gets a new replica and a new slot: slots are
// never reused, so a bit in archive_mask always names one replica.
export function registerReplicaInDatabase(db, { deviceId, label = "", required = true, grantedBy, now = nowSeconds() }) {
  const device = db.prepare("SELECT id, member_id, name FROM guildweaver_devices WHERE id = ? AND revoked_at IS NULL").get(String(deviceId ?? ""));
  if (!device) return { error: "device_unknown" };
  const active = db.prepare("SELECT * FROM archive_replicas WHERE device_id = ? AND revoked_at IS NULL").get(device.id);
  const name = text(label || device.name, 120);
  if (active) {
    db.prepare("UPDATE archive_replicas SET label = ?, required = ? WHERE replica_id = ?").run(name, required ? 1 : 0, active.replica_id);
    return replicaView(db.prepare("SELECT * FROM archive_replicas WHERE replica_id = ?").get(active.replica_id));
  }
  const { next_slot: slot } = db.prepare("SELECT next_slot FROM archive_journal WHERE id = 1").get();
  if (slot > MAX_REPLICA_SLOT) return { error: "replica_slots_exhausted" };
  db.prepare("UPDATE archive_journal SET next_slot = next_slot + 1 WHERE id = 1").run();
  const replicaId = "rp_" + randomUUID();
  db.prepare(`INSERT INTO archive_replicas (replica_id, device_id, member_id, label, slot, required, granted_by, granted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(replicaId, device.id, device.member_id, name, slot, required ? 1 : 0, text(grantedBy, 160), now);
  return replicaView(db.prepare("SELECT * FROM archive_replicas WHERE replica_id = ?").get(replicaId));
}

export function revokeReplicaInDatabase(db, replicaId, { now = nowSeconds(), revokedBy = null } = {}) {
  const row = db.prepare("SELECT * FROM archive_replicas WHERE replica_id = ?").get(String(replicaId ?? ""));
  if (!row) return null;
  if (!row.revoked_at) db.prepare("UPDATE archive_replicas SET revoked_at = ?, revoked_by = ? WHERE replica_id = ?").run(now, revokedBy, row.replica_id);
  return replicaView(db.prepare("SELECT * FROM archive_replicas WHERE replica_id = ?").get(row.replica_id));
}

export function readReplicaInDatabase(db, replicaId) {
  return replicaView(db.prepare("SELECT * FROM archive_replicas WHERE replica_id = ?").get(String(replicaId ?? ""))) || null;
}

export function activeReplicaForDeviceInDatabase(db, deviceId) {
  return replicaView(db.prepare("SELECT * FROM archive_replicas WHERE device_id = ? AND revoked_at IS NULL").get(String(deviceId ?? ""))) || null;
}

export function listReplicasInDatabase(db, { includeRevoked = true, limit = 200 } = {}) {
  return db.prepare(`SELECT * FROM archive_replicas ${includeRevoked ? "" : "WHERE revoked_at IS NULL"} ORDER BY slot LIMIT ?`)
    .all(Math.min(Math.max(1, limit), 500)).map(replicaView);
}

// The replica a device may act as, or null. The device must be paired and
// not revoked and its replica permission must be active. site.admin is
// neither needed nor sufficient: only archive_replicas grants the role.
export function authorizeReplicaInDatabase(db, deviceId) {
  const row = db.prepare(`SELECT r.* FROM archive_replicas r JOIN guildweaver_devices d ON d.id = r.device_id
    WHERE r.device_id = ? AND r.revoked_at IS NULL AND d.revoked_at IS NULL`).get(String(deviceId ?? ""));
  return row ? replicaView(row) : null;
}

// Why a device is not an authorized replica: revoked (it was one) or never.
export function replicaDenialInDatabase(db, deviceId) {
  return db.prepare("SELECT 1 FROM archive_replicas WHERE device_id = ? LIMIT 1").get(String(deviceId ?? "")) ? "replica_revoked" : "replica_not_authorized";
}

export function touchReplicaInDatabase(db, replicaId, now = nowSeconds()) {
  db.prepare("UPDATE archive_replicas SET last_seen_at = ? WHERE replica_id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)").run(now, replicaId, now - 60);
}

// Protection -------------------------------------------------------------------------

// The mask of required, active replicas. Bit arithmetic stays in SQLite
// (64-bit); the value is a Number while it is a safe integer, else a BigInt.
export function archiveProtectionInDatabase(db, { env = process.env } = {}) {
  const statement = db.prepare("SELECT COALESCE(SUM(1 << slot), 0) AS mask, COUNT(*) AS n FROM archive_replicas WHERE required = 1 AND revoked_at IS NULL");
  statement.setReadBigInts(true);
  const row = statement.get();
  const mask = row.mask <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(row.mask) : row.mask;
  const requiredCount = Number(row.n);
  const quorum = requiredReplicaQuorum(env);
  return { requiredMask: mask, requiredCount, quorum, quorumReady: requiredCount >= quorum && requiredCount > 0 };
}

// SQL predicate "this row's current revision is held by every required
// replica", for the storage controller's prune statements. While the quorum
// is not ready it is "0": nothing is protected, so nothing may be pruned.
// `alias` names the table in the caller's statement ("" for none).
export function archiveProtectedPredicate(protection, alias = "") {
  if (!protection?.quorumReady) return "0";
  const mask = String(protection.requiredMask);
  if (!/^[0-9]+$/.test(mask) || mask === "0") return "0";
  const column = alias ? `${alias}.archive_mask` : "archive_mask";
  return `(${column} & ${mask}) = ${mask}`;
}

export function archiveProtectedSqlInDatabase(db, { alias = "", env = process.env } = {}) {
  const protection = archiveProtectionInDatabase(db, { env });
  return { ...protection, sql: archiveProtectedPredicate(protection, alias) };
}

// Sealing ----------------------------------------------------------------------------

const headerView = (row) => row && ({
  batchId: row.batch_id,
  sha256: row.sha256,
  recordCount: row.record_count,
  bytes: row.bytes,
  uncompressedBytes: row.uncompressed_bytes,
  dataset: row.dataset,
  partition: { market: row.market_key, source: row.source_type },
  sequence: row.sequence,
  prevBatchId: row.prev_batch_id ?? null,
  kind: row.kind,
  seqFrom: row.seq_from,
  seqTo: row.seq_to,
  createdAt: row.created_at,
  sealedAt: row.sealed_at,
  batchNo: row.batch_no,
  payloadAvailable: row.payload_dropped_at == null,
});

// Never the payload: headers are read without touching the blob pages.
const HEADER_COLUMNS = `batch_no, batch_id, dataset, market_key, source_type, sequence, prev_batch_id, kind, seq_from, seq_to, record_count,
  sha256, bytes, uncompressed_bytes, created_at, sealed_at, payload_dropped_at`;
// Batches whose payload is still stored, walked by the partial index.
const HELD = (after, columns = `${HEADER_COLUMNS}, receipt_mask`) => `SELECT ${columns} FROM archive_batches INDEXED BY archive_batches_held_idx
  WHERE payload_dropped_at IS NULL AND batch_no > ${after} ORDER BY batch_no`;

function partitionHead(db, dataset, market, source) {
  return db.prepare(`SELECT batch_id, sequence, seq_to FROM archive_batches WHERE dataset = ? AND source_type = ? AND market_key = ?
    ORDER BY sequence DESC LIMIT 1`).get(dataset, source, market) || null;
}

// Builds, stores and returns one batch. `entries` are { record, ref } in
// partition order; `ref` locates the production row for receipts.
function storeBatch(db, { dataset, kind, market, source, entries, seqFrom, seqTo, now }) {
  const head = partitionHead(db, dataset, market, source);
  if (head && seqFrom <= head.seq_to) throw new Error(`Archive journal out of order in ${dataset}/${source}/${market}`);
  let records = entries.map((entry) => entry.record);
  const body = (list) => ({
    protocol: PROTOCOL,
    schemaVersion: DATASETS[dataset].schemaVersion,
    dataset,
    kind,
    partition: { market, source },
    sequence: head ? head.sequence + 1 : 1,
    prevBatchId: head ? head.batch_id : null,
    seqFrom,
    seqTo,
    createdAt: isoAt(now),
    recordCount: list.length,
    records: list,
  });
  const encoded = encodeBatch(body(records));
  if (encoded.gzip.length > LIMITS.maxBatchCompressedBytes || encoded.bytes.length > LIMITS.maxBatchUncompressedBytes) {
    return null; // caller retries with fewer records
  }
  const index = entries.map((entry) => entry.ref);
  const series = LEDGER_DATASETS[dataset].tracked && !LEDGER_DATASETS[dataset].raw;
  const keys = series ? index.map((ref) => ref[0]).sort() : [];
  const inserted = db.prepare(`INSERT INTO archive_batches (batch_id, dataset, market_key, source_type, sequence, prev_batch_id, kind, seq_from, seq_to,
      record_count, sha256, bytes, uncompressed_bytes, created_at, sealed_at, key_from, key_to)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(encoded.batchId, dataset, market, source, encoded.body.sequence, encoded.body.prevBatchId, kind, seqFrom, seqTo, records.length,
      encoded.sha256, encoded.gzip.length, encoded.bytes.length, encoded.body.createdAt, now, keys[0] ?? null, keys.at(-1) ?? null);
  db.prepare("INSERT INTO archive_batch_payloads (batch_no, payload, record_index) VALUES (?, ?, ?)")
    .run(Number(inserted.lastInsertRowid), encoded.gzip, index.some(Boolean) ? gzipSync(Buffer.from(JSON.stringify(index), "utf8")) : null);
  records = null;
  // Replicas that already hold every record at these revisions (a legacy
  // attestation before this batch was sealed) owe nothing for it.
  if (series) coverBatchForHoldersInDatabase(db, Number(inserted.lastInsertRowid), entries.reduce((mask, entry) => mask & maskOf(entry.mask), ALL_SLOTS), now);
  return headerView(db.prepare(`SELECT ${HEADER_COLUMNS} FROM archive_batches WHERE batch_id = ?`).get(encoded.batchId));
}

// Bits of slots 0..52 (exact as JavaScript numbers); a slot above that
// simply never takes the seal-time shortcut and receipts by ack.
const ALL_SLOTS = (1n << 53n) - 1n;
const maskOf = (value) => (Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : 0n);

function recordBytes(record) {
  return Buffer.byteLength(canonicalJson(record)) + 1;
}

function rowRef(dataset, row) {
  const spec = LEDGER_DATASETS[dataset];
  if (spec.raw) return [row.raw_id];
  if (!spec.tracked) return null;
  return [row.item_key, row[spec.period]];
}

function rowData(dataset, row) {
  return LEDGER_DATASETS[dataset].raw ? rawRecordData(row) : row;
}

// Rows of one partition with a pending change, oldest change first.
function pendingRows(db, dataset, market, source, { afterSeq, limit }) {
  const { table } = LEDGER_DATASETS[dataset];
  return db.prepare(`SELECT * FROM ${table} WHERE market_key = ? AND source_type = ? AND archive_seq IS NOT NULL AND archive_seq > ?
    ORDER BY archive_seq LIMIT ?`).all(market, source, afterSeq, limit);
}

function clearSealed(db, dataset, market, source, sealedRows) {
  const spec = LEDGER_DATASETS[dataset];
  const clear = spec.raw
    ? db.prepare(`UPDATE ${spec.table} SET archive_seq = NULL WHERE raw_id = ? AND archive_seq = ?`)
    : db.prepare(`UPDATE ${spec.table} SET archive_seq = NULL WHERE market_key = ? AND item_key = ? AND source_type = ? AND ${spec.period} = ? AND archive_seq = ?`);
  let cleared = 0;
  for (const row of sealedRows) {
    const result = spec.raw ? clear.run(row.raw_id, row.archive_seq) : clear.run(market, row.item_key, source, row[spec.period], row.archive_seq);
    cleared += Number(result.changes);
  }
  return cleared;
}

// One delta batch of a partition: rows with archive_seq set, in sequence
// order, bounded by records and bytes. archive_seq is cleared only where it
// still has the value that was read, so a change committed after the read
// (a newer sequence) stays pending for the next batch.
function sealDeltaBatch(db, { dataset, market, source, now, maxBytes, maxRecords, afterRead }) {
  const page = LEDGER_DATASETS[dataset].raw ? 16 : 500;
  const budget = Math.min(maxBytes, LIMITS.maxBatchUncompressedBytes) - ENVELOPE_RESERVE_BYTES;
  const entries = [];
  const rows = [];
  let bytes = 0;
  let afterSeq = 0;
  let full = false;
  while (!full && entries.length < maxRecords) {
    const fetched = pendingRows(db, dataset, market, source, { afterSeq, limit: Math.min(page, maxRecords - entries.length) });
    if (!fetched.length) break;
    for (const row of fetched) {
      const revision = LEDGER_DATASETS[dataset].raw ? 1 : row.archive_rev;
      const record = recordFromRow(dataset, rowData(dataset, row), revision);
      const size = recordBytes(record);
      if (size > LIMITS.maxRecordBytes) throw new Error(`Archive record ${record.key} exceeds the record size limit`);
      if (entries.length && bytes + size > budget) { full = true; break; }
      bytes += size;
      entries.push({ record, ref: [...rowRef(dataset, row), revision], mask: row.archive_mask });
      rows.push(row);
      afterSeq = row.archive_seq;
    }
    if (fetched.length < page) break;
  }
  if (!entries.length) return null;
  afterRead?.({ dataset, market, source, rows });
  for (let count = entries.length; count > 0; count = Math.floor(count / 2)) {
    const slice = entries.slice(0, count);
    const sealedRows = rows.slice(0, count);
    const header = storeBatch(db, { dataset, kind: "delta", market, source, entries: slice,
      seqFrom: sealedRows[0].archive_seq, seqTo: sealedRows.at(-1).archive_seq, now });
    if (header) {
      header.cleared = clearSealed(db, dataset, market, source, sealedRows);
      return header;
    }
  }
  throw new Error(`Archive record in ${dataset}/${source}/${market} does not fit a batch`);
}

function partitionsWithBacklog(db, dataset, limit = 5000) {
  const { table } = LEDGER_DATASETS[dataset];
  const next = db.prepare(`SELECT market_key, source_type FROM ${table} WHERE archive_seq IS NOT NULL AND (market_key, source_type) > (?, ?)
    ORDER BY market_key, source_type LIMIT 1`);
  const oldest = db.prepare(`SELECT archive_seq FROM ${table} WHERE market_key = ? AND source_type = ? AND archive_seq IS NOT NULL ORDER BY archive_seq LIMIT 1`);
  const out = [];
  for (let row = next.get("", ""); row && out.length < limit; row = next.get(row.market_key, row.source_type)) {
    out.push({ dataset, market: row.market_key, source: row.source_type, oldestSeq: oldest.get(row.market_key, row.source_type).archive_seq });
  }
  return out;
}

function hasPending(db, dataset, market, source) {
  const { table } = LEDGER_DATASETS[dataset];
  return Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE market_key = ? AND source_type = ? AND archive_seq IS NOT NULL LIMIT 1`).get(market, source));
}

// Activation. The ledger starts dormant (migration 27): changes take a
// revision but are not marked pending, so no backlog is indexed while
// nothing seals. The first sealing run records the journal sequence and the
// highest raw id at that moment and opens a backfill walk for every market
// of every tracked dataset. From then on every change is pending (delta).
export function archiveLedgerStateInDatabase(db) {
  const row = db.prepare("SELECT seq, active_from, raw_watermark, activated_at FROM archive_journal WHERE id = 1").get();
  return { journalSeq: row.seq, active: row.active_from !== null, activeFrom: row.active_from, rawWatermark: row.raw_watermark, activatedAt: row.activated_at };
}

function marketsOf(db, table, limit = 5000) {
  const next = db.prepare(`SELECT market_key FROM ${table} WHERE market_key > ? ORDER BY market_key LIMIT 1`);
  const out = [];
  for (let row = next.get(""); row && out.length < limit; row = next.get(row.market_key)) out.push(row.market_key);
  return out;
}

export function activateArchiveLedgerInDatabase(db, { now = nowSeconds() } = {}) {
  const state = archiveLedgerStateInDatabase(db);
  if (state.active) return state;
  const rawWatermark = db.prepare("SELECT COALESCE(MAX(raw_id), 0) AS id FROM market_raw_observations").get().id;
  db.prepare("UPDATE archive_journal SET active_from = seq, raw_watermark = ?, activated_at = ? WHERE id = 1 AND active_from IS NULL").run(rawWatermark, now);
  const open = db.prepare("INSERT OR IGNORE INTO archive_backfill (dataset, market_key) VALUES (?, ?)");
  for (const dataset of TRACKED_DATASETS) {
    for (const market of marketsOf(db, LEDGER_DATASETS[dataset].table)) open.run(dataset, market);
  }
  return archiveLedgerStateInDatabase(db);
}

// Backfill: rows whose current revision predates activation (pre-ledger
// rows have revision 1), walked once per dataset and market in key order
// and sealed at their current revision. A batch of a partition is written
// only while that partition has no pending delta, with a fresh journal
// sequence, so every later delta follows it. Rows changed after activation
// (newer revision, pending) belong to the delta path and are skipped.
function sealBackfillPage(db, { dataset, market, now, maxRecords, maxBytes, ledger }) {
  const spec = LEDGER_DATASETS[dataset];
  const state = db.prepare("SELECT * FROM archive_backfill WHERE dataset = ? AND market_key = ?").get(dataset, market);
  if (!state || state.done_at) return { sealed: [], done: true };
  if (SOURCES.some((source) => hasPending(db, dataset, market, source))) return { sealed: [], blocked: true };
  const limit = spec.raw ? Math.min(maxRecords, 16) : maxRecords;
  let scanned;
  let eligible;
  if (spec.raw) {
    const after = state.cursor_period === null ? 0 : Number(state.cursor_period);
    scanned = db.prepare(`SELECT * FROM market_raw_observations INDEXED BY market_raw_observations_partition_idx WHERE market_key = ?
      AND (source_type, raw_id) > (?, ?) AND raw_id <= ? ORDER BY source_type, raw_id LIMIT ?`)
      .all(market, state.cursor_source, after, ledger.rawWatermark ?? 0, limit);
    eligible = (row) => row.archive_seq === null;
  } else {
    const initialPeriod = spec.integerPeriod ? -1 : "";
    const cursorPeriod = state.cursor_period === null ? initialPeriod : spec.integerPeriod ? Number(state.cursor_period) : state.cursor_period;
    scanned = db.prepare(`SELECT * FROM ${spec.table} WHERE market_key = ? AND (item_key, source_type, ${spec.period}) > (?, ?, ?)
      ORDER BY item_key, source_type, ${spec.period} LIMIT ?`).all(market, state.cursor_item_key, state.cursor_source, cursorPeriod, limit);
    eligible = (row) => row.archive_seq === null && row.archive_rev <= ledger.activeFrom;
  }
  const budget = Math.min(maxBytes, LIMITS.maxBatchUncompressedBytes) - ENVELOPE_RESERVE_BYTES;
  const groups = new Map();
  let last = null;
  let rowsSeen = 0;
  for (const row of scanned) {
    if (eligible(row) && SOURCES.includes(row.source_type)) {
      const group = groups.get(row.source_type) || { entries: [], bytes: 0 };
      const revision = spec.raw ? 1 : row.archive_rev;
      const record = recordFromRow(dataset, rowData(dataset, row), revision);
      const size = recordBytes(record);
      if (size > LIMITS.maxRecordBytes) throw new Error(`Archive record ${record.key} exceeds the record size limit`);
      if (group.entries.length && group.bytes + size > budget) break;
      group.entries.push({ record, ref: [...rowRef(dataset, row), revision], mask: row.archive_mask });
      group.bytes += size;
      groups.set(row.source_type, group);
    }
    last = row;
    rowsSeen += 1;
  }
  const sealed = [];
  for (const [source, group] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const seq = nextJournalSeq(db);
    const header = storeBatch(db, { dataset, kind: "backfill", market, source, entries: group.entries, seqFrom: seq, seqTo: seq, now });
    if (!header) throw new Error(`Backfill page of ${dataset}/${source}/${market} does not fit a batch`);
    sealed.push(header);
  }
  const done = scanned.length < limit && rowsSeen === scanned.length;
  const cursorPeriod = last ? String(spec.raw ? last.raw_id : last[spec.period]) : state.cursor_period;
  db.prepare(`UPDATE archive_backfill SET cursor_item_key = ?, cursor_source = ?, cursor_period = ?, rows_seen = rows_seen + ?, records = records + ?,
      done_at = ? WHERE dataset = ? AND market_key = ?`)
    .run(last && !spec.raw ? last.item_key : state.cursor_item_key, last ? last.source_type : state.cursor_source, cursorPeriod, rowsSeen,
      sealed.reduce((sum, header) => sum + header.recordCount, 0), done ? now : null, dataset, market);
  return { sealed, done };
}

// ah-current: market_summaries is not prune-gated (production always keeps
// current prices), so it is not journaled. It is copied as `snapshot`
// batches, at most once a day per market, walked in key order over as many
// runs as it takes. Each batch takes its own journal sequence (revision).
function summaryMarkets(db, limit = 2000) {
  const next = db.prepare("SELECT market_key FROM market_summaries WHERE market_key > ? ORDER BY market_key LIMIT 1");
  const out = [];
  for (let row = next.get(""); row && out.length < limit; row = next.get(row.market_key)) out.push(row.market_key);
  return out;
}

function sealSnapshotPage(db, { market, now, maxRecords, maxBytes }) {
  let state = db.prepare("SELECT * FROM archive_current_snapshots WHERE market_key = ?").get(market);
  if (state?.completed_at != null && state.started_at > now - SNAPSHOT_INTERVAL_SECONDS) return { sealed: [], idle: true };
  if (!state || state.completed_at != null) {
    db.prepare(`INSERT INTO archive_current_snapshots (market_key, started_at, cursor_item_key, completed_at) VALUES (?, ?, '', NULL)
      ON CONFLICT(market_key) DO UPDATE SET started_at = excluded.started_at, cursor_item_key = '', completed_at = NULL`).run(market, now);
    state = { market_key: market, started_at: now, cursor_item_key: "" };
  }
  const rows = db.prepare("SELECT * FROM market_summaries WHERE market_key = ? AND item_key > ? ORDER BY item_key LIMIT ?").all(market, state.cursor_item_key, maxRecords);
  const budget = Math.min(maxBytes, LIMITS.maxBatchUncompressedBytes) - ENVELOPE_RESERVE_BYTES;
  const groups = new Map();
  let last = null;
  let consumed = 0;
  for (const row of rows) {
    if (SOURCES.includes(row.source_type)) {
      const group = groups.get(row.source_type) || { rows: [], bytes: 0 };
      const size = Buffer.byteLength(JSON.stringify(row)) + 256;
      if (group.rows.length && group.bytes + size > budget) break;
      group.rows.push(row);
      group.bytes += size;
      groups.set(row.source_type, group);
    }
    last = row;
    consumed += 1;
  }
  const sealed = [];
  for (const [source, group] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const seq = nextJournalSeq(db);
    const entries = group.rows.map((row) => ({ record: recordFromRow("ah-current", row, seq), ref: null }));
    const header = storeBatch(db, { dataset: "ah-current", kind: "snapshot", market, source, entries, seqFrom: seq, seqTo: seq, now });
    if (!header) throw new Error(`Snapshot page of ah-current/${source}/${market} does not fit a batch`);
    sealed.push(header);
  }
  const done = rows.length < maxRecords && consumed === rows.length;
  db.prepare("UPDATE archive_current_snapshots SET cursor_item_key = ?, completed_at = ? WHERE market_key = ?")
    .run(last ? last.item_key : state.cursor_item_key, done ? now : null, market);
  return { sealed, done };
}

// Seals at most `maxBatches` batches: deltas first (the partition whose
// oldest pending change is oldest goes first), then backfill pages, then
// due ah-current snapshots. Runs in the caller's transaction; the sealing
// loop calls it with small budgets in its own short transactions.
//   options.maxBatchBytes  uncompressed budget per batch (≤ 4 MiB)
//   options.afterRead      test hook, called between reading a delta's
//                          rows and clearing them
export function sealArchiveStepInDatabase(db, { now = nowSeconds(), maxBatches = 8, maxBatchBytes = LIMITS.maxBatchUncompressedBytes,
  maxRecords = LIMITS.maxRecordsPerBatch, perPartition = Infinity, backfill = true, snapshots = true, afterRead } = {}) {
  const budget = Math.max(0, Math.floor(maxBatches));
  const records = Math.min(Math.max(1, maxRecords), LIMITS.maxRecordsPerBatch);
  const ledger = activateArchiveLedgerInDatabase(db, { now });
  const sealed = [];
  const work = { deltas: 0, backfill: 0, snapshots: 0 };
  const partitions = TRACKED_DATASETS.flatMap((dataset) => partitionsWithBacklog(db, dataset))
    .sort((a, b) => a.oldestSeq - b.oldestSeq);
  for (const partition of partitions) {
    for (let count = 0; sealed.length < budget && count < perPartition; count += 1) {
      const header = sealDeltaBatch(db, { ...partition, now, maxBytes: maxBatchBytes, maxRecords: records, afterRead });
      if (!header) break;
      sealed.push(header);
      work.deltas += 1;
    }
    if (sealed.length >= budget) return { sealed, work, more: true };
  }
  if (backfill) {
    const open = db.prepare("SELECT dataset, market_key FROM archive_backfill WHERE done_at IS NULL ORDER BY dataset, market_key LIMIT 200").all();
    for (const { dataset, market_key: market } of open) {
      if (!TRACKED_DATASETS.includes(dataset)) continue;
      for (;;) {
        if (sealed.length >= budget) return { sealed, work, more: true };
        const page = sealBackfillPage(db, { dataset, market, now, maxRecords: records, maxBytes: maxBatchBytes, ledger });
        sealed.push(...page.sealed);
        work.backfill += page.sealed.length;
        if (page.done || page.blocked) break;
      }
    }
  }
  if (snapshots) {
    for (const market of summaryMarkets(db)) {
      for (;;) {
        if (sealed.length >= budget) return { sealed, work, more: true };
        const page = sealSnapshotPage(db, { market, now, maxRecords: records, maxBytes: maxBatchBytes });
        sealed.push(...page.sealed);
        work.snapshots += page.sealed.length;
        if (page.done || page.idle) break;
      }
    }
  }
  return { sealed, work, more: false };
}

export function sealArchiveBatchesInDatabase(db, options = {}) {
  return sealArchiveStepInDatabase(db, options).sealed;
}

export function readSealedBatchInDatabase(db, batchId) {
  if (!isBatchId(batchId)) return null;
  const row = db.prepare(`SELECT ${HEADER_COLUMNS.split(", ").map((column) => "b." + column.trim()).join(", ")}, p.payload FROM archive_batches b
    JOIN archive_batch_payloads p ON p.batch_no = b.batch_no WHERE b.batch_id = ?`).get(batchId);
  if (!row || row.payload_dropped_at != null || !row.payload) return null;
  return { header: headerView(row), gzip: Buffer.from(row.payload) };
}

export function readBatchHeaderInDatabase(db, batchId) {
  if (!isBatchId(batchId)) return null;
  return headerView(db.prepare(`SELECT ${HEADER_COLUMNS} FROM archive_batches WHERE batch_id = ?`).get(batchId)) || null;
}

// Manifest: headers (never payloads) of one partition after a sequence.
export function listBatchHeadersInDatabase(db, { dataset, market, source, afterSequence = 0, limit = 500, replicaId = null }) {
  if (!DATASETS[dataset] || !SOURCES.includes(source) || typeof market !== "string" || !market || market.length > LIMITS.maxMarketLength) return null;
  const after = Number.isSafeInteger(afterSequence) && afterSequence >= 0 ? afterSequence : 0;
  const size = Math.min(Math.max(1, Math.floor(limit) || 1), 500);
  const rows = db.prepare(`SELECT ${HEADER_COLUMNS} FROM archive_batches WHERE dataset = ? AND source_type = ? AND market_key = ? AND sequence > ?
    ORDER BY sequence LIMIT ?`).all(dataset, source, market, after, size + 1);
  const batches = rows.slice(0, size).map(headerView);
  // For the asking replica: which of these it already holds, and how. A
  // replica skips downloading a batch it holds through a legacy attestation
  // (docs/ARCHIVE_PROTOCOL.md, "Legacy archives").
  if (replicaId && batches.length) {
    const receipt = db.prepare("SELECT kind, receipt_id FROM archive_receipts WHERE replica_id = ? AND batch_id = ?");
    for (const header of batches) {
      const held = receipt.get(replicaId, header.batchId);
      header.receipt = held ? { kind: held.kind, receiptId: held.receipt_id } : null;
    }
  }
  return { batches, next: rows.length > size ? batches.at(-1).sequence : null };
}

// Receipts ---------------------------------------------------------------------------

const receiptIdFor = (replicaId, batchId, sha256) => "rc_" + sha256Hex(canonicalJson({ protocol: PROTOCOL, replicaId, batchId, sha256 })).slice(0, 40);

function creditRows(db, dataset, market, source, slot, refs) {
  const spec = LEDGER_DATASETS[dataset];
  if (!spec?.tracked || !refs?.length) return 0;
  const credit = spec.raw
    ? db.prepare(`UPDATE ${spec.table} SET archive_mask = archive_mask | (1 << ?) WHERE raw_id = ? AND archive_rev = ?`)
    : db.prepare(`UPDATE ${spec.table} SET archive_mask = archive_mask | (1 << ?) WHERE market_key = ? AND item_key = ? AND source_type = ?
        AND ${spec.period} = ? AND archive_rev = ?`);
  let credited = 0;
  for (const ref of refs) {
    const result = spec.raw ? credit.run(slot, ref[0], ref[1]) : credit.run(slot, market, ref[0], source, ref[1], ref[2]);
    credited += Number(result.changes);
  }
  return credited;
}

// A replica's verified, durable copy of a batch. Written only when the
// replica echoes the batch's sha256 and recordCount; credits the replica's
// bit on every record whose archive_rev still equals the revision in the
// batch. Idempotent: a repeated ack returns the original receipt as
// "duplicate" and changes nothing. Lease state is not consulted: an ack
// after the lease expired is accepted when the bytes match.
export function acknowledgeBatchInDatabase(db, { replicaId, batchId, sha256, recordCount, now = nowSeconds(), env = process.env }) {
  const replica = db.prepare("SELECT replica_id, slot, revoked_at FROM archive_replicas WHERE replica_id = ?").get(String(replicaId ?? ""));
  if (!replica) return { error: "replica_not_authorized" };
  if (replica.revoked_at != null) return { error: "replica_revoked" };
  if (!isBatchId(batchId)) return { error: "invalid_request" };
  const batch = db.prepare(`SELECT b.batch_no, b.batch_id, b.dataset, b.market_key, b.source_type, b.sha256, b.record_count, p.record_index
    FROM archive_batches b LEFT JOIN archive_batch_payloads p ON p.batch_no = b.batch_no WHERE b.batch_id = ?`).get(batchId);
  if (!batch) return { error: "batch_unknown" };
  if (sha256 !== batch.sha256) return { error: "checksum_mismatch" };
  if (recordCount !== batch.record_count) return { error: "count_mismatch" };
  const existing = db.prepare("SELECT receipt_id FROM archive_receipts WHERE replica_id = ? AND batch_id = ?").get(replica.replica_id, batch.batch_id);
  if (existing) return { status: "duplicate", receiptId: existing.receipt_id, batchId: batch.batch_id };
  const refs = batch.record_index ? JSON.parse(gunzipSync(batch.record_index).toString("utf8")) : [];
  const credited = creditRows(db, batch.dataset, batch.market_key, batch.source_type, replica.slot, refs);
  const receiptId = receiptIdFor(replica.replica_id, batch.batch_id, batch.sha256);
  writeReceipt(db, { replica, batch, receiptId, credited, kind: "ack", now, env });
  return { status: "recorded", receiptId, batchId: batch.batch_id };
}

// One receipt, of either kind, and its effect on the batch: the replica's
// bit in receipt_mask and, once every required replica holds it,
// replicated_at. Everything that counts receipts reads these.
function writeReceipt(db, { replica, batch, receiptId, credited, kind, now, env = process.env }) {
  db.prepare(`INSERT INTO archive_receipts (replica_id, batch_id, receipt_id, sha256, record_count, credited, received_at, kind)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(replica.replica_id, batch.batch_id, receiptId, batch.sha256, batch.record_count, credited, now, kind);
  db.prepare("UPDATE archive_batches SET receipt_mask = receipt_mask | (1 << ?) WHERE batch_no = ?").run(replica.slot, batch.batch_no);
  const protection = archiveProtectionInDatabase(db, { env });
  if (protection.quorumReady) {
    db.prepare("UPDATE archive_batches SET replicated_at = ? WHERE batch_no = ? AND replicated_at IS NULL AND (receipt_mask & ?) = ?")
      .run(now, batch.batch_no, protection.requiredMask, protection.requiredMask);
  }
}

// Attested coverage ------------------------------------------------------------------
//
// A replica that holds every record of a stored series batch at exactly the
// batch's revisions (its bit is set on each row while archive_rev still
// equals the record revision) gets an 'attested' receipt for it, so a
// legacy import is never downloaded again. Checked after an attestation
// (batches of its partition and key range) and when a batch is sealed.

const MAX_COVERAGE_CANDIDATES = 64;
const COVERAGE_SCAN = 256;

function batchRefs(db, batchNo) {
  const row = db.prepare("SELECT record_index FROM archive_batch_payloads WHERE batch_no = ?").get(batchNo);
  return row?.record_index ? JSON.parse(gunzipSync(row.record_index).toString("utf8")) : null;
}

function replicaHoldsAll(db, batch, slot, refs) {
  const spec = LEDGER_DATASETS[batch.dataset];
  if (!spec?.tracked || spec.raw || !refs?.length) return false;
  const held = db.prepare(`SELECT 1 FROM ${spec.table} WHERE market_key = ? AND item_key = ? AND source_type = ? AND ${spec.period} = ?
    AND archive_rev = ? AND ((archive_mask >> ?) & 1) = 1`);
  return refs.every((ref) => held.get(batch.market_key, ref[0], batch.source_type, ref[1], ref[2], slot));
}

function latestAttestation(db, replicaId, batch) {
  return db.prepare(`SELECT receipt_id FROM archive_attestations WHERE replica_id = ? AND dataset = ? AND market_key = ? AND source_type = ?
    ORDER BY created_at DESC LIMIT 1`).get(replicaId, batch.dataset, batch.market_key, batch.source_type)?.receipt_id ?? null;
}

const attestedReceiptId = (replicaId, batchId, attestation) => "at_" + sha256Hex(canonicalJson({ protocol: PROTOCOL, replicaId, batchId, attestation })).slice(0, 40);

function coverBatch(db, { replica, batch, refs, attestation, now }) {
  if (db.prepare("SELECT 1 FROM archive_receipts WHERE replica_id = ? AND batch_id = ?").get(replica.replica_id, batch.batch_id)) return false;
  if (!replicaHoldsAll(db, batch, replica.slot, refs)) return false;
  const basis = attestation ?? latestAttestation(db, replica.replica_id, batch);
  writeReceipt(db, { replica, batch, receiptId: attestedReceiptId(replica.replica_id, batch.batch_id, basis), credited: 0, kind: "attested", now });
  return true;
}

const BATCH_COLUMNS = "batch_no, batch_id, dataset, market_key, source_type, sha256, record_count, receipt_mask";

// Seal time: `candidates` is the AND of the sealed rows' masks, so only
// replicas whose bit was on every row are checked against the table.
function coverBatchForHoldersInDatabase(db, batchNo, candidates, now) {
  if (!candidates) return 0;
  const batch = db.prepare(`SELECT ${BATCH_COLUMNS} FROM archive_batches WHERE batch_no = ?`).get(batchNo);
  const refs = batchRefs(db, batchNo);
  let covered = 0;
  for (const replica of db.prepare("SELECT replica_id, slot FROM archive_replicas WHERE revoked_at IS NULL AND slot < 53").all()) {
    if (candidates & (1n << BigInt(replica.slot)) && coverBatch(db, { replica, batch, refs, attestation: null, now })) covered += 1;
  }
  return covered;
}

// After an attestation: stored batches of the partition whose key range
// overlaps the attested keys and that the replica has no receipt for.
// Bounded: at most COVERAGE_SCAN headers by index, MAX_COVERAGE_CANDIDATES
// checked, each check stopping at the first record the replica lacks.
function coverAttestedBatchesInDatabase(db, { replica, dataset, market, source, keyFrom, keyTo, attestation, now }) {
  const batches = db.prepare(`SELECT ${BATCH_COLUMNS} FROM (
      SELECT ${BATCH_COLUMNS}, key_to FROM archive_batches INDEXED BY archive_batches_keys_idx
      WHERE dataset = ? AND source_type = ? AND market_key = ? AND payload_dropped_at IS NULL AND key_from <= ?
      ORDER BY key_from DESC LIMIT ?)
    WHERE key_to >= ? AND ((receipt_mask >> ?) & 1) = 0 ORDER BY batch_no LIMIT ?`)
    .all(dataset, source, market, keyTo, COVERAGE_SCAN, keyFrom, replica.slot, MAX_COVERAGE_CANDIDATES);
  let covered = 0;
  for (const batch of batches) if (coverBatch(db, { replica, batch, refs: batchRefs(db, batch.batch_no), attestation, now })) covered += 1;
  return covered;
}

export function readReceiptInDatabase(db, { replicaId, batchId }) {
  const row = db.prepare("SELECT * FROM archive_receipts WHERE replica_id = ? AND batch_id = ?").get(String(replicaId ?? ""), String(batchId ?? ""));
  return row ? { replicaId: row.replica_id, batchId: row.batch_id, receiptId: row.receipt_id, sha256: row.sha256, recordCount: row.record_count,
    credited: row.credited, receivedAt: row.received_at, kind: row.kind } : null;
}

// Payloads of batches every required replica holds are dropped after a
// grace period; headers stay (manifest, chain). Never while the quorum is
// not ready. Bounded: at most `limit` batches per call.
// Bytes of sealed payloads still stored: the replication backlog plus what
// is inside its grace period. Headers only, never the payloads.
export function heldPayloadBytesInDatabase(db) {
  return Number(db.prepare("SELECT COALESCE(SUM(bytes), 0) AS bytes FROM archive_batches INDEXED BY archive_batches_held_idx WHERE payload_dropped_at IS NULL").get().bytes);
}

export function dropReplicatedPayloadsInDatabase(db, { now = nowSeconds(), graceSeconds = payloadGraceSeconds(), limit = 50, env = process.env } = {}) {
  const protection = archiveProtectionInDatabase(db, { env });
  if (!protection.quorumReady) return { dropped: 0, bytes: 0 };
  const rows = db.prepare(`SELECT batch_no, bytes FROM archive_batches INDEXED BY archive_batches_held_idx WHERE payload_dropped_at IS NULL
      AND replicated_at IS NOT NULL AND replicated_at <= ? AND (receipt_mask & ?) = ? ORDER BY batch_no LIMIT ?`)
    .all(now - graceSeconds, protection.requiredMask, protection.requiredMask, limit);
  const drop = db.prepare("UPDATE archive_batches SET payload_dropped_at = ? WHERE batch_no = ?");
  const remove = db.prepare("DELETE FROM archive_batch_payloads WHERE batch_no = ?");
  for (const row of rows) { drop.run(now, row.batch_no); remove.run(row.batch_no); }
  return { dropped: rows.length, bytes: rows.reduce((sum, row) => sum + row.bytes, 0) };
}

// Legacy attestation -----------------------------------------------------------------

const HEX64 = /^[a-f0-9]{64}$/;

function parseAggregateKey(key, integerPeriod) {
  if (typeof key !== "string" || !key.startsWith("agg:") || key.length > LIMITS.maxKeyLength) return null;
  const split = key.lastIndexOf("|");
  if (split <= 4) return null;
  const itemKey = key.slice(4, split);
  const raw = key.slice(split + 1);
  if (!raw) return null;
  if (integerPeriod) {
    if (!/^-?[0-9]+$/.test(raw)) return null;
    const period = Number(raw);
    return Number.isSafeInteger(period) ? { itemKey, period } : null;
  }
  return { itemKey, period: raw };
}

// A replica vouches for records of a legacy (gw-archive/1) archive it has
// verified. Each (key, dataSha256) is compared with the record's CURRENT
// data; exact matches gain the replica's bit at their current revision, the
// rest stays an obligation. The receipt id names the exact (key, revision)
// set, so a repeated attestation yields the same receipt.
export function attestLegacyRecordsInDatabase(db, { replicaId, legacyDataset, partition, records, holdId = null, now = nowSeconds() }) {
  const replica = db.prepare("SELECT replica_id, slot, revoked_at FROM archive_replicas WHERE replica_id = ?").get(String(replicaId ?? ""));
  if (!replica) return { error: "replica_not_authorized" };
  if (replica.revoked_at != null) return { error: "replica_revoked" };
  const dataset = LEGACY_DATASETS[legacyDataset];
  const market = partition?.market;
  const source = partition?.source;
  if (!dataset || !SOURCES.includes(source) || typeof market !== "string" || !market || market.length > LIMITS.maxMarketLength
      || !Array.isArray(records) || records.length > LIMITS.maxAttestationRecords) return { error: "invalid_request" };
  if (records.some((record) => !record || typeof record.key !== "string" || record.key.length > LIMITS.maxKeyLength || !HEX64.test(record.dataSha256 ?? ""))) {
    return { error: "invalid_request" };
  }
  const spec = LEDGER_DATASETS[dataset];
  const read = db.prepare(`SELECT * FROM ${spec.table} WHERE market_key = ? AND item_key = ? AND source_type = ? AND ${spec.period} = ?`);
  const credit = db.prepare(`UPDATE ${spec.table} SET archive_mask = archive_mask | (1 << ?) WHERE market_key = ? AND item_key = ? AND source_type = ?
    AND ${spec.period} = ? AND archive_rev = ?`);
  const matched = [];
  let mismatched = 0;
  let unknown = 0;
  const seen = new Set();
  let keyFrom = null;
  let keyTo = null;
  for (const { key, dataSha256: claimed } of records) {
    if (seen.has(key)) continue;
    seen.add(key);
    const parsed = parseAggregateKey(key, spec.integerPeriod);
    const row = parsed && read.get(market, parsed.itemKey, source, parsed.period);
    if (!row) { unknown += 1; continue; }
    if (dataSha256(recordData(row)) !== claimed) { mismatched += 1; continue; }
    credit.run(replica.slot, market, parsed.itemKey, source, parsed.period, row.archive_rev);
    matched.push({ key, revision: row.archive_rev });
    if (keyFrom === null || parsed.itemKey < keyFrom) keyFrom = parsed.itemKey;
    if (keyTo === null || parsed.itemKey > keyTo) keyTo = parsed.itemKey;
  }
  const receiptId = attestationReceiptId({ replicaId: replica.replica_id, dataset, partition: { market, source }, records: matched });
  db.prepare(`INSERT OR IGNORE INTO archive_attestations (receipt_id, replica_id, dataset, legacy_dataset, market_key, source_type, hold_id,
      submitted, matched, mismatched, unknown, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(receiptId, replica.replica_id, dataset, legacyDataset, market, source, typeof holdId === "string" ? holdId.slice(0, 64) : null,
      records.length, matched.length, mismatched, unknown, now);
  // Stored batches the replica now holds completely need no download.
  const coveredBatches = matched.length
    ? coverAttestedBatchesInDatabase(db, { replica, dataset, market, source, keyFrom, keyTo, attestation: receiptId, now })
    : 0;
  return { receiptId, matched: matched.length, mismatched, unknown, coveredBatches };
}

// Obligations and metrics (scheduler, storage controller, status) ------------------

// Bit expression for a slot, computed by SQLite (64-bit).
const SLOT_BIT = "(1 << ?)";

// Batches a replica still has to fetch: payload available, no receipt from
// it, oldest first. Walks the payload index from `afterBatchNo`, looking at
// no more than `scanLimit` batches; `next` continues the walk.
export function listOutstandingBatchesInDatabase(db, { replicaId, afterBatchNo = 0, limit = 50, scanLimit = 5000 }) {
  const replica = db.prepare("SELECT slot FROM archive_replicas WHERE replica_id = ? AND revoked_at IS NULL").get(String(replicaId ?? ""));
  if (!replica) return { batches: [], next: null };
  const size = Math.min(Math.max(1, limit), 500);
  const scanned = db.prepare(`SELECT COUNT(*) AS n, MAX(batch_no) AS last FROM (${HELD("?", "batch_no")} LIMIT ?)`).get(afterBatchNo, scanLimit);
  const rows = db.prepare(`SELECT * FROM (${HELD("?")} LIMIT ?) WHERE (receipt_mask & ${SLOT_BIT}) = 0 ORDER BY batch_no LIMIT ?`)
    .all(afterBatchNo, scanLimit, replica.slot, size);
  const batches = rows.map(headerView);
  // More may follow: the page is full, or the scan window was exhausted.
  const next = rows.length >= size ? batches.at(-1).batchNo : scanned.n >= scanLimit ? scanned.last : null;
  return { batches, next };
}

// Batches some but not all required replicas hold (payload still stored),
// oldest first: finishing them makes rows prune-eligible.
export function listPartiallyReplicatedBatchesInDatabase(db, { afterBatchNo = 0, limit = 50, scanLimit = 5000, env = process.env } = {}) {
  const { requiredMask } = archiveProtectionInDatabase(db, { env });
  if (!requiredMask) return { batches: [], requiredMask };
  const rows = db.prepare(`SELECT * FROM (${HELD("?")} LIMIT ?)
    WHERE (receipt_mask & ?) <> 0 AND (receipt_mask & ?) <> ? ORDER BY batch_no LIMIT ?`)
    .all(afterBatchNo, scanLimit, requiredMask, requiredMask, requiredMask, limit);
  return { batches: rows.map((row) => ({ ...headerView(row), receiptMask: row.receipt_mask })), requiredMask };
}

// Replica ids holding a receipt for a batch.
export function batchReceiptHoldersInDatabase(db, batchId) {
  return db.prepare("SELECT replica_id FROM archive_receipts WHERE batch_id = ? LIMIT 64").all(String(batchId ?? "")).map((row) => row.replica_id);
}

// Backlog for the storage controller: unsealed rows per dataset (counted up
// to `cap` each, partial indexes only), batches with stored payloads, of
// which not yet held by every required replica, and open backfill walks.
export function archiveBacklogInDatabase(db, { cap = 1_000_000, scanLimit = 100_000, env = process.env } = {}) {
  const unsealedRows = {};
  let capped = false;
  for (const dataset of TRACKED_DATASETS) {
    const { table } = LEDGER_DATASETS[dataset];
    const n = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${table} INDEXED BY ${table}_archive_idx WHERE archive_seq IS NOT NULL LIMIT ?)`).get(cap).n;
    if (n >= cap) capped = true;
    unsealedRows[dataset] = n;
  }
  const { requiredMask, quorumReady } = archiveProtectionInDatabase(db, { env });
  const payload = db.prepare(`SELECT COUNT(*) AS batches, COALESCE(SUM(bytes), 0) AS bytes,
      COALESCE(SUM(CASE WHEN (receipt_mask & ?) = ? AND ? THEN 0 ELSE 1 END), 0) AS unreplicated,
      COALESCE(SUM(CASE WHEN (receipt_mask & ?) = ? AND ? THEN 0 ELSE bytes END), 0) AS unreplicated_bytes
    FROM (${HELD(0, "bytes, receipt_mask")} LIMIT ?)`)
    .get(requiredMask, requiredMask, quorumReady ? 1 : 0, requiredMask, requiredMask, quorumReady ? 1 : 0, scanLimit);
  if (payload.batches >= scanLimit) capped = true;
  const backfillOpen = db.prepare("SELECT COUNT(*) AS n FROM archive_backfill WHERE done_at IS NULL").get().n;
  return {
    unsealedRows,
    unsealedTotal: Object.values(unsealedRows).reduce((sum, n) => sum + n, 0),
    payloadBatches: payload.batches,
    payloadBytes: payload.bytes,
    unreplicatedBatches: payload.unreplicated,
    unreplicatedBytes: payload.unreplicated_bytes,
    backfillOpen,
    journalSeq: journalSeqInDatabase(db),
    capped,
  };
}

// What a replica sees about itself (GET /v2/status).
export function replicaStatusInDatabase(db, replica, { scanLimit = 20_000 } = {}) {
  const outstanding = db.prepare(`SELECT COUNT(*) AS batches, COALESCE(SUM(bytes), 0) AS bytes FROM (${HELD(0, "bytes, receipt_mask")} LIMIT ?)
    WHERE (receipt_mask & ${SLOT_BIT}) = 0`).get(scanLimit, replica.slot);
  const last = db.prepare("SELECT batch_id, receipt_id, received_at FROM archive_receipts WHERE replica_id = ? ORDER BY received_at DESC LIMIT 1").get(replica.replicaId);
  return {
    protocol: PROTOCOL,
    replicaId: replica.replicaId,
    deviceId: replica.deviceId,
    label: replica.label,
    slot: replica.slot,
    required: replica.required,
    permission: true,
    outstanding: { batches: outstanding.batches, bytes: outstanding.bytes, capped: outstanding.batches >= scanLimit },
    lastReceipt: last ? { batchId: last.batch_id, receiptId: last.receipt_id, receivedAt: last.received_at } : null,
    lastSeenAt: replica.lastSeenAt,
    datasets: Object.keys(DATASETS),
  };
}

export { PERIOD_COLUMNS };
