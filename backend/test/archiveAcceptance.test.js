// Archive lifecycle acceptance tests (Phase 0). They pin the module
// interfaces in docs/ARCHIVE_PROTOCOL.md and fail until their owner lands.
// Each is marked `todo` with its owning branch so main stays green; the owner
// removes the marker in the PR that makes it pass. Do not weaken an
// assertion to make one pass: change the contract in a contract PR instead.
import assert from "node:assert/strict";
import test from "node:test";
import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { recordMarketSnapshotInDatabase } from "../src/Market/marketRepository.js";
import { decodeBatch, assertContinuity } from "../src/Archive/protocol.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

const LEDGER = { todo: "feat/archive-ledger" };
const SCHEDULER = { todo: "feat/archive-scheduler" };
const CONTROLLER = { todo: "feat/storage-controller" };

const T = 1794300000;
const API = { marketKey: "api:us:house-113", kind: "api_house", region: "us", houseId: 113, faction: "alliance", name: "API" };
const item = (itemId, price) => ({ itemKey: `i:${itemId}`, itemId, minUnitBuyout: price, typicalUnitBuyout: price, maxUnitBuyout: price, quantity: 2, listings: 1 });
const snapshot = (at, price, sourceId = `api-${at}`) => withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, {
  market: API, sourceType: "official_api", sourceId, coverage: "full", scope: "api:auctions", observedAt: at, now: at, items: [item(1, price), item(2, price * 2)],
}));

const ledger = () => import("../src/Archive/ledger.js");
const scheduler = () => import("../src/Archive/scheduler.js");
const controller = () => import("../src/Archive/storageController.js");

async function twoReplicas() {
  const { registerReplicaInDatabase } = await ledger();
  return withGuildTransaction((db) => {
    for (const id of ["dev-a", "dev-b"]) {
      db.prepare(`INSERT INTO guildweaver_devices (id, member_id, name, token_hash, created_at, last_seen_at) VALUES (?, 'e2e-commander', ?, ?, '2026-11-01', '2026-11-01')`)
        .run(id, id, "hash-" + id);
    }
    return ["dev-a", "dev-b"].map((deviceId) => registerReplicaInDatabase(db, { deviceId, label: deviceId, required: true, grantedBy: "e2e-commander", now: T }));
  });
}

async function sealAndRead() {
  const { sealArchiveBatchesInDatabase, readSealedBatchInDatabase } = await ledger();
  const sealed = withGuildTransaction((db) => sealArchiveBatchesInDatabase(db, { now: T + 10, maxBatches: 50 }));
  return sealed.map((header) => {
    const stored = withGuildDatabase((db) => readSealedBatchInDatabase(db, header.batchId));
    return decodeBatch(stored.gzip, header);
  });
}

test("ingest journals raw and aggregate records; sealing yields verified, chained, immutable batches", () => withHttpApp(async () => {
  snapshot(T, 100);
  snapshot(T + 60, 101);
  const batches = await sealAndRead();
  const datasets = new Set(batches.map((b) => b.dataset));
  for (const dataset of ["ah-raw", "ah-hourly", "ah-daily"]) assert.ok(datasets.has(dataset), dataset);
  const raw = batches.filter((b) => b.dataset === "ah-raw").flatMap((b) => b.records);
  assert.equal(raw.length, 2, "both raw snapshot parts are preserved even though market_observations keeps only the latest");
  const byPartition = Map.groupBy(batches, (b) => b.dataset + "/" + b.partition.source + "/" + b.partition.market);
  for (const chain of byPartition.values()) chain.reduce((previous, next) => { assertContinuity(previous, next); return next; }, null);
  // Nothing changed: a second seal produces nothing.
  assert.deepEqual(await sealAndRead(), []);
}));

test("a late observation revises an aggregate under a new revision; the old batch is unchanged", () => withHttpApp(async () => {
  snapshot(T, 100);
  const [first] = (await sealAndRead()).filter((b) => b.dataset === "ah-hourly");
  snapshot(T + 30, 90, "late");
  const [second] = (await sealAndRead()).filter((b) => b.dataset === "ah-hourly");
  const key = first.records[0].key;
  const revised = second.records.find((r) => r.key === key);
  assert.ok(revised && revised.revision > first.records[0].revision);
  assertContinuity(first, second);
  const { readSealedBatchInDatabase } = await ledger();
  assert.deepEqual(decodeBatch(withGuildDatabase((db) => readSealedBatchInDatabase(db, first.batchId)).gzip), first);
}));

