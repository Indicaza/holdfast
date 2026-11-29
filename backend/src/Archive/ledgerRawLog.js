// The append-only raw log (dataset ah-raw, docs/ARCHIVE_PROTOCOL.md).
// market_observations keeps only the latest observation per key, so the
// evidence of every accepted snapshot part is appended here, in the same
// transaction as the ingestion write, before anything can overwrite it.
import { gunzipSync, gzipSync } from "node:zlib";

// One raw record must stay under LIMITS.maxRecordBytes (512 KiB) as
// canonical JSON. A part whose items are larger is stored as several rows
// (same snapshot, part and parts); their items together are the part.
export const RAW_ITEMS_BUDGET_BYTES = 384 * 1024;

function pieces(items) {
  const out = [];
  let current = [];
  let bytes = 0;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item) ?? "null") + 1;
    if (current.length && bytes + size > RAW_ITEMS_BUDGET_BYTES) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length || !out.length) out.push(current);
  return out;
}

// Appends the items of one accepted snapshot part. Provenance comes from
// the snapshot row (beginMarketSnapshotInDatabase wrote it in this or an
// earlier transaction). Returns the raw ids written.
export function appendRawObservationsInDatabase(db, { snapshotId, observedAt, items, now }) {
  const snapshot = db.prepare(`SELECT id, market_key, source_type, source_id, coverage, scope_key, contributor_key, part, parts
    FROM market_snapshots WHERE id = ?`).get(snapshotId);
  if (!snapshot) return [];
  const insert = db.prepare(`INSERT INTO market_raw_observations (snapshot_id, market_key, source_type, source_id, coverage, scope_key,
      contributor_key, observed_at, received_at, part, parts, item_count, items) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const ids = [];
  for (const piece of pieces(items || [])) {
    const blob = gzipSync(Buffer.from(JSON.stringify(piece), "utf8"), { level: 6 });
    const result = insert.run(snapshot.id, snapshot.market_key, snapshot.source_type, snapshot.source_id, snapshot.coverage, snapshot.scope_key,
      snapshot.contributor_key || "", observedAt, now, snapshot.part, snapshot.parts, piece.length, blob);
    ids.push(Number(result.lastInsertRowid));
  }
  return ids;
}

// A stored raw row as the record payload RAW_FIELDS names.
export function rawRecordData(row) {
  return {
    rawId: row.raw_id,
    snapshotId: row.snapshot_id,
    marketKey: row.market_key,
    sourceType: row.source_type,
    sourceId: row.source_id,
    coverage: row.coverage,
    scopeKey: row.scope_key,
    contributorKey: row.contributor_key,
    observedAt: row.observed_at,
    receivedAt: row.received_at,
    part: row.part,
    parts: row.parts,
    itemCount: row.item_count,
    items: JSON.parse(gunzipSync(row.items).toString("utf8")),
  };
}
