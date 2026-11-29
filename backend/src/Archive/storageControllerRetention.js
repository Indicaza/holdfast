// Archive-gated retention: the one place a DELETE of a prune-gated table
// (market_series_hourly/daily/weekly/monthly, market_raw_observations) is
// written. docs/ARCHIVE_PROTOCOL.md, "Storage controller";
// docs/DATA_RETENTION.md, "Archive-gated retention".
//
// Rules every statement built here follows:
//   - The ledger's protection predicate ("every required replica holds this
//     row's exact current revision", archiveProtectedPredicate) is part of
//     the DELETE statement itself, inside the key subquery and again on the
//     outer row. A data change resets archive_mask in the same transaction
//     as the change (migration 27 triggers), so a revision bumped between
//     any earlier check and this statement simply fails the predicate.
//   - The protection (required mask, quorum) is read inside the caller's
//     transaction, never cached across transactions, so a replica granted
//     or revoked in between is always respected.
//   - While the quorum is not ready the predicate is "0": no statement is
//     built at all and nothing is deleted.
//   - Each statement deletes at most `limit` rows, chosen by primary key.
//
// This module imports nothing from Market/ (marketSeries.js imports it).
// backend/test/storageControllerGuard.test.js fails if a DELETE of a gated
// table appears anywhere else.
import { archiveProtectedPredicate, archiveProtectionInDatabase } from "./ledger.js";

export const GATED_TABLES = Object.freeze({
  market_raw_observations: Object.freeze(["raw_id"]),
  market_series_hourly: Object.freeze(["market_key", "item_key", "source_type", "hour"]),
  market_series_daily: Object.freeze(["market_key", "item_key", "source_type", "day"]),
  market_series_weekly: Object.freeze(["market_key", "item_key", "source_type", "week"]),
  market_series_monthly: Object.freeze(["market_key", "item_key", "source_type", "month"]),
});

// Automatic pruning of gated tables (the storage controller's runner and
// the six-hourly market maintenance) only runs with ARCHIVE_RETENTION=on.
// Off by default: activation needs human approval after live verification
// (docs/DATA_RETENTION.md, "Activation runbook"). Explicit calls (tests,
// the offline rebuild) are gated by protection alone.
export function archiveRetentionEnabled(env = process.env) {
  return ["on", "true", "1"].includes(String(env.ARCHIVE_RETENTION ?? "").trim().toLowerCase());
}

// Retention targets: how old a row must be before it may be pruned (once
// protected and once its coarser roll-up exists). Defaults reconcile the
// protocol's initial targets with marketSeries.RETENTION, which the charts
// read (a test keeps the two equal):
//   raw 48 h                       ah-raw (received_at)
//   hourly 48 h, watched 7 d       the protocol's "hourly 7 d" is the
//                                  longest hourly window (watched items)
//   daily 30 d, watched 90 d
//   weekly 52 w, monthly 24 months kept until protected, then pruned
// Current prices (market_summaries) are never pruned.
export const RETENTION_TARGET_DEFAULTS = Object.freeze({
  rawHours: 48,
  hourlyHours: 48,
  watchedHourlyHours: 7 * 24,
  dailyDays: 30,
  watchedDailyDays: 90,
  weeklyWeeks: 52,
  monthlyMonths: 24,
});

// Lower bounds, so no configuration can starve a chart range of its rows
// (24h reads hourly, 30d daily, 1y weekly).
export const RETENTION_TARGET_FLOORS = Object.freeze({
  rawHours: 1,
  hourlyHours: 24,
  watchedHourlyHours: 24,
  dailyDays: 30,
  watchedDailyDays: 30,
  weeklyWeeks: 52,
  monthlyMonths: 1,
});

const TARGET_ENV = Object.freeze({
  rawHours: "ARCHIVE_RETENTION_RAW_HOURS",
  hourlyHours: "ARCHIVE_RETENTION_HOURLY_HOURS",
  watchedHourlyHours: "ARCHIVE_RETENTION_WATCHED_HOURLY_HOURS",
  dailyDays: "ARCHIVE_RETENTION_DAILY_DAYS",
  watchedDailyDays: "ARCHIVE_RETENTION_WATCHED_DAILY_DAYS",
  weeklyWeeks: "ARCHIVE_RETENTION_WEEKLY_WEEKS",
  monthlyMonths: "ARCHIVE_RETENTION_MONTHLY_MONTHS",
});

export const RETENTION_TARGETS_META_KEY = "archive_retention_targets";

const positiveInteger = (value) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
};