// Still todo (reported to the contract owner): snapshot() reprices both items,
// so after "change" no row is unchanged and the assertion below cannot hold
// under the contract. Everything before it passes. The intended scenario
// (one item changes) is covered by archiveLedger.test.js, "receipts credit
// only the revision each replica holds".
test("receipts credit only the exact revision; duplicates and mismatches change nothing", () => withHttpApp(async () => {
  const [a, b] = await twoReplicas();
  snapshot(T, 100);
  const hourly = (await sealAndRead()).find((x) => x.dataset === "ah-hourly");
  const { acknowledgeBatchInDatabase, archiveProtectionInDatabase } = await ledger();
  const ack = (replica, extra = {}) => withGuildTransaction((db) => acknowledgeBatchInDatabase(db, { replicaId: replica.replicaId, batchId: hourly.batchId, sha256: hourly.sha256, recordCount: hourly.recordCount, now: T + 20, ...extra }));
  assert.equal(ack(a, { sha256: "0".repeat(64) }).error, "checksum_mismatch");
  assert.equal(ack(a, { recordCount: 99 }).error, "count_mismatch");
  const first = ack(a);
  assert.equal(first.status, "recorded");
  assert.deepEqual(ack(a), { ...first, status: "duplicate" });
  // Item 1's record changes after replica A archived it and before B does.
  // A second scope, so this partial view implies nothing about item 2.
  withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, { market: API, sourceType: "official_api", sourceId: "change", coverage: "full",
    scope: "api:auctions:commodities", observedAt: T + 40, now: T + 40, items: [item(1, 80)] }));
  ack(b);
  const protection = withGuildDatabase((db) => archiveProtectionInDatabase(db));
  const protectedRows = withGuildDatabase((db) => db.prepare(`SELECT COUNT(*) AS n FROM market_series_hourly WHERE (archive_mask & ?) = ?`).get(protection.requiredMask, protection.requiredMask).n);
  assert.equal(protectedRows, 1, "only the unchanged item is held by both replicas at its current revision");
}));

test("legacy v1 attestation credits exact current matches only", () => withHttpApp(async () => {
  const [a] = await twoReplicas();
  snapshot(T, 100);
  const { attestLegacyRecordsInDatabase } = await ledger();
  const { dataSha256, recordData } = await import("../src/Archive/protocol.js");
  const rows = withGuildDatabase((db) => db.prepare("SELECT * FROM market_series_hourly ORDER BY item_key").all());
  const records = rows.map((row, index) => ({ key: `agg:${row.item_key}|${row.hour}`, dataSha256: index === 0 ? dataSha256(recordData(row)) : "f".repeat(64) }));
  records.push({ key: "agg:i:404|1", dataSha256: "e".repeat(64) });
  const partition = { market: API.marketKey, source: "official_api" };
  const result = withGuildTransaction((db) => attestLegacyRecordsInDatabase(db, { replicaId: a.replicaId, legacyDataset: "market-hourly", partition, records, now: T + 5 }));
  assert.deepEqual([result.matched, result.mismatched, result.unknown], [1, 1, 1]);
  const again = withGuildTransaction((db) => attestLegacyRecordsInDatabase(db, { replicaId: a.replicaId, legacyDataset: "market-hourly", partition, records, now: T + 6 }));
  assert.equal(again.receiptId, result.receiptId);
}));

test("revoked research devices lose access immediately; site.admin alone grants nothing", () => withHttpApp(async () => {
  const [a] = await twoReplicas();
  const { authorizeReplicaInDatabase, revokeReplicaInDatabase } = await ledger();
  assert.ok(withGuildDatabase((db) => authorizeReplicaInDatabase(db, "dev-a")));
  withGuildTransaction((db) => revokeReplicaInDatabase(db, a.replicaId, { now: T + 1 }));
  assert.equal(withGuildDatabase((db) => authorizeReplicaInDatabase(db, "dev-a")), null);
  assert.equal(withGuildDatabase((db) => authorizeReplicaInDatabase(db, "unregistered-admin-device")), null);
}));

test("leases: both online progress independently; an offline replica keeps its obligations; expired leases return work", SCHEDULER, () => withHttpApp(async () => {
  const [a, b] = await twoReplicas();
  for (let i = 0; i < 6; i++) snapshot(T + i * 3600, 100 + i);
  await sealAndRead();
  const { heartbeatInDatabase, leaseBatchesInDatabase, replicaAvailabilityInDatabase } = await scheduler();
  const { acknowledgeBatchInDatabase } = await ledger();
  const lease = (r, now) => withGuildTransaction((db) => leaseBatchesInDatabase(db, { replicaId: r.replicaId, now, max: 4 }));
  withGuildTransaction((db) => { heartbeatInDatabase(db, { replicaId: a.replicaId, now: T, freeBytes: 1e12 }); heartbeatInDatabase(db, { replicaId: b.replicaId, now: T, freeBytes: 1e12 }); });
  const leasesA = lease(a, T);
  const leasesB = lease(b, T);
  assert.ok(leasesA.length > 0 && leasesB.length > 0);
  assert.notEqual(leasesA[0].batchId, leasesB[0].batchId, "both online: transfers are staggered");
  assert.equal(lease(a, T + 1).length, 0, "a replica never holds more than its lease budget twice");
  // B goes away. A keeps going; B's obligations remain.
  const ackAll = (r, leases, now) => withGuildTransaction((db) => leases.forEach((l) => acknowledgeBatchInDatabase(db, { replicaId: r.replicaId, batchId: l.batchId, sha256: l.sha256, recordCount: l.recordCount, now })));
  ackAll(a, leasesA, T + 2);
  const later = T + 3600;
  withGuildTransaction((db) => heartbeatInDatabase(db, { replicaId: a.replicaId, now: later, freeBytes: 1e12 }));
  const availability = withGuildDatabase((db) => replicaAvailabilityInDatabase(db, later));
  assert.equal(availability.find((r) => r.replicaId === b.replicaId).online, false);
  assert.ok(lease(a, later).length > 0, "the available replica is never starved by the offline one");
  // B's expired leases return to the pool when it reconnects.
  withGuildTransaction((db) => heartbeatInDatabase(db, { replicaId: b.replicaId, now: later + 1, freeBytes: 1e12 }));
  const resumed = lease(b, later + 1);
  assert.ok(resumed.some((l) => leasesB.some((old) => old.batchId === l.batchId)), "unfinished work is offered again");
}));

