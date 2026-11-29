// Archive-gated retention on real (temporary) databases: quorum, the
// revision race, bounded transactions, SQLITE_BUSY, coarser rows and
// current prices, and a runtime guard that fails on any DELETE of an
// unprotected gated row from any maintenance path.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { guildDatabaseFile, withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { maintainMarketsIfDue } from "../src/Market/marketRefresh.js";
import { pruneMarketDataInDatabase, recordMarketSnapshotInDatabase, runMarketMaintenanceInDatabase } from "../src/Market/marketRepository.js";
import { RETENTION, rollUpSeriesInDatabase } from "../src/Market/marketSeries.js";
import { pruneProtectedMarketDataInDatabase } from "../src/Archive/storageController.js";
import { createRunnerMemory, pruneBackoffSeconds, runStorageControllerTick } from "../src/Archive/storageControllerRunner.js";
import {
  archiveRetentionEnabled,
  gatedDeleteSql,
  GATED_TABLES,
  isBusyError,
  RETENTION_TARGET_DEFAULTS,
  RETENTION_TARGETS_META_KEY,
  retentionTargets,
  retentionTargetsInDatabase,
  runGatedDeleteInDatabase,
} from "../src/Archive/storageControllerRetention.js";
import { ensureTestReplicasInDatabase, replicateEverythingInDatabase } from "../testSupport/storageProtection.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

const HOUR = 3600;
const DAY = 86400;
// Monday 2 November 2026, 00:00 UTC.
const T0 = Date.UTC(2026, 10, 2) / 1000;
const API = { marketKey: "api:us:house-120", kind: "api_house", region: "us", houseId: 120, faction: "alliance", name: "API" };
const item = (itemId, price) => ({ itemKey: `i:${itemId}`, itemId, minUnitBuyout: price, typicalUnitBuyout: price, maxUnitBuyout: price, quantity: 3, listings: 1 });
let sequence = 0;
const snapshot = (at, price, items = [1, 2, 3]) => withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, {
  market: API, sourceType: "official_api", sourceId: `s-${(sequence += 1)}`, coverage: "full", scope: "api:auctions", observedAt: at, now: at,
  items: items.map((id) => item(id, price + id)),
}));
const count = (table, where = "1") => withGuildDatabase((db) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n));
const gatedRows = () => Object.fromEntries(Object.keys(GATED_TABLES).map((table) => [table, count(table)]));
const quiet = { info() {}, warn() {}, error() {} };
// Nothing removed from any gated table (roll-ups may add weeks and months).
const assertNothingPruned = (before, message) => {
  for (const [table, rows] of Object.entries(gatedRows())) assert.ok(rows >= before[table], `${message}: ${table} ${before[table]} → ${rows}`);
};

// Four days of hourly snapshots of three items, ending at `end`.
function seed(end = T0 + 4 * DAY) {
  for (let at = end - 4 * DAY; at < end; at += HOUR) snapshot(at, 100 + ((at / HOUR) % 5));
  return end;
}

