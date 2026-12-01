// Archive ledger (feat/archive-ledger): journal triggers, the raw log,
// sealing, receipts, attestation, payload retention and backfill.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { migrateGuildDatabase, withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { recordMarketSnapshotInDatabase } from "../src/Market/marketRepository.js";
import { rollUpSeriesInDatabase } from "../src/Market/marketSeries.js";
import { LIMITS, assertContinuity, canonicalJson, decodeBatch, recordData } from "../src/Archive/protocol.js";
import { RAW_ITEMS_BUDGET_BYTES } from "../src/Archive/ledgerRawLog.js";
import {
  acknowledgeBatchInDatabase,
  activateArchiveLedgerInDatabase,
  archiveBacklogInDatabase,
  archiveLedgerStateInDatabase,
  archiveProtectedSqlInDatabase,
  archiveProtectionInDatabase,
  attestLegacyRecordsInDatabase,
  authorizeReplicaInDatabase,
  dropReplicatedPayloadsInDatabase,
  heldPayloadBytesInDatabase,
  journalSeqInDatabase,
  listBatchHeadersInDatabase,
  listOutstandingBatchesInDatabase,
  listPartiallyReplicatedBatchesInDatabase,
  readSealedBatchInDatabase,
  registerReplicaInDatabase,
  revokeReplicaInDatabase,
  sealArchiveBatchesInDatabase,
  sealArchiveStepInDatabase,
} from "../src/Archive/ledger.js";
import { runArchiveSealerTick } from "../src/Archive/ledgerSealer.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