test("lease priority completes partially replicated batches first", SCHEDULER, () => withHttpApp(async () => {
  const [a, b] = await twoReplicas();
  for (let i = 0; i < 4; i++) snapshot(T + i * 3600, 100 + i);
  const batches = await sealAndRead();
  const { leaseBatchesInDatabase, heartbeatInDatabase } = await scheduler();
  const { acknowledgeBatchInDatabase } = await ledger();
  const newest = batches.at(-1);
  withGuildTransaction((db) => acknowledgeBatchInDatabase(db, { replicaId: a.replicaId, batchId: newest.batchId, sha256: newest.sha256, recordCount: newest.recordCount, now: T }));
  withGuildTransaction((db) => heartbeatInDatabase(db, { replicaId: b.replicaId, now: T, freeBytes: 1e12 }));
  const [first] = withGuildTransaction((db) => leaseBatchesInDatabase(db, { replicaId: b.replicaId, now: T, max: 1 }));
  assert.equal(first.batchId, newest.batchId);
}));

test("storage controller: hysteresis, cooldown, never overrides an administrator pause", CONTROLLER, async () => {
  const { evaluateStorageController, DEFAULT_CONTROLLER_CONFIG } = await controller();
  const config = { ...DEFAULT_CONTROLLER_CONFIG };
  const GiB = 1024 ** 3;
  const metrics = (freeGiB) => ({ filesystemFreeBytes: freeGiB * GiB, filesystemCapacityBytes: 15 * GiB, reusableBytes: 0, walBytes: 0, databaseBytes: 5 * GiB, archiveBacklogBytes: 0, replicasOnline: 2, ingestionBytesPerHour: 0 });
  let state = null;
  const step = (freeGiB, now, admin = { blizzard: true, addon: true }) => {
    const result = evaluateStorageController({ metrics: metrics(freeGiB), state, config, admin, now });
    state = result.state;
    return result.gate;
  };
  assert.equal(step(8, 0).state, "normal");
  assert.equal(step(1, 60).state, "paused");
  assert.equal(step(8, 120).state, "paused", "cooldown: no immediate resume");
  assert.notEqual(step(8, 120 + config.cooldownSeconds + 1).state, "paused");
  const gate = step(8, 10 * config.cooldownSeconds, { blizzard: false, addon: true });
  assert.equal(gate.blizzard, false, "an administrator pause is never overridden");
});

test("storage controller prunes only rows every required replica holds at their current revision", CONTROLLER, () => withHttpApp(async () => {
  const [a, b] = await twoReplicas();
  for (let i = 0; i < 10 * 24; i++) snapshot(T + i * 3600, 100 + (i % 7));
  const batches = await sealAndRead();
  const { acknowledgeBatchInDatabase } = await ledger();
  const { pruneProtectedMarketDataInDatabase } = await controller();
  const now = T + 10 * 24 * 3600;
  const before = withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM market_series_hourly").get().n);
  withGuildTransaction((db) => pruneProtectedMarketDataInDatabase(db, { now, batchRows: 500 }));
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM market_series_hourly").get().n), before, "nothing archived: nothing pruned");
  for (const batch of batches) withGuildTransaction((db) => acknowledgeBatchInDatabase(db, { replicaId: a.replicaId, batchId: batch.batchId, sha256: batch.sha256, recordCount: batch.recordCount, now }));
  withGuildTransaction((db) => pruneProtectedMarketDataInDatabase(db, { now, batchRows: 500 }));
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM market_series_hourly").get().n), before, "one replica is not enough");
  for (const batch of batches) withGuildTransaction((db) => acknowledgeBatchInDatabase(db, { replicaId: b.replicaId, batchId: batch.batchId, sha256: batch.sha256, recordCount: batch.recordCount, now }));
  withGuildTransaction((db) => pruneProtectedMarketDataInDatabase(db, { now, batchRows: 500 }));
  assert.ok(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM market_series_hourly").get().n) < before);
  assert.ok(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM market_summaries").get().n) > 0, "current prices are retained");
}));