test("retention targets: defaults equal RETENTION, environment and app_meta override, floors hold", () => withHttpApp(async () => {
  assert.equal(RETENTION_TARGET_DEFAULTS.hourlyHours, RETENTION.hourlyHours);
  assert.equal(RETENTION_TARGET_DEFAULTS.watchedHourlyHours, RETENTION.watchedHourlyHours);
  assert.equal(RETENTION_TARGET_DEFAULTS.dailyDays, RETENTION.dailyDays);
  assert.equal(RETENTION_TARGET_DEFAULTS.watchedDailyDays, RETENTION.watchedDailyDays);
  assert.equal(RETENTION_TARGET_DEFAULTS.weeklyWeeks, RETENTION.weeklyWeeks);
  assert.equal(RETENTION_TARGET_DEFAULTS.monthlyMonths, RETENTION.monthlyMonths);
  assert.equal(RETENTION_TARGET_DEFAULTS.rawHours, 48);
  const env = { ARCHIVE_RETENTION_RAW_HOURS: "72", ARCHIVE_RETENTION_HOURLY_HOURS: "2", ARCHIVE_RETENTION_DAILY_DAYS: "60", ARCHIVE_RETENTION_WEEKLY_WEEKS: "x" };
  const targets = retentionTargets({ env });
  assert.equal(targets.rawHours, 72);
  assert.equal(targets.hourlyHours, 24, "raised to the 24-hour floor");
  assert.equal(targets.dailyDays, 60);
  assert.equal(targets.watchedDailyDays, 90);
  assert.equal(targets.weeklyWeeks, 52, "invalid values are ignored");
  assert.equal(retentionTargets({ env, stored: { dailyDays: 120 } }).watchedDailyDays, 120, "watched windows are never shorter than normal ones");
  withGuildTransaction((db) => db.prepare("INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, '2026-11-01')").run(RETENTION_TARGETS_META_KEY, JSON.stringify({ rawHours: 96 })));
  assert.equal(withGuildDatabase((db) => retentionTargetsInDatabase(db, { env })).rawHours, 96, "app_meta wins");
  withGuildTransaction((db) => db.prepare("UPDATE app_meta SET value = '{nope' WHERE key = ?").run(RETENTION_TARGETS_META_KEY));
  assert.equal(withGuildDatabase((db) => retentionTargetsInDatabase(db, { env })).rawHours, 72);
  assert.equal(archiveRetentionEnabled({}), false, "automatic retention is off by default");
  assert.equal(archiveRetentionEnabled({ ARCHIVE_RETENTION: "on" }), true);
}));

test("the gated DELETE carries the protection predicate on the key subquery and the row; nothing while unprotected", () => {
  const sql = gatedDeleteSql("market_series_hourly", "hour < ?", "(archive_mask & 3) = 3");
  assert.equal(sql.match(/\(archive_mask & 3\) = 3/g).length, 2);
  assert.match(sql, /LIMIT \?\)/);
  assert.equal(gatedDeleteSql("market_series_hourly", "hour < ?", "0"), null);
  assert.throws(() => gatedDeleteSql("market_summaries", "1", "1"), /not a prune-gated table/);
  assert.equal(isBusyError({ errcode: 5 }), true);
  assert.equal(isBusyError({ errcode: 517 }), true, "SQLITE_BUSY_SNAPSHOT");
  assert.equal(isBusyError(new Error("database is locked")), true);
  assert.equal(isBusyError(new Error("no such table")), false);
  assert.equal(pruneBackoffSeconds(1), 60);
  assert.equal(pruneBackoffSeconds(20), 3600);
});

test("with the quorum not ready nothing gated is pruned, whatever the masks say", () => withHttpApp(async () => {
  const now = seed();
  const before = gatedRows();
  // No replica at all.
  assert.deepEqual(withGuildTransaction((db) => pruneProtectedMarketDataInDatabase(db, { now })).skipped, "quorum_not_ready");
  // One replica of the two required, holding everything.
  withGuildTransaction((db) => {
    const { requiredMask } = ensureTestReplicasInDatabase(db, { count: 1 });
    for (const table of Object.keys(GATED_TABLES)) db.prepare(`UPDATE ${table} SET archive_mask = ?`).run(requiredMask);
  });
  withGuildTransaction((db) => pruneProtectedMarketDataInDatabase(db, { now }));
  withGuildTransaction((db) => pruneMarketDataInDatabase(db, now));
  withGuildTransaction((db) => runMarketMaintenanceInDatabase(db, now, { measure: false }));
  assertNothingPruned(before, "one replica of two: nothing pruned by any path");
  // A quorum of one (ARCHIVE_REQUIRED_REPLICAS=1): the same rows go.
  const removed = withGuildTransaction((db) => pruneProtectedMarketDataInDatabase(db, { now, env: { ARCHIVE_REQUIRED_REPLICAS: "1" } })).removed;
  assert.ok(removed.hourly > 0 && removed.raw > 0, JSON.stringify(removed));
}));