// Defaults, then environment, then app_meta (the live operator setting).
// Values below a floor are raised to it; watched windows are never
// shorter than the normal ones.
export function retentionTargets({ env = process.env, stored = null } = {}) {
  const targets = { ...RETENTION_TARGET_DEFAULTS };
  for (const [name, variable] of Object.entries(TARGET_ENV)) {
    const value = positiveInteger(env?.[variable]);
    if (value !== null) targets[name] = value;
  }
  if (stored && typeof stored === "object") {
    for (const name of Object.keys(TARGET_ENV)) {
      const value = positiveInteger(stored[name]);
      if (value !== null) targets[name] = value;
    }
  }
  for (const [name, floor] of Object.entries(RETENTION_TARGET_FLOORS)) targets[name] = Math.max(floor, targets[name]);
  targets.watchedHourlyHours = Math.max(targets.watchedHourlyHours, targets.hourlyHours);
  targets.watchedDailyDays = Math.max(targets.watchedDailyDays, targets.dailyDays);
  return Object.freeze(targets);
}

export function retentionTargetsInDatabase(db, { env = process.env } = {}) {
  let stored = null;
  try {
    stored = JSON.parse(db.prepare("SELECT value FROM app_meta WHERE key = ?").get(RETENTION_TARGETS_META_KEY)?.value ?? "null");
  } catch {
    stored = null;
  }
  return retentionTargets({ env, stored });
}

// The protection predicate for a statement in this transaction.
export function protectedSqlInDatabase(db, { env = process.env, alias = "" } = {}) {
  const protection = archiveProtectionInDatabase(db, { env });
  return { protection, sql: archiveProtectedPredicate(protection, alias) };
}

// A bounded, protection-gated DELETE of `table`: rows matching `where`
// (which may reference `${table}.column` in correlated subqueries), at
// most one LIMIT's worth, chosen by primary key. Null while nothing is
// protected (quorum not ready): the caller deletes nothing.
export function gatedDeleteSql(table, where, protectedSql) {
  const key = GATED_TABLES[table];
  if (!key) throw new Error(`${table} is not a prune-gated table`);
  if (!protectedSql || protectedSql === "0") return null;
  const columns = key.join(", ");
  const tuple = key.length === 1 ? columns : `(${columns})`;
  return `DELETE FROM ${table} WHERE ${tuple} IN (SELECT ${columns} FROM ${table} WHERE (${where}) AND ${protectedSql} LIMIT ?) AND ${protectedSql}`;
}

// Runs one gated delete in the caller's transaction. `params` bind `where`;
// the LIMIT is appended. Returns the rows deleted (0 when unprotected).
export function runGatedDeleteInDatabase(db, { table, where, params = [], limit, env = process.env }) {
  const { sql: protectedSql } = protectedSqlInDatabase(db, { env });
  const sql = gatedDeleteSql(table, where, protectedSql);
  if (!sql) return 0;
  return Number(db.prepare(sql).run(...params, Math.max(1, Math.floor(limit))).changes);
}

// Rows `where` selects that are not protected (diagnostics).
export function countUnprotectedInDatabase(db, { table, where, params = [], env = process.env }) {
  const { sql: protectedSql } = protectedSqlInDatabase(db, { env });
  const gate = protectedSql === "0" ? "1" : `NOT ${protectedSql}`;
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE (${where}) AND ${gate}`).get(...params).n);
}

// ah-raw: raw rows received before `cutoff`, walked in raw_id order one
// window of `limit` ids at a time (`afterRawId` is the cursor), so rows
// that stay (not yet protected) are never scanned twice in a run. `done`
// once the window reaches rows newer than the cutoff or the end.
export function runRawPruneBatchInDatabase(db, { cutoff, afterRawId = 0, limit, env = process.env }) {
  const { sql: protectedSql } = protectedSqlInDatabase(db, { env });
  if (protectedSql === "0") return { removed: 0, cursor: afterRawId, done: true };
  const window = db.prepare(`SELECT COUNT(*) AS n, MAX(raw_id) AS hi, MIN(received_at) AS oldest
    FROM (SELECT raw_id, received_at FROM market_raw_observations WHERE raw_id > ? ORDER BY raw_id LIMIT ?)`).get(afterRawId, limit);
  if (!window.n) return { removed: 0, cursor: afterRawId, done: true };
  const removed = runGatedDeleteInDatabase(db, { table: "market_raw_observations", where: "raw_id > ? AND raw_id <= ? AND received_at < ?",
    params: [afterRawId, window.hi, cutoff], limit, env });
  return { removed, cursor: window.hi, done: window.n < limit || window.oldest >= cutoff };
}

// SQLITE_BUSY (5) and its extended codes, SQLITE_LOCKED (6): the database
// is held by another connection. Callers back off instead of failing.
export function isBusyError(error) {
  const code = Number(error?.errcode);
  if (Number.isFinite(code) && [5, 6].includes(code & 0xff)) return true;
  return /database is (locked|busy)|SQLITE_BUSY/i.test(String(error?.message ?? ""));
}
