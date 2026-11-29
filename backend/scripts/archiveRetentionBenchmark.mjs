#!/usr/bin/env node
// Seeded benchmark for archive-gated retention (feat/storage-controller).
//
//   node scripts/archiveRetentionBenchmark.mjs [--items 150] [--days 10] [--markets 2]
//
// Builds a temporary database with hourly full snapshots of every market,
// runs maintenance (roll-ups) and measures every gated table (rows, bytes
// per dbstat, bytes per row) three ways:
//   1. unreplicated   no replica quorum: the gated prune deletes nothing
//   2. protected      every row held by two replicas, then pruned by the
//                     storage controller's bounded tasks (500 rows each)
// plus the prune's transactions, longest transaction and throughput.
// Never touches a real database: the data directory is a fresh temp dir.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? Number(process.argv[index + 1]) : fallback;
};
const ITEMS = arg("items", 150);
const DAYS = arg("days", 10);
const MARKETS = arg("markets", 2);

const directory = await mkdtemp(path.join(os.tmpdir(), "archive-retention-bench-"));
process.env.GUILD_DATA_DIR = directory;
process.env.NODE_ENV = "test";
const { closeGuildDatabase, withGuildDatabase, withGuildTransaction } = await import("../src/Data/database.js");
const { recordMarketSnapshotInDatabase, runMarketMaintenanceInDatabase } = await import("../src/Market/marketRepository.js");
const { storagePruneTasks } = await import("../src/Archive/storageController.js");
const { replicateEverythingInDatabase } = await import("../testSupport/storageProtection.js");

const TABLES = ["market_raw_observations", "market_series_hourly", "market_series_daily", "market_series_weekly", "market_series_monthly", "market_summaries", "archive_batches"];
const HOUR = 3600;
const end = Math.floor(Date.UTC(2026, 10, 23) / 1000);
const start = end - DAYS * 86400;

function measure() {
  return withGuildDatabase((db) => {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const objects = db.prepare("SELECT name, tbl_name AS t FROM sqlite_master WHERE type IN ('table', 'index')").all();
    const out = {};
    for (const table of TABLES) {
      const names = objects.filter((o) => o.t === table).map((o) => o.name);
      const bytes = names.reduce((sum, name) => sum + Number(db.prepare("SELECT COALESCE(SUM(pgsize), 0) AS b FROM dbstat WHERE name = ? AND aggregate = TRUE").get(name).b), 0);
      const rows = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
      out[table] = { rows, bytes, bytesPerRow: rows ? Math.round(bytes / rows) : 0 };
    }
    const page = (name) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get())[0]);
    out.database = { pages: page("page_count"), freelistPages: page("freelist_count"), pageSize: page("page_size"), bytes: page("page_count") * page("page_size") };
    return out;
  });
}

const began = performance.now();
let sequence = 0;
for (let at = start; at < end; at += HOUR) {
  for (let market = 0; market < MARKETS; market += 1) {
    const items = Array.from({ length: ITEMS }, (_, index) => {
      const price = 1000 + index * 13 + ((at / HOUR + index * 7) % 50);
      return { itemKey: `i:${index + 1}`, itemId: index + 1, minUnitBuyout: price, typicalUnitBuyout: price + 5, maxUnitBuyout: price + 50, quantity: 5 + (index % 9), listings: 2 };
    });
    withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, { market: { marketKey: `api:us:house-${200 + market}`, kind: "api_house", region: "us", houseId: 200 + market, faction: "alliance", name: `Bench ${market}` },
      sourceType: "official_api", sourceId: `bench-${(sequence += 1)}`, coverage: "full", scope: "api:auctions", observedAt: at, now: at, items }));
  }
}
const ingestMs = performance.now() - began;
withGuildTransaction((db) => runMarketMaintenanceInDatabase(db, end, { measure: false, retention: false }));
const unreplicated = measure();

withGuildTransaction(replicateEverythingInDatabase);
const tasks = storagePruneTasks(end, { batchRows: 500 });
let next = tasks.next();
let transactions = 0;
let longestMs = 0;
const pruneStarted = performance.now();
while (!next.done) {
  const t = performance.now();
  const result = withGuildTransaction(next.value.run);
  longestMs = Math.max(longestMs, performance.now() - t);
  transactions += 1;
  next = tasks.next(result);
}
const pruneMs = performance.now() - pruneStarted;
const pruned = measure();
const report = {
  workload: { items: ITEMS, days: DAYS, markets: MARKETS, snapshots: sequence, ingestMs: Math.round(ingestMs) },
  unreplicated,
  protectedAndPruned: pruned,
  prune: { removed: next.value.removed, transactions, maxRowsInTransaction: next.value.maxRowsInTransaction, longestTransactionMs: Math.round(longestMs * 10) / 10, totalMs: Math.round(pruneMs) },
};
console.log(JSON.stringify(report, null, 2));
closeGuildDatabase();
await rm(directory, { recursive: true, force: true });