test("a record modified between archival and pruning is not deleted", () => withHttpApp(async () => {
  const now = seed();
  withGuildTransaction(replicateEverythingInDatabase);
  // A late observation revises item 1's row for an hour 3 days ago (past
  // retention) after every replica verified the old revision.
  const late = now - 3 * DAY + 30 * 60;
  const hour = Math.floor(late / HOUR);
  const key = `market_key = '${API.marketKey}' AND item_key = 'i:1' AND hour = ${hour}`;
  const revision = withGuildDatabase((db) => db.prepare(`SELECT archive_rev FROM market_series_hourly WHERE ${key}`).get().archive_rev);
  withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, { market: API, sourceType: "official_api", sourceId: "late", coverage: "full",
    scope: "api:auctions:commodities", observedAt: late, now, items: [item(1, 5)] }));
  const revised = withGuildDatabase((db) => db.prepare(`SELECT archive_rev, archive_mask FROM market_series_hourly WHERE ${key}`).get());
  assert.ok(revised.archive_rev > revision && revised.archive_mask === 0, "the change took a new revision held by no replica");
  const removed = withGuildTransaction((db) => pruneProtectedMarketDataInDatabase(db, { now, batchRows: 50 })).removed;
  assert.ok(removed.hourly > 0, "unchanged old rows are pruned");
  assert.equal(count("market_series_hourly", key), 1, "the revised row stays until its new revision is archived");
  assert.equal(count("market_series_hourly", `market_key = '${API.marketKey}' AND item_key = 'i:2' AND hour = ${hour}`), 0, "its unchanged neighbour went");
  // Inside one transaction: the bump and the delete, the predicate is read by the DELETE itself.
  withGuildTransaction((db) => {
    db.prepare(`UPDATE market_series_hourly SET archive_mask = 3 WHERE ${key}`).run();
    db.prepare(`UPDATE market_series_hourly SET min_low = 4 WHERE ${key}`).run();
    assert.equal(runGatedDeleteInDatabase(db, { table: "market_series_hourly", where: key, limit: 10 }), 0);
  });
  assert.equal(count("market_series_hourly", key), 1);
}));

