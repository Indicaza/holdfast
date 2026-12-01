// Database figures for the storage controller, computed on whatever
// connection is given (the metrics worker's read-only one in production,
// a test database in tests). Every query is index-driven or bounded except
// the optional per-table row counts (`countRows`), which the runner asks
// for only every half hour.
import { LIMITS } from "./protocol.js";
import { archiveBacklogInDatabase, archiveProtectionInDatabase, journalSeqInDatabase } from "./ledger.js";
import { measureMarketStorageInDatabase } from "../Market/marketSeries.js";
import { protectedRowCountsInDatabase } from "./storageController.js";

const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

// Required, active replicas seen within LIMITS.offlineAfterSeconds: their
// last authenticated call (archive_replicas.last_seen_at) or, where the
// scheduler (migration 28, a parallel branch) is installed, its last
// heartbeat, whichever is newer.
export function replicaAvailabilityInDatabase(db, { now, env = process.env } = {}) {
  const protection = archiveProtectionInDatabase(db, { env });
  const scheduler = tableExists(db, "archive_replica_state");
  const rows = db.prepare(scheduler
    ? `SELECT r.replica_id, MAX(COALESCE(r.last_seen_at, 0), COALESCE(s.last_heartbeat_at, 0)) AS seen FROM archive_replicas r
        LEFT JOIN archive_replica_state s ON s.replica_id = r.replica_id WHERE r.required = 1 AND r.revoked_at IS NULL`
    : "SELECT replica_id, COALESCE(last_seen_at, 0) AS seen FROM archive_replicas WHERE required = 1 AND revoked_at IS NULL").all();
  const online = rows.filter((row) => Number(row.seen) >= now - LIMITS.offlineAfterSeconds).length;
  return { registered: rows.length, online, quorum: protection.quorum, quorumReady: protection.quorumReady, source: scheduler ? "scheduler" : "last_seen" };
}

export function collectStorageControllerFigures(db, { now, countRows = false, measureMarket = false, env = process.env } = {}) {
  const value = (sql) => Number(Object.values(db.prepare(sql).get() ?? {})[0]);
  const rawLastHour = db.prepare("SELECT COUNT(*) AS rows, COALESCE(SUM(length(items)), 0) + COUNT(*) * 120 AS bytes FROM market_raw_observations WHERE received_at >= ?").get(now - 3600);
  return {
    pageSize: value("PRAGMA page_size"),
    pageCount: value("PRAGMA page_count"),
    freelistPages: value("PRAGMA freelist_count"),
    backlog: archiveBacklogInDatabase(db, { cap: 200_000, scanLimit: 20_000, env }),
    journalSeq: journalSeqInDatabase(db),
    rawLastHour: { rows: Number(rawLastHour.rows), bytes: Number(rawLastHour.bytes) },
    replicas: replicaAvailabilityInDatabase(db, { now, env }),
    marketBytes: measureMarket ? measuredMarketBytes(db) : null,
    rowCounts: countRows ? protectedRowCountsInDatabase(db, { env }) : null,
  };
}

// Bytes the Auction House uses (dbstat reads every page: minutes on
// production). Null if it cannot be measured; the other figures still count.
export function measuredMarketBytes(db) {
  try { return measureMarketStorageInDatabase(db).bytes; } catch { return null; }
}

export function passiveCheckpoint(db) {
  const row = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() ?? {};
  return { mode: "passive", busy: Number(row.busy ?? 0), logPages: Number(row.log ?? 0), checkpointedPages: Number(row.checkpointed ?? 0) };
}