const T = 1794300000;
const DAY = 86400;
const API = { marketKey: "api:us:house-113", kind: "api_house", region: "us", houseId: 113, faction: "alliance", name: "API" };
const item = (itemId, price, extra = {}) => ({ itemKey: `i:${itemId}`, itemId, minUnitBuyout: price, typicalUnitBuyout: price, maxUnitBuyout: price, quantity: 2, listings: 1, ...extra });
const ingest = (at, items, { sourceId = `api-${at}`, scope = "api:auctions", market = API, coverage = "full" } = {}) => withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, {
  market, sourceType: "official_api", sourceId, coverage, scope, observedAt: at, now: at, items,
}));
const snapshot = (at, price, sourceId) => ingest(at, [item(1, price), item(2, price * 2)], { sourceId });
const seal = (now = T + 10, options = {}) => withGuildTransaction((db) => sealArchiveBatchesInDatabase(db, { now, maxBatches: 200, ...options }));
const decoded = (headers) => headers.map((header) => decodeBatch(withGuildDatabase((db) => readSealedBatchInDatabase(db, header.batchId)).gzip, header));
const rows = (table, where = "1") => withGuildDatabase((db) => db.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY item_key`).all());
const journal = () => withGuildDatabase(journalSeqInDatabase);
const activate = () => withGuildTransaction((db) => activateArchiveLedgerInDatabase(db, { now: T }));

function devices(...ids) {
  withGuildTransaction((db) => {
    for (const id of ids) {
      db.prepare(`INSERT INTO guildweaver_devices (id, member_id, name, token_hash, created_at, last_seen_at) VALUES (?, 'e2e-commander', ?, ?, '2026-11-01', '2026-11-01')`)
        .run(id, id, "hash-" + id);
    }
  });
}
function replicas(...ids) {
  devices(...ids);
  return withGuildTransaction((db) => ids.map((deviceId) => registerReplicaInDatabase(db, { deviceId, label: deviceId, required: true, grantedBy: "e2e-commander", now: T })));
}
const ack = (replica, batch, now = T + 20, extra = {}) => withGuildTransaction((db) => acknowledgeBatchInDatabase(db, {
  replicaId: replica.replicaId, batchId: batch.batchId, sha256: batch.sha256, recordCount: batch.recordCount, now, ...extra }));
function chains(batches) {
  const groups = Map.groupBy(batches, (b) => b.dataset + "/" + b.partition.source + "/" + b.partition.market);
  for (const chain of groups.values()) chain.sort((a, b) => a.sequence - b.sequence).reduce((previous, next) => { assertContinuity(previous, next); return next; }, null);
  return groups;
}

test("triggers journal inserts and real data changes only; ledger writes and prune deletes never bump", () => withHttpApp(async () => {
  snapshot(T - 60, 90, "dormant");
  const dormant = rows("market_series_hourly");
  const quiet = journal();
  assert.ok(dormant.every((row) => row.archive_rev === 1 && row.archive_seq === null && row.archive_mask === 0), "dormant ledger: triggers do nothing, no backlog");
  // A dormant row a replica already vouched for does take a new revision when it changes.
  withGuildDatabase((db) => db.prepare("UPDATE market_series_hourly SET archive_mask = 1 WHERE item_key = 'i:1'").run());
  snapshot(T - 30, 95, "dormant-change");
  const vouched = rows("market_series_hourly");
  assert.deepEqual(vouched.map((row) => [row.item_key, row.archive_rev > 1, row.archive_mask, row.archive_seq]), [["i:1", true, 0, null], ["i:2", false, 0, null]]);
  assert.equal(journal(), quiet + 1);
  assert.equal(withGuildDatabase(archiveLedgerStateInDatabase).active, false);
  activate();
  assert.equal(withGuildDatabase(archiveLedgerStateInDatabase).activeFrom, journal());
  snapshot(T, 100);
  const [first] = rows("market_series_hourly");
  assert.ok(first.archive_rev > 1, "post-ledger rows never have the pre-ledger revision 1");
  assert.equal(first.archive_seq, first.archive_rev);
  assert.equal(first.archive_mask, 0);
  const key = `market_key = '${API.marketKey}' AND item_key = 'i:1'`;
  const before = journal();
  withGuildDatabase((db) => db.prepare(`UPDATE market_series_hourly SET samples = samples, min_close = min_close WHERE ${key}`).run());
  assert.equal(journal(), before, "a no-op update is not a change");
  withGuildDatabase((db) => db.prepare(`UPDATE market_series_hourly SET archive_mask = 5, archive_seq = NULL WHERE ${key}`).run());
  const marked = rows("market_series_hourly", key)[0];
  assert.deepEqual([marked.archive_rev, marked.archive_seq, marked.archive_mask, journal()], [first.archive_rev, null, 5, before], "the trigger cannot fire on its own columns");
  withGuildDatabase((db) => db.prepare(`UPDATE market_series_hourly SET samples = samples + 1 WHERE ${key}`).run());
  const changed = rows("market_series_hourly", key)[0];
  assert.equal(journal(), before + 1);
  assert.deepEqual([changed.archive_rev, changed.archive_seq, changed.archive_mask], [before + 1, before + 1, 0]);
  withGuildDatabase((db) => db.prepare(`DELETE FROM market_series_hourly WHERE ${key}`).run());
  withGuildDatabase((db) => db.prepare(`DELETE FROM market_series_daily WHERE market_key = ?`).run(API.marketKey));
  assert.equal(journal(), before + 1, "pruning deletes are not data changes");
  // Every journaled sequence is distinct.
  const all = withGuildDatabase((db) => db.prepare(`SELECT archive_rev FROM market_series_hourly WHERE archive_rev > 1
    UNION ALL SELECT archive_seq FROM market_raw_observations WHERE archive_seq IS NOT NULL`).all());
  assert.equal(new Set(all.map((row) => row.archive_rev)).size, all.length);
}));

test("roll-ups: identical rewrites keep revision and replicas, real changes journal a new revision", () => withHttpApp(async () => {
  const start = Date.UTC(2026, 10, 2) / 1000; // Monday
  activate();
  for (let day = 0; day < 3; day++) snapshot(start + day * DAY + 3600, 100 + day, `d${day}`);
  const now = start + 3 * DAY;
  withGuildTransaction((db) => rollUpSeriesInDatabase(db, now, { sinceDays: Infinity }));
  const weekly = rows("market_series_weekly");
  const monthly = rows("market_series_monthly");
  assert.ok(weekly.length === 2 && monthly.length === 2);
  assert.ok(weekly.every((row) => row.archive_seq === row.archive_rev && row.archive_rev > 1), "roll-up rows are journaled");
  withGuildDatabase((db) => {
    db.prepare("UPDATE market_series_weekly SET archive_seq = NULL, archive_mask = 3").run();
    db.prepare("UPDATE market_series_monthly SET archive_seq = NULL, archive_mask = 3").run();
  });
  const before = journal();
  withGuildTransaction((db) => rollUpSeriesInDatabase(db, now, { sinceDays: Infinity }));
  assert.equal(journal(), before, "INSERT OR REPLACE of identical data is not a change");
  assert.deepEqual(rows("market_series_weekly").map((row) => [row.archive_rev, row.archive_seq, row.archive_mask]), weekly.map((row) => [row.archive_rev, null, 3]));
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_replace_stash").get().n), 0);
  snapshot(start + 3 * DAY + 3600, 90, "d3");
  withGuildTransaction((db) => rollUpSeriesInDatabase(db, now + DAY, { sinceDays: Infinity }));
  const revised = rows("market_series_weekly");
  assert.ok(revised.every((row, index) => row.archive_rev > weekly[index].archive_rev && row.archive_seq === row.archive_rev && row.archive_mask === 0),
    "a roll-up that changes a week is a new revision; replicas must fetch it again");
}));

test("the raw log keeps every accepted part, late ones included; derived and unchanged parts are not raw evidence", () => withHttpApp(async () => {
  snapshot(T, 100, "a");
  snapshot(T + 600, 110, "b");
  snapshot(T + 300, 90, "late");
  const observations = withGuildDatabase((db) => db.prepare("SELECT observed_at FROM market_observations WHERE market_key = ?").all(API.marketKey));
  assert.ok(observations.every((row) => row.observed_at === T + 600), "the late observation did not replace the latest");
  const raw = withGuildDatabase((db) => db.prepare("SELECT * FROM market_raw_observations ORDER BY raw_id").all());
  assert.deepEqual(raw.map((row) => row.source_id), ["a", "b", "late"]);
  const late = raw[2];
  assert.deepEqual(JSON.parse(gunzipSync(late.items)), [item(1, 90), item(2, 180)]);
  assert.deepEqual([late.observed_at, late.received_at, late.coverage, late.part, late.parts, late.item_count, late.archive_rev], [T + 300, T + 300, "full", 1, 1, 2, 1]);
  // The same contents again later: "unchanged", nothing new to keep.
  ingest(T + 900, [item(1, 110), item(2, 220)], { sourceId: "same" });
  // A full view without item 2: production derives "none listed" for it.
  ingest(T + 1200, [item(1, 120)], { sourceId: "one" });
  const after = withGuildDatabase((db) => db.prepare("SELECT source_id, item_count FROM market_raw_observations ORDER BY raw_id").all());
  assert.deepEqual(after.map((row) => [row.source_id, row.item_count]), [["a", 2], ["b", 2], ["late", 2], ["one", 1]]);
  assert.throws(() => withGuildDatabase((db) => db.prepare("UPDATE market_raw_observations SET item_count = 9 WHERE raw_id = ?").run(late.raw_id)), /append-only/);
  const sealed = decoded(seal(T + 1300)).filter((batch) => batch.dataset === "ah-raw");
  assert.deepEqual(sealed.map((batch) => batch.kind), ["backfill"], "logged while the ledger was dormant: sealed by the activation walk");
  const records = sealed.flatMap((batch) => batch.records);
  assert.equal(records.length, 4);
  ingest(T + 1500, [item(1, 130)], { sourceId: "after" });
  const delta = decoded(seal(T + 1600)).filter((batch) => batch.dataset === "ah-raw");
  assert.deepEqual(delta.map((batch) => [batch.kind, batch.recordCount, batch.records[0].data.sourceId]), [["delta", 1, "after"]]);
  assertContinuity(sealed[0], delta[0]);
  assert.deepEqual(Object.keys(records[2].data).sort(), ["contributorKey", "coverage", "itemCount", "items", "marketKey", "observedAt", "part", "parts",
    "rawId", "receivedAt", "scopeKey", "snapshotId", "sourceId", "sourceType"]);
  assert.ok(records.every((record) => record.revision === 1));
}));

test("a part larger than one raw record is stored as several records under the record limit", () => withHttpApp(async () => {
  const ladder = Array.from({ length: 60 }, (_, level) => [1000 + level * 7, 3 + level, 1]);
  const items = Array.from({ length: 2500 }, (_, index) => item(100000 + index, 1000 + index, { ladder, pricePoints: ladder.slice(0, 10) }));
  ingest(T, items, { sourceId: "big" });
  const raw = withGuildDatabase((db) => db.prepare("SELECT item_count, length(items) AS bytes FROM market_raw_observations").all());
  assert.ok(raw.length > 1, "split");
  assert.equal(raw.reduce((sum, row) => sum + row.item_count, 0), items.length);
  const batches = decoded(seal(T + 10)).filter((batch) => batch.dataset === "ah-raw");
  const records = batches.flatMap((batch) => batch.records);
  assert.equal(records.length, raw.length);
  for (const record of records) assert.ok(Buffer.byteLength(canonicalJson(record)) <= Math.min(LIMITS.maxRecordBytes, RAW_ITEMS_BUDGET_BYTES + 4096));
  assert.deepEqual(records.flatMap((record) => record.data.items), JSON.parse(JSON.stringify(items)));
  chains(batches);
}));

test("concurrent ingestion between a seal's read and its clear stays pending under a newer revision", () => withHttpApp(async () => {
  activate();
  snapshot(T, 100);
  let injected = false;
  const first = withGuildTransaction((db) => sealArchiveStepInDatabase(db, { now: T + 10, maxBatches: 100, perPartition: 1, afterRead: ({ dataset }) => {
    if (dataset !== "ah-hourly" || injected) return;
    injected = true;
    snapshot(T + 60, 120, "during");
  } }));
  assert.ok(injected);
  const hourlyBatch = first.sealed.find((header) => header.dataset === "ah-hourly");
  assert.equal(hourlyBatch.cleared, 0, "both rows changed after the read: neither is marked sealed");
  const pending = rows("market_series_hourly");
  assert.ok(pending.every((row) => row.archive_seq !== null && row.archive_seq > hourlyBatch.seqTo));
  const second = decoded(seal(T + 20));
  const nextHourly = second.find((batch) => batch.dataset === "ah-hourly");
  assert.deepEqual(nextHourly.records.map((record) => record.revision), pending.map((row) => row.archive_rev));
  assert.deepEqual(nextHourly.records.map((record) => record.data), pending.map(recordData));
  chains([...decoded(first.sealed), ...second]);
  assert.deepEqual(seal(T + 30), []);
}));

test("sealing is bounded per call and per batch; partitions chain across calls", () => withHttpApp(async () => {
  const markets = [1, 2, 3].map((n) => ({ ...API, marketKey: `api:us:house-${n}`, houseId: n, name: `API ${n}` }));
  for (const market of markets) for (let hour = 0; hour < 3; hour++) ingest(T + hour * 3600, [item(1, 100 + hour), item(2, 200), item(3, 300)], { market, sourceId: `${market.marketKey}-${hour}` });
  const step = withGuildTransaction((db) => sealArchiveStepInDatabase(db, { now: T + DAY, maxBatches: 2 }));
  assert.equal(step.sealed.length, 2);
  assert.equal(step.more, true);
  const all = [...step.sealed];
  for (let guard = 0; guard < 500; guard++) {
    const next = withGuildTransaction((db) => sealArchiveStepInDatabase(db, { now: T + DAY, maxBatches: 3, maxRecords: 2 }));
    all.push(...next.sealed);
    assert.ok(next.sealed.length <= 3 + 1);
    if (!next.more && !next.sealed.length) break;
  }
  const batches = decoded(all);
  for (const batch of batches.slice(2)) assert.ok(batch.recordCount <= 2 || batch.kind === "snapshot");
  for (const header of all) assert.ok(header.bytes <= LIMITS.maxBatchCompressedBytes && header.uncompressedBytes <= LIMITS.maxBatchUncompressedBytes);
  const groups = chains(batches);
  assert.ok([...groups.keys()].some((key) => key.startsWith("ah-hourly/official_api/api:us:house-3")));
  // Every journaled row was sealed exactly at its current revision.
  const hourly = batches.filter((batch) => batch.dataset === "ah-hourly").flatMap((batch) => batch.records);
  assert.equal(hourly.length, rows("market_series_hourly").length);
  assert.equal(withGuildDatabase((db) => archiveBacklogInDatabase(db).unsealedTotal), 0);
}));

test("receipts credit only the revision each replica holds; lost, duplicate and mismatched acks change nothing extra", () => withHttpApp(async () => {
  const [a, b] = replicas("dev-a", "dev-b");
  ingest(T, [item(1, 100), item(2, 200)], { sourceId: "first" });
  const hourly = decoded(seal()).find((batch) => batch.dataset === "ah-hourly");
  const state = () => withGuildDatabase((db) => ({
    receipts: db.prepare("SELECT COUNT(*) AS n FROM archive_receipts").get().n,
    masks: db.prepare("SELECT item_key, archive_mask FROM market_series_hourly ORDER BY item_key").all(),
    batch: db.prepare("SELECT receipt_mask, replicated_at FROM archive_batches WHERE batch_id = ?").get(hourly.batchId),
  }));
  const empty = state();
  assert.equal(ack(a, hourly, T + 20, { sha256: "0".repeat(64) }).error, "checksum_mismatch");
  assert.equal(ack(a, hourly, T + 20, { recordCount: 1 }).error, "count_mismatch");
  assert.equal(ack(a, { ...hourly, batchId: "b2_" + "0".repeat(40) }).error, "batch_unknown");
  assert.deepEqual(state(), empty, "rejected acks write nothing");
  const first = ack(a, hourly);
  assert.equal(first.status, "recorded");
  const afterFirst = state();
  // The response was lost; the replica acks again later (its lease expired).
  assert.deepEqual(ack(a, hourly, T + 9999), { ...first, status: "duplicate" });
  assert.deepEqual(state(), afterFirst);
  // Only item 1 changes (another API scope, so item 2 is not implied absent).
  ingest(T + 40, [item(1, 80)], { sourceId: "change", scope: "api:commodities" });
  assert.equal(ack(b, hourly).status, "recorded");
  const protection = withGuildDatabase((db) => archiveProtectionInDatabase(db));
  assert.equal(protection.quorumReady, true);
  const held = withGuildDatabase((db) => db.prepare(`SELECT item_key FROM market_series_hourly WHERE (archive_mask & ?) = ?`).all(protection.requiredMask, protection.requiredMask));
  assert.deepEqual(held.map((row) => row.item_key), ["i:2"], "item 1 changed after A's copy and before B's: only item 2 is held by both at its current revision");
  const { sql } = withGuildDatabase((db) => archiveProtectedSqlInDatabase(db, { alias: "h" }));
  assert.equal(withGuildDatabase((db) => db.prepare(`SELECT COUNT(*) AS n FROM market_series_hourly h WHERE ${sql}`).get().n), 1);
  assert.ok(withGuildDatabase((db) => db.prepare("SELECT replicated_at FROM archive_batches WHERE batch_id = ?").get(hourly.batchId).replicated_at));
  // A revoked replica can no longer acknowledge.
  withGuildTransaction((db) => revokeReplicaInDatabase(db, b.replicaId, { now: T + 50 }));
  const raw = decoded(withGuildDatabase((db) => listBatchHeadersInDatabase(db, { dataset: "ah-raw", market: API.marketKey, source: "official_api" }).batches))[0];
  assert.equal(ack(b, raw).error, "replica_revoked");
  assert.equal(withGuildDatabase((db) => archiveProtectionInDatabase(db)).quorumReady, false);
  assert.equal(withGuildDatabase((db) => archiveProtectedSqlInDatabase(db)).sql, "0", "without a quorum nothing counts as protected");
}));

test("attestation: exact current matches only, idempotent, raw never attested, invalid input refused", () => withHttpApp(async () => {
  const [a] = replicas("dev-a");
  snapshot(T, 100);
  const [one, two] = rows("market_series_daily");
  const { dataSha256 } = await import("../src/Archive/protocol.js");
  const partition = { market: API.marketKey, source: "official_api" };
  const records = [{ key: `agg:${one.item_key}|${one.day}`, dataSha256: dataSha256(recordData(one)) }, { key: `agg:${two.item_key}|${two.day}`, dataSha256: dataSha256(recordData(two)) }];
  const attest = (extra = {}) => withGuildTransaction((db) => attestLegacyRecordsInDatabase(db, { replicaId: a.replicaId, legacyDataset: "market-daily", partition, records, now: T, ...extra }));
  const result = attest();
  assert.deepEqual([result.matched, result.mismatched, result.unknown], [2, 0, 0]);
  assert.ok(rows("market_series_daily").every((row) => row.archive_mask === 1 << a.slot));
  assert.equal(attest().receiptId, result.receiptId);
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_attestations").get().n), 1);
  snapshot(T + 60, 50, "changed");
  const stale = attest();
  assert.deepEqual([stale.matched, stale.mismatched], [0, 2], "changed since the legacy export: not credited");
  assert.notEqual(stale.receiptId, result.receiptId);
  assert.ok(rows("market_series_daily").every((row) => row.archive_mask === 0));
  assert.equal(attest({ legacyDataset: "market-current" }).error, "invalid_request");
  assert.equal(attest({ legacyDataset: "ah-raw" }).error, "invalid_request");
  assert.equal(attest({ records: [{ key: "agg:x|1", dataSha256: "nothex" }] }).error, "invalid_request");
  assert.equal(attest({ partition: { market: API.marketKey, source: "auction_house" } }).error, "invalid_request");
  assert.equal(attest({ records: Array.from({ length: LIMITS.maxAttestationRecords + 1 }, () => records[0]) }).error, "invalid_request");
}));

test("payloads are dropped only after every required replica holds the batch and the grace period passed; headers stay", () => withHttpApp(async () => {
  const [a, b] = replicas("dev-a", "dev-b");
  snapshot(T, 100);
  const sealed = seal();
  const hourly = sealed.find((header) => header.dataset === "ah-hourly");
  const drop = (now) => withGuildTransaction((db) => dropReplicatedPayloadsInDatabase(db, { now, graceSeconds: 3600 }));
  ack(a, hourly, T + 20);
  assert.equal(drop(T + 10 * DAY).dropped, 0, "one replica is not enough");
  assert.equal(withGuildDatabase((db) => listPartiallyReplicatedBatchesInDatabase(db)).batches[0].batchId, hourly.batchId);
  ack(b, hourly, T + 30);
  assert.equal(drop(T + 30 + 3599).dropped, 0, "inside the grace period");
  // A third required replica joins before the grace passes: it lacks the batch.
  const [c] = replicas("dev-c");
  assert.equal(drop(T + 10 * DAY).dropped, 0);
  ack(c, hourly, T + 40);
  assert.equal(drop(T + 40 + 3600).dropped, 1);
  assert.equal(withGuildDatabase((db) => readSealedBatchInDatabase(db, hourly.batchId)), null);
  const manifest = withGuildDatabase((db) => listBatchHeadersInDatabase(db, { dataset: "ah-hourly", market: API.marketKey, source: "official_api" }));
  assert.deepEqual(manifest.batches.map((header) => [header.batchId, header.payloadAvailable]), [[hourly.batchId, false]]);
  assert.equal(ack(a, hourly).status, "duplicate", "receipts survive the payload");
  const outstanding = withGuildDatabase((db) => listOutstandingBatchesInDatabase(db, { replicaId: a.replicaId }));
  assert.ok(outstanding.batches.length > 0 && outstanding.batches.every((header) => header.batchId !== hourly.batchId));
  // A quorum that is not ready never drops anything.
  withGuildTransaction((db) => { revokeReplicaInDatabase(db, b.replicaId, { now: T }); revokeReplicaInDatabase(db, c.replicaId, { now: T }); });
  const daily = sealed.find((header) => header.dataset === "ah-daily");
  ack(a, daily);
  assert.equal(drop(T + 100 * DAY).dropped, 0);
}));

test("replicas: slots are never reused, site.admin confers nothing, revoked devices lose the role", () => withHttpApp(async () => {
  const [a, b] = replicas("dev-a", "dev-b");
  assert.deepEqual([a.slot, b.slot], [0, 1]);
  assert.deepEqual(withGuildTransaction((db) => registerReplicaInDatabase(db, { deviceId: "dev-a", grantedBy: "x", now: T })).replicaId, a.replicaId, "idempotent");
  withGuildTransaction((db) => revokeReplicaInDatabase(db, a.replicaId, { now: T }));
  const again = withGuildTransaction((db) => registerReplicaInDatabase(db, { deviceId: "dev-a", grantedBy: "x", now: T }));
  assert.notEqual(again.replicaId, a.replicaId);
  assert.equal(again.slot, 2, "a slot is never reused");
  assert.equal(withGuildTransaction((db) => registerReplicaInDatabase(db, { deviceId: "nope", grantedBy: "x", now: T })).error, "device_unknown");
  withGuildDatabase((db) => db.prepare("UPDATE guildweaver_devices SET revoked_at = '2026-11-02' WHERE id = 'dev-b'").run());
  assert.equal(withGuildDatabase((db) => authorizeReplicaInDatabase(db, "dev-b")), null, "a revoked device is no replica");
  assert.equal(withGuildDatabase((db) => authorizeReplicaInDatabase(db, "dev-a")).replicaId, again.replicaId);
}));

test("the sealing loop seals in short steps only once a replica exists", () => withHttpApp(async () => {
  snapshot(T, 100);
  assert.equal((await runArchiveSealerTick({ now: () => T + 10 })).skipped, "no_replicas");
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_batches").get().n), 0);
  replicas("dev-a");
  const tick = await runArchiveSealerTick({ now: () => T + 10, batchesPerTick: 2 });
  assert.equal(tick.sealed, 2);
  assert.equal(tick.more, true);
  let rest;
  do rest = await runArchiveSealerTick({ now: () => T + 10, batchesPerTick: 2 }); while (rest.more);
  assert.equal(withGuildDatabase((db) => archiveBacklogInDatabase(db)).unsealedTotal, 0);
}));

async function withRawDatabase(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "holdfast-ledger-"));
  const db = new DatabaseSync(path.join(directory, "guild.sqlite"));
  try {
    await run(db);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("backfill seals rows from before activation once at their revision; rows changed during the walk go to the delta path", () => withRawDatabase(async (db) => {
  migrateGuildDatabase(db, { throughVersion: 26 });
  const market = "api:us:house-1";
  const hourly = db.prepare(`INSERT INTO market_series_hourly (market_key, item_key, source_type, hour, first_at, last_at, samples, min_low, min_close,
    typical_close, quantity_low, quantity_high, quantity_close, listings_close) VALUES (?, ?, ?, ?, 1, 1, 1, 5, 5, 5, 1, 1, 1, 1)`);
  for (let index = 0; index < 7; index++) hourly.run(market, `i:${index}`, "official_api", 498000 + index);
  hourly.run(market, "i:0", "addon_scan", 498000);
  const daily = db.prepare(`INSERT INTO market_series_daily (market_key, item_key, source_type, day, samples, quantity_low, quantity_high, quantity_close)
    VALUES (?, ?, 'official_api', ?, 1, 1, 1, 1)`);
  for (let index = 0; index < 3; index++) daily.run(market, `i:${index}`, "2026-11-0" + (index + 1));
  migrateGuildDatabase(db);
  assert.ok(db.prepare("SELECT * FROM market_series_hourly").all().every((row) => row.archive_rev === 1 && row.archive_seq === null && row.archive_mask === 0));
  // A pre-ledger daily row changes while the ledger is dormant: a new
  // revision, no backlog entry.
  db.prepare("UPDATE market_series_daily SET samples = 2 WHERE item_key = 'i:1'").run();
  assert.equal(db.prepare("SELECT archive_seq FROM market_series_daily WHERE item_key = 'i:1'").get().archive_seq, null);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM archive_backfill").get().n, 0);
  activateArchiveLedgerInDatabase(db, { now: T });
  assert.deepEqual(db.prepare("SELECT dataset FROM archive_backfill WHERE done_at IS NULL ORDER BY dataset").all().map((row) => row.dataset), ["ah-daily", "ah-hourly"]);
  // A change after activation is a pending delta.
  db.prepare("UPDATE market_series_daily SET samples = 3 WHERE item_key = 'i:2'").run();
  const read = (header) => decodeBatch(readSealedBatchInDatabase(db, header.batchId).gzip, header);
  const first = sealArchiveStepInDatabase(db, { now: T, maxBatches: 3, maxRecords: 3, snapshots: false }).sealed.map(read);
  // Before the walk reaches i:5, it changes as well.
  db.prepare("UPDATE market_series_hourly SET samples = 9 WHERE item_key = 'i:5' AND source_type = 'official_api'").run();
  const rest = [];
  for (let guard = 0; guard < 20; guard++) {
    const step = sealArchiveStepInDatabase(db, { now: T, maxBatches: 3, maxRecords: 3, snapshots: false });
    rest.push(...step.sealed.map(read));
    if (!step.more && !step.sealed.length) break;
  }
  const batches = [...first, ...rest];
  chains(batches);
  const latest = (dataset) => {
    const seen = new Map();
    for (const batch of batches.filter((b) => b.dataset === dataset)) for (const record of batch.records) seen.set(batch.partition.source + record.key, record);
    return seen;
  };
  const hourlyRecords = latest("ah-hourly");
  assert.equal(hourlyRecords.size, 8, "every hourly row, both sources");
  for (const row of db.prepare("SELECT * FROM market_series_hourly").all()) {
    const record = hourlyRecords.get(row.source_type + `agg:${row.item_key}|${row.hour}`);
    assert.equal(record.revision, row.archive_rev, "the latest batch holds the current revision");
    assert.deepEqual(record.data, recordData(row));
  }
  assert.equal(hourlyRecords.get("official_apiagg:i:5|498005").revision > 1, true);
  assert.equal(hourlyRecords.get("official_apiagg:i:0|498000").revision, 1);
  const kinds = new Set(batches.map((batch) => batch.kind));
  assert.ok(kinds.has("backfill") && kinds.has("delta"));
  const dailyRecords = latest("ah-daily");
  assert.equal(dailyRecords.size, 3);
  assert.equal(dailyRecords.get("official_apiagg:i:1|2026-11-02").revision, 1, "changed while dormant with no replica bit: backfilled at revision 1");
  assert.equal(dailyRecords.get("official_apiagg:i:1|2026-11-02").data.samples, 2, "with its current data");
  assert.ok(dailyRecords.get("official_apiagg:i:2|2026-11-03").revision > db.prepare("SELECT active_from FROM archive_journal").get().active_from);
  for (const row of db.prepare("SELECT * FROM market_series_daily").all()) {
    assert.equal(dailyRecords.get(row.source_type + `agg:${row.item_key}|${row.day}`).revision, row.archive_rev);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM archive_backfill WHERE done_at IS NULL").get().n, 0);
  assert.equal(sealArchiveStepInDatabase(db, { now: T + 1, maxBatches: 10, snapshots: false }).sealed.length, 0, "the walk runs once");
}));

test("ah-current is sealed as at most daily snapshot batches", () => withHttpApp(async () => {
  snapshot(T, 100);
  const first = decoded(seal(T + 10)).filter((batch) => batch.dataset === "ah-current");
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, "snapshot");
  assert.deepEqual(first[0].records.map((record) => record.key), ["cur:i:1", "cur:i:2"]);
  snapshot(T + 60, 120, "next");
  assert.equal(seal(T + 3600).filter((header) => header.dataset === "ah-current").length, 0, "not again the same day");
  const next = decoded(seal(T + DAY + 20)).filter((batch) => batch.dataset === "ah-current");
  assert.equal(next.length, 1);
  assertContinuity(first[0], next[0]);
}));

// Attested coverage: a legacy import is never downloaded again.
async function attestDaily(replica, { only = null, now = T + 5 } = {}) {
  const { dataSha256 } = await import("../src/Archive/protocol.js");
  const current = rows("market_series_daily").filter((row) => !only || only.includes(row.item_key));
  const records = current.map((row) => ({ key: `agg:${row.item_key}|${row.day}`, dataSha256: dataSha256(recordData(row)) }));
  return withGuildTransaction((db) => attestLegacyRecordsInDatabase(db, { replicaId: replica.replicaId, legacyDataset: "market-daily",
    partition: { market: API.marketKey, source: "official_api" }, records, now }));
}
const outstandingIds = (replica) => withGuildDatabase((db) => listOutstandingBatchesInDatabase(db, { replicaId: replica.replicaId })).batches.map((header) => header.batchId);
const dailyHeader = (sealed) => sealed.find((header) => header.dataset === "ah-daily");
const receiptOf = (replica, header) => withGuildDatabase((db) => db.prepare("SELECT kind, receipt_id FROM archive_receipts WHERE replica_id = ? AND batch_id = ?").get(replica.replicaId, header.batchId));

test("attested coverage: imported before sealing, the batch is no obligation (backfill and delta)", () => withHttpApp(async () => {
  const [a, b] = replicas("dev-a", "dev-b");
  snapshot(T, 100);
  const imported = await attestDaily(a);
  assert.equal(imported.matched, 2);
  const sealed = seal();
  const daily = dailyHeader(sealed);
  assert.equal(daily.kind, "backfill");
  assert.equal(receiptOf(a, daily).kind, "attested");
  assert.ok(receiptOf(a, daily).receipt_id.startsWith("at_"));
  assert.ok(!outstandingIds(a).includes(daily.batchId), "imported records are not downloaded again");
  assert.ok(outstandingIds(a).includes(sealed.find((header) => header.dataset === "ah-hourly").batchId), "what was not imported still is");
  assert.ok(outstandingIds(b).includes(daily.batchId), "another replica still owes it");
  // The manifest tells each replica what it already holds, so gap repair
  // skips the download.
  const manifest = (replica) => withGuildDatabase((db) => listBatchHeadersInDatabase(db, { dataset: "ah-daily", market: daily.partition.market,
    source: daily.partition.source, replicaId: replica.replicaId })).batches.find((header) => header.batchId === daily.batchId);
  assert.deepEqual(manifest(a).receipt, { kind: "attested", receiptId: receiptOf(a, daily).receipt_id });
  assert.equal(manifest(b).receipt, null);
  assert.equal(ack(a, daily).status, "duplicate");
  // After activation: a delta whose rows were attested before it was sealed.
  snapshot(T + 60, 120, "next");
  await attestDaily(a, { now: T + 70 });
  const delta = dailyHeader(seal(T + 80));
  assert.equal(delta.kind, "delta");
  assert.equal(receiptOf(a, delta).kind, "attested");
  assert.ok(!outstandingIds(a).includes(delta.batchId));
}));

test("attested coverage: imported after sealing, the obligation disappears and counts for payload retention", () => withHttpApp(async () => {
  const [a, b] = replicas("dev-a", "dev-b");
  snapshot(T, 100);
  const daily = dailyHeader(seal());
  assert.ok(outstandingIds(a).includes(daily.batchId));
  assert.equal((await attestDaily(a)).coveredBatches, 1);
  assert.ok(!outstandingIds(a).includes(daily.batchId));
  assert.equal(withGuildDatabase((db) => listPartiallyReplicatedBatchesInDatabase(db)).batches.map((header) => header.batchId).includes(daily.batchId), true);
  const again = await attestDaily(a, { now: T + 6 });
  assert.equal(again.coveredBatches, 0, "idempotent");
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_receipts WHERE batch_id = ?").get(daily.batchId).n), 1);
  ack(b, daily);
  assert.equal(withGuildTransaction((db) => dropReplicatedPayloadsInDatabase(db, { now: T + 10 * DAY, graceSeconds: 0 })).dropped, 1, "an attested receipt counts toward full replication");
}));

test("attested coverage: a partial match stays an obligation", () => withHttpApp(async () => {
  const [a] = replicas("dev-a");
  snapshot(T, 100);
  await attestDaily(a, { only: ["i:1"] });
  const daily = dailyHeader(seal());
  assert.equal(receiptOf(a, daily), undefined);
  assert.ok(outstandingIds(a).includes(daily.batchId));
  const [b] = replicas("dev-b");
  assert.equal((await attestDaily(b, { only: ["i:2"] })).coveredBatches, 0);
  assert.ok(outstandingIds(b).includes(daily.batchId));
}));

test("attested coverage: a record changed after the attestation stays an obligation", () => withHttpApp(async () => {
  const [a] = replicas("dev-a");
  snapshot(T, 100);
  await attestDaily(a);
  snapshot(T + 60, 50, "changed");
  const daily = dailyHeader(seal(T + 70));
  assert.equal(receiptOf(a, daily), undefined, "the batch holds revisions the replica never verified");
  assert.ok(outstandingIds(a).includes(daily.batchId));
  // Sealed first, then changed, then a stale import: nothing is covered.
  const [b] = replicas("dev-b");
  const { dataSha256 } = await import("../src/Archive/protocol.js");
  const stale = rows("market_series_daily").map((row) => ({ key: `agg:${row.item_key}|${row.day}`, dataSha256: dataSha256(recordData(row)) }));
  snapshot(T + 120, 40, "again");
  const result = withGuildTransaction((db) => attestLegacyRecordsInDatabase(db, { replicaId: b.replicaId, legacyDataset: "market-daily",
    partition: { market: API.marketKey, source: "official_api" }, records: stale, now: T + 130 }));
  assert.deepEqual([result.matched, result.mismatched, result.coveredBatches], [0, 2, 0]);
  assert.ok(outstandingIds(b).includes(daily.batchId));
}));

test("sealing waits while too many payloads are stored; the rows stay pending and are sealed once there is room", () => withHttpApp(async () => {
  replicas("only-pc");
  for (let hour = 0; hour < 4; hour += 1) snapshot(T + hour * 3600, 100 + hour);
  const now = () => T + DAY;
  const first = await runArchiveSealerTick({ now, batchesPerTick: 50, maxHeldBytes: 1 });
  assert.deepEqual([first.sealed, first.skipped, first.more], [1, "held_payloads", false], "stops after the batch that reaches the limit");
  assert.ok(withGuildDatabase(heldPayloadBytesInDatabase) > 0);
  const waiting = await runArchiveSealerTick({ now, batchesPerTick: 50, maxHeldBytes: 1 });
  assert.deepEqual([waiting.sealed, waiting.skipped], [0, "held_payloads"]);
  const room = await runArchiveSealerTick({ now, batchesPerTick: 200 });
  assert.ok(room.sealed > 0);
  assert.equal(room.skipped, null);
  assert.equal(withGuildDatabase((db) => archiveBacklogInDatabase(db)).unsealedTotal, 0, "nothing was lost");
}));