test("pruning keeps current prices, coarser rows and recent history", () => withHttpApp(async () => {
  // 50 days so days, weeks and months become final.
  const end = T0 + 50 * DAY;
  for (let at = T0; at < end; at += 6 * HOUR) snapshot(at, 100 + ((at / HOUR) % 7));
  withGuildTransaction((db) => rollUpSeriesInDatabase(db, end, { sinceDays: Infinity }));
  withGuildTransaction(replicateEverythingInDatabase);
  const summaries = withGuildDatabase((db) => JSON.stringify(db.prepare("SELECT * FROM market_summaries ORDER BY item_key").all()));
  const days = withGuildDatabase((db) => db.prepare("SELECT DISTINCT market_key, item_key, source_type, date(hour * 3600, 'unixepoch') AS day FROM market_series_hourly").all());
  const result = withGuildTransaction((db) => pruneProtectedMarketDataInDatabase(db, { now: end, batchRows: 40 }));
  assert.ok(result.removed.hourly > 0 && result.removed.daily > 0, JSON.stringify(result.removed));
  assert.ok(result.maxRowsInTransaction <= 40);
  assert.equal(withGuildDatabase((db) => JSON.stringify(db.prepare("SELECT * FROM market_summaries ORDER BY item_key").all())), summaries, "current prices untouched");
  for (const day of days) {
    assert.equal(count("market_series_daily", `market_key = '${day.market_key}' AND item_key = '${day.item_key}' AND day = '${day.day}'`)
      + count("market_series_weekly", `market_key = '${day.market_key}' AND item_key = '${day.item_key}' AND final = 1 AND week <= '${day.day}' AND date(week, '+6 days') >= '${day.day}'`) > 0, true,
    `every pruned hour's day survives at a coarser resolution (${day.day})`);
  }
  assert.ok(count("market_series_hourly", `hour >= ${Math.floor((end - RETENTION.hourlyHours * HOUR) / HOUR)}`) > 0, "the last 48 hours are kept");
  assert.equal(count("market_series_monthly"), withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM market_series_monthly").get().n));
  assert.ok(count("market_series_weekly") > 0 && count("market_series_monthly") > 0, "weeks and months inside their targets are kept");
  // Raw rows younger than 48 h stay.
  assert.equal(count("market_raw_observations", `received_at < ${end - 48 * HOUR}`), 0);
  assert.ok(count("market_raw_observations") > 0);
}));

test("the runner prunes in bounded transactions, yields between them and resumes across ticks", () => withHttpApp(async () => {
  const now = seed();
  withGuildTransaction(replicateEverythingInDatabase);
  const before = Object.values(gatedRows()).reduce((a, b) => a + b, 0);
  const perTransaction = [];
  const transaction = (run) => withGuildTransaction((db) => {
    const rows = () => Object.keys(GATED_TABLES).reduce((sum, table) => sum + db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
    const start = rows();
    const result = run(db);
    perTransaction.push(start - rows());
    return result;
  });
  const memory = createRunnerMemory();
  let yields = 0;
  const sample = async () => ({ filesystemFreeBytes: 10 * 1024 ** 3, replicasOnline: 2, replicasRequired: 2, walBytes: 0, archiveBacklogBytes: 0 });
  const tick = (at) => runStorageControllerTick({ now: () => at, sample, memory, retention: true, transaction, batchRows: 20, maxPruneBatches: 5,
    yieldFn: async () => { yields += 1; }, log: quiet });
  const first = await tick(now);
  assert.equal(first.prune.more, true, "a tick does a bounded amount of work");
  assert.ok(Math.max(...perTransaction) <= 20, `at most 20 rows per transaction (${Math.max(...perTransaction)})`);
  assert.ok(yields > 0);
  let ticks = 1;
  let last = first;
  while (last.prune.more && ticks < 200) {
    last = await tick(now + ticks);
    ticks += 1;
  }
  assert.equal(last.prune.more, false);
  assert.ok(Math.max(...perTransaction) <= 20);
  const after = Object.values(gatedRows()).reduce((a, b) => a + b, 0);
  assert.ok(after < before);
  const row = withGuildDatabase((db) => db.prepare("SELECT last_prune, last_prune_at FROM archive_storage_controller").get());
  assert.equal(row.last_prune_at, now + ticks - 1);
  assert.equal(JSON.parse(row.last_prune).more, false);
  // Retention off: the runner never prunes.
  withGuildTransaction(replicateEverythingInDatabase);
  const off = await runStorageControllerTick({ now: () => now + 7 * DAY, sample, retention: false, log: quiet });
  assert.equal(off.prune, null);
}));

test("SQLITE_BUSY from another connection backs off instead of failing", () => withHttpApp(async () => {
  const now = seed();
  withGuildTransaction(replicateEverythingInDatabase);
  const before = gatedRows();
  withGuildDatabase((db) => db.exec("PRAGMA busy_timeout = 50"));
  const other = new DatabaseSync(guildDatabaseFile());
  const memory = createRunnerMemory();
  const sample = async () => ({ filesystemFreeBytes: 10 * 1024 ** 3, replicasOnline: 2, replicasRequired: 2, walBytes: 0, archiveBacklogBytes: 0 });
  try {
    other.exec("BEGIN IMMEDIATE");
    const busy = await runStorageControllerTick({ now: () => now, sample, memory, retention: true, log: quiet });
    assert.equal(busy.busy, true);
    assert.equal(busy.error, null, "not an error, just busy");
    assert.deepEqual(gatedRows(), before);
    other.exec("COMMIT");
    const waiting = await runStorageControllerTick({ now: () => now + 10, sample, memory, retention: true, log: quiet });
    assert.equal(waiting.prune.skipped, "backoff", "backs off before trying again");
    const done = await runStorageControllerTick({ now: () => now + pruneBackoffSeconds(1), sample, memory, retention: true, log: quiet, maxPruneBatches: 10_000 });
    assert.equal(done.busy, false);
    assert.ok(gatedRows().market_series_hourly < before.market_series_hourly, "pruned once the lock is gone");
  } finally {
    if (other.isTransaction) other.exec("ROLLBACK");
    other.close();
    withGuildDatabase((db) => db.exec("PRAGMA busy_timeout = 5000"));
  }
}));

// Runtime guard: a temporary trigger aborts any DELETE of a gated row that
// not every required replica holds at its current revision. Every
// maintenance path runs under it with half the rows unprotected.
test("no maintenance path deletes an unprotected gated row", () => withHttpApp(async () => {
  const end = T0 + 50 * DAY;
  for (let at = T0; at < end; at += 6 * HOUR) snapshot(at, 100 + ((at / HOUR) % 7));
  withGuildTransaction((db) => rollUpSeriesInDatabase(db, end, { sinceDays: Infinity }));
  const mask = withGuildTransaction(replicateEverythingInDatabase);
  withGuildTransaction((db) => {
    // Item 2 revised everywhere: no replica holds its current revisions.
    for (const table of Object.keys(GATED_TABLES)) {
      if (table !== "market_raw_observations") db.prepare(`UPDATE ${table} SET archive_mask = 0 WHERE item_key = 'i:2'`).run();
    }
    db.prepare("UPDATE market_raw_observations SET archive_mask = 0 WHERE raw_id % 2 = 0").run();
    for (const table of Object.keys(GATED_TABLES)) {
      db.exec(`CREATE TEMP TRIGGER guard_${table} BEFORE DELETE ON main.${table} WHEN (OLD.archive_mask & ${mask}) <> ${mask}
        BEGIN SELECT RAISE(ABORT, 'unprotected delete of ${table}'); END`);
    }
  });
  const before = gatedRows();
  withGuildTransaction((db) => pruneMarketDataInDatabase(db, end));
  withGuildTransaction((db) => runMarketMaintenanceInDatabase(db, end + 7 * HOUR, { measure: false }));
  await maintainMarketsIfDue({ now: end + 14 * HOUR, yieldFn: async () => {}, retention: true, measure: async () => ({ status: "ok", bytes: 0 }) });
  withGuildTransaction((db) => pruneProtectedMarketDataInDatabase(db, { now: end + DAY }));
  await runStorageControllerTick({ now: () => end + DAY, sample: async () => ({ filesystemFreeBytes: 10 * 1024 ** 3 }), retention: true, log: quiet, maxPruneBatches: 10_000 });
  const after = gatedRows();
  assert.ok(after.market_series_hourly < before.market_series_hourly && after.market_raw_observations < before.market_raw_observations, "protected rows were pruned");
  assert.ok(count("market_series_hourly", "item_key = 'i:2'") > 0 && count("market_raw_observations", "raw_id % 2 = 0") > 0, "unprotected rows all remain");
  assert.equal(count("market_series_hourly", "item_key = 'i:2' AND hour < " + Math.floor((end - 3 * DAY) / HOUR)) > 0, true);
}));

test("six-hourly maintenance leaves gated tables alone unless ARCHIVE_RETENTION is on", () => withHttpApp(async () => {
  const now = seed();
  withGuildTransaction(replicateEverythingInDatabase);
  const before = gatedRows();
  const previous = process.env.ARCHIVE_RETENTION;
  delete process.env.ARCHIVE_RETENTION;
  try {
    const result = await maintainMarketsIfDue({ now, yieldFn: async () => {}, measure: async () => ({ status: "ok", bytes: 0 }) });
    assert.equal(result.pruned.hourly, undefined);
    assertNothingPruned(before, "retention off: bookkeeping only");
    const recorded = withGuildDatabase((db) => JSON.parse(db.prepare("SELECT detail FROM market_maintenance WHERE name = 'prune'").get().detail));
    assert.equal(recorded.retention, "off");
  } finally {
    if (previous === undefined) delete process.env.ARCHIVE_RETENTION; else process.env.ARCHIVE_RETENTION = previous;
  }
}));
