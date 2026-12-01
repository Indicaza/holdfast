// The storage controller's runner and its wiring: persistence across a
// restart, replicas away, WAL checkpoints, the gate in API polling and addon
// uploads, metrics sampling (in-process and in the real worker), and the
// administrator status routes.
import assert from "node:assert/strict";
import test from "node:test";

import { closeGuildDatabase, guildDatabaseFile, withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { createMarketRefresher } from "../src/Market/marketRefresh.js";
import { recordMarketSnapshotInDatabase, writeMarketIngestionControls } from "../src/Market/marketRepository.js";
import {
  admissionBucket,
  archiveGateAdmits,
  archiveGateAllows,
  archivePollingStretch,
  MAX_POLL_STRETCH,
  readArchiveIngestionGate,
  readArchiveIngestionGateInDatabase,
  storageControllerEnabled,
} from "../src/Archive/ingestionGate.js";
import {
  DEFAULT_CONTROLLER_CONFIG,
  evaluateStorageController,
  readAdminIngestionInDatabase,
  readStorageControllerStateInDatabase,
  writeStorageControllerStateInDatabase,
} from "../src/Archive/storageController.js";
import { createRunnerMemory, runStorageControllerTick, startStorageController } from "../src/Archive/storageControllerRunner.js";
import { createStorageMetricsSampler, deriveStorageMetrics, runStorageControllerWorker } from "../src/Archive/storageControllerMetrics.js";
import { collectStorageControllerFigures, passiveCheckpoint, replicaAvailabilityInDatabase } from "../src/Archive/storageControllerFigures.js";
import { readStorageControllerStatus } from "../src/Archive/storageControllerStatus.js";
import { ensureTestReplicasInDatabase, replicateEverythingInDatabase } from "../testSupport/storageProtection.js";
import { memberIds, withHttpApp } from "../testSupport/httpHarness.js";

const GiB = 1024 ** 3;
const HOUR = 3600;
const DAY = 86400;
const T0 = Date.UTC(2026, 10, 2) / 1000;
const API = { marketKey: "api:us:house-121", kind: "api_house", region: "us", houseId: 121, faction: "alliance", name: "API" };
const quiet = { info() {}, warn() {}, error() {} };
const item = (itemId, price) => ({ itemKey: `i:${itemId}`, itemId, minUnitBuyout: price, typicalUnitBuyout: price, maxUnitBuyout: price, quantity: 3, listings: 1 });
let sequence = 0;
const snapshot = (at, price) => withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, {
  market: API, sourceType: "official_api", sourceId: `r-${(sequence += 1)}`, coverage: "full", scope: "api:auctions", observedAt: at, now: at, items: [item(1, price), item(2, price + 1)],
}));
const metrics = (fields = {}) => async () => ({ filesystemFreeBytes: 8 * GiB, filesystemCapacityBytes: 15 * GiB, reusableBytes: 0, walBytes: 0,
  archiveBacklogBytes: 0, replicasOnline: 2, replicasRequired: 2, ingestionBytesPerHour: 0, ...fields });
const count = (table) => withGuildDatabase((db) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n));

// The gate judges a decision's age by the clock: these tests decide at T0.
const atT0 = (t) => t.mock.timers.enable({ apis: ["Date"], now: T0 * 1000 });

function setGate(stateName, now = T0) {
  withGuildTransaction((db) => {
    const free = { normal: 8, throttled: 4.5, paused: 2.5 }[stateName] * GiB;
    const { state, gate } = evaluateStorageController({ metrics: { filesystemFreeBytes: free, replicasOnline: 2 }, state: null, now });
    writeStorageControllerStateInDatabase(db, { state, gate });
  });
}

test("the decision persists across a restart: a paused website comes back paused", (t) => withHttpApp(async () => {
  atT0(t);
  assert.equal(readArchiveIngestionGate().reason, "controller_not_started", "migration 29's initial row: open");
  const memory = createRunnerMemory();
  const paused = await runStorageControllerTick({ now: () => T0, sample: metrics({ filesystemFreeBytes: 2.5 * GiB }), memory, retention: false, log: quiet });
  assert.equal(paused.state.state, "paused");
  assert.equal(paused.changed, true);
  closeGuildDatabase();
  assert.deepEqual(readArchiveIngestionGate(), { blizzard: false, addon: false, throttle: 0, state: "paused", reason: "disk_low" });
  const restored = withGuildDatabase(readStorageControllerStateInDatabase);
  assert.equal(restored.since, T0);
  // After the restart, space is back but the calm period has only begun.
  const early = await runStorageControllerTick({ now: () => T0 + 60, sample: metrics(), memory: createRunnerMemory(), retention: false, log: quiet });
  assert.equal(early.state.state, "paused", "a restart is not a way around the cooldown");
  closeGuildDatabase();
  const later = await runStorageControllerTick({ now: () => T0 + 60 + DEFAULT_CONTROLLER_CONFIG.cooldownSeconds, sample: metrics(), retention: false, log: quiet });
  assert.equal(later.state.state, "throttled", "the calm period survived the restart");
  t.mock.timers.setTime((T0 + 60 + DEFAULT_CONTROLLER_CONFIG.cooldownSeconds) * 1000);
  assert.equal(readArchiveIngestionGate().throttle, DEFAULT_CONTROLLER_CONFIG.throttle);
}));

test("both replicas offline indefinitely: ingestion is paused and nothing unprotected is pruned", () => withHttpApp(async () => {
  for (let at = T0; at < T0 + 4 * DAY; at += HOUR) snapshot(at, 100 + (at / HOUR) % 3);
  withGuildTransaction((db) => ensureTestReplicasInDatabase(db));
  const before = { hourly: count("market_series_hourly"), raw: count("market_raw_observations") };
  const sample = metrics({ archiveBacklogBytes: 3 * GiB, replicasOnline: 0 });
  let now = T0 + 4 * DAY;
  let result;
  for (let tick = 0; tick < 48; tick += 1, now += HOUR) result = await runStorageControllerTick({ now: () => now, sample, retention: true, log: quiet, maxPruneBatches: 10_000 });
  assert.equal(result.state.state, "paused");
  assert.equal(result.state.reason, "archive_backlog_replicas_away");
  assert.equal(readArchiveIngestionGate().addon, false);
  assert.deepEqual({ hourly: count("market_series_hourly"), raw: count("market_raw_observations") }, before, "history is kept, not deleted");
  // They come back and every revision is verified: ingestion resumes and protected rows go.
  withGuildTransaction(replicateEverythingInDatabase);
  const back = metrics({ archiveBacklogBytes: 0, replicasOnline: 2 });
  for (let tick = 0; tick < 6; tick += 1, now += DEFAULT_CONTROLLER_CONFIG.cooldownSeconds) result = await runStorageControllerTick({ now: () => now, sample: back, retention: true, log: quiet, maxPruneBatches: 10_000 });
  assert.equal(result.state.state, "normal");
  assert.ok(count("market_series_hourly") < before.hourly);
}));

test("a large WAL requests a passive checkpoint and counts as pressure", () => withHttpApp(async () => {
  const calls = [];
  const sample = async (options) => {
    calls.push(options);
    return options.checkpoint
      ? { filesystemFreeBytes: 8 * GiB, walBytes: 10, checkpoint: { mode: "passive", busy: 0, logPages: 3, checkpointedPages: 3 } }
      : { filesystemFreeBytes: 8 * GiB, walBytes: 1.5 * GiB, replicasOnline: 2 };
  };
  const memory = createRunnerMemory();
  const result = await runStorageControllerTick({ now: () => T0, sample, memory, retention: false, log: quiet });
  assert.deepEqual(calls.map((call) => call.checkpoint), [false, true]);
  assert.equal(result.checkpoint.mode, "passive");
  assert.equal(result.state.state, "normal", "the checkpoint shrank what the decision sees");
  // Rate-limited: the next tick within five minutes does not checkpoint again.
  await runStorageControllerTick({ now: () => T0 + 60, sample, memory, retention: false, log: quiet });
  assert.equal(calls.filter((call) => call.checkpoint).length, 1);
  const stuck = await runStorageControllerTick({ now: () => T0 + 120, sample: metrics({ walBytes: 1.5 * GiB }), memory, retention: false, log: quiet });
  assert.equal(stuck.state.state, "throttled");
  assert.equal(stuck.state.reason, "wal_large");
  const status = readStorageControllerStatus();
  assert.equal(status.lastCheckpoint.mode, "passive");
  // A real PASSIVE checkpoint on the test database.
  const real = withGuildDatabase(passiveCheckpoint);
  assert.equal(real.mode, "passive");
  assert.ok(Number.isFinite(real.logPages));
  // A sampler failure is reported, never thrown, and never relaxes.
  const failed = await runStorageControllerTick({ now: () => T0 + 180, sample: async () => { throw new Error("statfs gone"); }, memory, retention: false, log: quiet });
  assert.match(failed.error, /statfs gone/);
  assert.equal(failed.state.state, "throttled");
}));

test("an administrator pause or kill switch is composed, never overridden, and never persisted into the gate", (t) => withHttpApp(async () => {
  atT0(t);
  writeMarketIngestionControls({ blizzard: false, addon: true }, memberIds.owner);
  const result = await runStorageControllerTick({ now: () => T0, sample: metrics(), retention: false, log: quiet });
  assert.equal(result.gate.blizzard, false);
  assert.equal(result.gate.addon, true);
  assert.equal(readArchiveIngestionGate().blizzard, true, "the persisted storage gate is the storage decision alone");
  withGuildTransaction((db) => db.prepare("UPDATE app_meta SET value = ? WHERE key = 'market_ingestion_controls'")
    .run(JSON.stringify({ blizzard: true, addon: true, killSwitch: true })));
  assert.deepEqual(withGuildDatabase((db) => readAdminIngestionInDatabase(db)), { blizzard: false, addon: false, killSwitch: true });
  const killed = await runStorageControllerTick({ now: () => T0 + 60, sample: metrics(), retention: false, log: quiet });
  assert.deepEqual([killed.gate.blizzard, killed.gate.addon], [false, false]);
  assert.deepEqual(withGuildDatabase((db) => readAdminIngestionInDatabase(db, { env: { NODE_ENV: "production" } })).killSwitch, true);
}));

test("API polling stops while paused and is stretched by 1/throttle while throttled", (t) => withHttpApp(async () => {
  atT0(t);
  let fetches = 0;
  const provider = {
    name: "fake", sourceType: "official_api", config: { regions: ["us"], refreshSeconds: 3600 }, configured: () => true,
    discoverMarkets: async () => [{ ...API }],
    fetchMarket: async () => {
      fetches += 1;
      return { endpoints: { auctions: { endpoint: "auctions", status: "ok", observedAt: T0, lastModified: `m-${fetches}`, auctions: 2, items: [item(1, 100 + fetches), item(2, 200)] } } };
    },
  };
  const at = (seconds) => () => seconds * 1000;
  setGate("paused");
  const refresher = createMarketRefresher({ provider, now: at(T0), log: quiet });
  assert.equal((await refresher.tick()).status, "paused");
  assert.deepEqual(await refresher.discover(), []);
  assert.equal((await refresher.refreshOne()).status, "paused");
  assert.equal(fetches, 0);
  setGate("normal");
  await refresher.discover();
  assert.equal((await refresher.refreshOne()).status, "recorded");
  const due = () => withGuildDatabase((db) => db.prepare("SELECT next_due_at FROM market_provider_state WHERE market_key = ?").get(API.marketKey).next_due_at);
  const normalInterval = due() - T0;
  setGate("throttled");
  const later = createMarketRefresher({ provider, now: at(T0 + normalInterval), log: quiet });
  assert.notEqual((await later.refreshOne()).status, "paused");
  assert.equal(due() - (T0 + normalInterval), normalInterval * 2, "throttle 0.5: polled half as often");
  assert.equal(archivePollingStretch(), 2);
  withGuildTransaction((db) => db.prepare("UPDATE archive_storage_controller SET throttle = 0.01").run());
  assert.equal(archivePollingStretch(), MAX_POLL_STRETCH);
}));

test("addon scans: paused gate refuses before anything is stored; throttled admits a stable share", (t) => withHttpApp(async ({ request, cookie }) => {
  atT0(t);
  const owner = cookie("owner");
  await request("/api/me", { rawCookie: owner });
  const started = await request("/api/bridge/pairing/start", { method: "POST", body: { deviceName: "Gate PC" } });
  await request("/api/bridge/pairing/approve", { method: "POST", rawCookie: owner, body: { userCode: started.json.userCode } });
  const token = (await request("/api/bridge/pairing/token", { method: "POST", body: { deviceCode: started.json.deviceCode } })).json.deviceToken;
  assert.ok(token);
  const scan = (key) => request("/api/bridge/telemetry", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": key }, body: {
    streamKey: `auction_scan:${key}`, kind: "event", revision: 1,
    envelope: { schemaVersion: 1, eventType: "auction_scan", capturedAt: 1793340000, realm: "Forever PvP", region: "US", installationId: "install-gate", characterId: "character-gate", payloadSchemaVersion: 1,
      payload: { schemaVersion: 1, scanId: key, observedAt: 1793340000, market: { faction: "alliance" }, query: { kind: "commodity" }, coverage: "items",
        items: [{ itemId: 2589, quantity: 20, listings: 2, complete: true, prices: [[30, 20, 2]] }] } } } });
  const stored = () => withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM guildweaver_telemetry_records WHERE event_type = 'auction_scan'").get().n);
  // The administrator's controls allow every market, so only the storage
  // gate decides (production starts with both off and no rollout).
  const opened = await request("/api/admin/guildweaver/ingestion", { method: "PUT", rawCookie: owner,
    body: { blizzard: true, addon: true, rollout: { blizzard: { percent: 100 }, addon: { percent: 100 } } } });
  assert.equal(opened.status, 200, opened.text);
  setGate("paused");
  const before = stored();
  const refused = await scan("gate-1");
  // One admission path for addon scans (auctionScanAdmission): the storage
  // gate answers like every other pause, 423, which the bridge holds.
  assert.equal(refused.status, 423, refused.text);
  assert.equal(refused.json.error, "auction_ingestion_paused");
  assert.equal(refused.json.state, "paused_by_storage");
  assert.equal(refused.headers.get("retry-after"), "900");
  assert.equal(stored(), before, "nothing persisted or acknowledged");
  // Non-auction telemetry is never gated.
  assert.notEqual((await request("/api/bridge/telemetry", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: { kind: "state" } })).json?.state, "paused_by_storage");
  setGate("throttled");
  const keys = Array.from({ length: 400 }, (_, index) => `upload-${index}`);
  const admitted = keys.filter((key) => archiveGateAdmits("addon", key));
  assert.ok(admitted.length > 150 && admitted.length < 250, `about half admitted (${admitted.length})`);
  assert.ok(keys.every((key) => archiveGateAdmits("addon", key) === admitted.includes(key)), "the same upload always gets the same answer");
  assert.equal(admitted.every((key) => admissionBucket(key) < 50), true);
  const share = Array.from({ length: 400 }, () => archiveGateAdmits("addon")).filter(Boolean).length;
  assert.ok(share > 120 && share < 280, "without a key: a random share");
  const admittedKey = admitted[0];
  const accepted = await scan(admittedKey);
  assert.ok([200, 201].includes(accepted.status), accepted.text);
  const refusedKey = keys.find((key) => !admitted.includes(key));
  const held = await scan(refusedKey);
  assert.deepEqual([held.status, held.json.reason], [423, "storage_throttled"], "the route answers as the gate does");
  setGate("normal");
  assert.equal(archiveGateAdmits("addon", "anything"), true);
  assert.equal(archiveGateAllows("blizzard"), true);
}));

test("the gate: disabled controller is open, a missing table is open, an unreadable one is closed", () => withHttpApp(async () => {
  assert.equal(storageControllerEnabled({ ARCHIVE_STORAGE_CONTROLLER: "off" }), false);
  assert.equal(storageControllerEnabled({}), true);
  setGate("paused");
  assert.equal(readArchiveIngestionGate({ env: { ARCHIVE_STORAGE_CONTROLLER: "off" } }).reason, "controller_disabled");
  const fake = (rows) => ({ prepare: (sql) => ({ get: () => (sql.includes("sqlite_master") ? rows.table : rows.row) }) });
  assert.equal(readArchiveIngestionGateInDatabase(fake({ table: null }), { env: {} }).reason, "controller_not_installed");
  assert.equal(readArchiveIngestionGateInDatabase(fake({ table: { 1: 1 }, row: null }), { env: {} }).reason, "controller_not_started");
  withGuildTransaction((db) => db.exec("ALTER TABLE archive_storage_controller RENAME TO archive_storage_controller_gone"));
  try {
    assert.equal(readArchiveIngestionGate().reason, "controller_not_installed");
    withGuildTransaction((db) => db.exec("CREATE TABLE archive_storage_controller (id INTEGER PRIMARY KEY)"));
    assert.equal(archiveGateAllows("addon"), false, "unreadable: closed");
    assert.equal(archiveGateAdmits("addon", "k"), false);
    assert.equal(archivePollingStretch(), MAX_POLL_STRETCH);
  } finally {
    withGuildTransaction((db) => db.exec("DROP TABLE archive_storage_controller; ALTER TABLE archive_storage_controller_gone RENAME TO archive_storage_controller"));
  }
}));

test("metrics: database figures, replica availability, derived metrics and the real worker", () => withHttpApp(async () => {
  for (let at = T0; at < T0 + 6 * HOUR; at += HOUR) snapshot(at, 100 + at / HOUR % 4);
  const now = T0 + 5 * HOUR + 60;
  withGuildTransaction((db) => {
    ensureTestReplicasInDatabase(db);
    db.prepare("UPDATE archive_replicas SET last_seen_at = ? WHERE device_id = 'test-replica-0'").run(now - 60);
    db.prepare("UPDATE archive_replicas SET last_seen_at = ? WHERE device_id = 'test-replica-1'").run(now - 3 * HOUR);
  });
  const availability = withGuildDatabase((db) => replicaAvailabilityInDatabase(db, { now }));
  // With the scheduler's archive_replica_state present, availability also
  // counts heartbeats; without it, the replica's last authenticated call.
  const scheduler = withGuildDatabase((db) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'archive_replica_state'").get()));
  assert.deepEqual(availability, { registered: 2, online: 1, quorum: 2, quorumReady: true, source: scheduler ? "scheduler" : "last_seen" });
  // The scheduler's heartbeats count where its table exists (migration 28).
  // Without migration 28 the test stands in a minimal table for it.
  withGuildTransaction((db) => {
    if (!scheduler) db.exec("CREATE TABLE archive_replica_state (replica_id TEXT PRIMARY KEY, last_heartbeat_at INTEGER)");
    db.prepare(`INSERT INTO archive_replica_state (replica_id, last_heartbeat_at) SELECT replica_id, ? FROM archive_replicas WHERE true
      ON CONFLICT(replica_id) DO UPDATE SET last_heartbeat_at = excluded.last_heartbeat_at`).run(now - 30);
  });
  assert.deepEqual(withGuildDatabase((db) => replicaAvailabilityInDatabase(db, { now })).online, 2);
  withGuildTransaction((db) => db.exec(scheduler ? "DELETE FROM archive_replica_state" : "DROP TABLE archive_replica_state"));
  const figures = withGuildDatabase((db) => collectStorageControllerFigures(db, { now, countRows: true }));
  assert.ok(figures.pageSize > 0 && figures.rawLastHour.rows >= 1 && figures.rawLastHour.bytes > 0);
  assert.equal(figures.rowCounts.market_series_hourly.rows, 12);
  assert.equal(figures.rowCounts.market_series_hourly.protected, 0);
  withGuildTransaction(replicateEverythingInDatabase);
  assert.equal(withGuildDatabase((db) => collectStorageControllerFigures(db, { now, countRows: true })).rowCounts.market_series_hourly.protected, 12);
  const first = deriveStorageMetrics({ fs: { freeBytes: 5 * GiB, capacityBytes: 15 * GiB }, files: { databaseBytes: 100, walBytes: 7 }, database: figures, now });
  assert.equal(first.reusableBytes, figures.freelistPages * figures.pageSize);
  assert.equal(first.journalRowsPerHour, null);
  const second = deriveStorageMetrics({ fs: null, files: { databaseBytes: 100, walBytes: 7 }, database: { ...figures, journalSeq: figures.journalSeq + 36 }, previous: first, now: now + 360 });
  assert.equal(second.journalRowsPerHour, 360);
  assert.equal(second.filesystemFreeBytes, null);
  assert.ok(second.ingestionBytesPerHour > first.ingestionBytesPerHour);
  // In-process sampler with a fake statfs, then the real worker thread.
  const sampler = createStorageMetricsSampler({ dataDir: "/nowhere", databaseFile: guildDatabaseFile(), clock: () => now * 1000,
    statfsImpl: async () => ({ bavail: 1000, bsize: 4096, blocks: 4000 }), collect: async (options) => withGuildDatabase((db) => collectStorageControllerFigures(db, options)) });
  const sampled = await sampler({ countRows: false });
  assert.equal(sampled.filesystemFreeBytes, 4096000);
  assert.equal(sampled.replicasRequired, 2);
  const failingFs = createStorageMetricsSampler({ dataDir: "/nowhere", databaseFile: guildDatabaseFile(), statfsImpl: async () => { throw new Error("no"); },
    collect: async (options) => withGuildDatabase((db) => collectStorageControllerFigures(db, options)) });
  assert.equal((await failingFs()).filesystemFreeBytes, null);
  const worker = await runStorageControllerWorker({ databaseFile: guildDatabaseFile(), now, checkpoint: true, countRows: true });
  assert.equal(worker.checkpoint.mode, "passive");
  assert.equal(worker.rowCounts.market_series_hourly.rows, 12);
  await assert.rejects(() => runStorageControllerWorker({ databaseFile: "/nonexistent/dir/db.sqlite", now, checkpoint: false, countRows: false }));
}));

test("administrators read the controller's status from the Sync Console and the storage observatory", (t) => withHttpApp(async ({ request }) => {
  atT0(t);
  const rowCounts = { market_series_hourly: { rows: 10, protected: 4, unprotected: 6 } };
  await runStorageControllerTick({ now: () => T0, sample: metrics({ filesystemFreeBytes: 4.5 * GiB, rowCounts }), retention: false, log: quiet });
  const route = "/api/admin/guildweaver/archive/storage";
  assert.equal((await request(route)).status, 401);
  assert.equal((await request(route, { persona: "member" })).status, 403);
  const answer = await request(route, { persona: "owner" });
  assert.equal(answer.status, 200, answer.text);
  const status = answer.json.controller;
  assert.equal(status.state, "throttled");
  assert.equal(status.reason, "disk_low");
  assert.equal(status.gate.throttle, 0.5);
  assert.equal(status.thresholds.reserveBytes, 2 * GiB);
  assert.equal(status.retention.automatic, "off");
  assert.equal(status.retention.targets.rawHours, 48);
  assert.equal(status.protection.quorumReady, false);
  assert.ok(status.metrics.filesystemFreeBytes > 0);
  assert.deepEqual(status.rows.market_series_hourly, { rows: 10, protected: 4, unprotected: 6 }, "row counts the worker collected");
  assert.equal(status.metrics.rowCounts, undefined, "kept once, not inside every metrics sample");
  assert.match(status.note, /cannot be guaranteed recoverable/);
  assert.equal(answer.headers.get("cache-control"), "no-store");
}));

test("the runner starts with the other services, ticks on its timer and stops", async () => {
  let ticks = 0;
  const logs = [];
  const log = { info: (line) => logs.push(line), warn() {}, error: (line) => logs.push(line) };
  await withHttpApp(async () => {
    const stop = startStorageController({ delayMs: 0, intervalMs: 10, enabled: () => true, log, retention: false,
      sample: async () => { ticks += 1; return { filesystemFreeBytes: ticks > 1 ? 2.5 * GiB : 8 * GiB, replicasOnline: 2 }; } });
    for (let wait = 0; wait < 100 && ticks < 3; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    stop();
    assert.ok(ticks >= 3);
    assert.ok(logs.some((line) => String(line).includes("archive_storage_controller")), "transitions are logged");
    const disabled = startStorageController({ delayMs: 0, intervalMs: 10, enabled: () => false, log, sample: async () => { throw new Error("must not sample"); } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    disabled();
  });
});

test("the Auction House's size is measured every six hours, kept across restarts, and distrusted after a day", () => withHttpApp(async () => {
  const measured = [];
  let bytes = 1 * GiB;
  const sample = async ({ measureMarket }) => {
    if (measureMarket) measured.push(true);
    return { ...(await metrics()()), marketBytes: measureMarket ? bytes : null };
  };
  const tick = (at, memory) => runStorageControllerTick({ now: () => at, sample, memory, retention: false, log: quiet });
  const memory = createRunnerMemory();
  assert.equal((await tick(T0, memory)).state.signals.marketBytes, 1 * GiB);
  await tick(T0 + 60, memory);
  assert.equal((await tick(T0 + 120, createRunnerMemory())).state.signals.marketBytes, 1 * GiB, "a restart reads the saved size");
  assert.equal(measured.length, 1);
  bytes = 3.5 * GiB;
  assert.equal((await tick(T0 + 6 * HOUR, memory)).state.reason, "market_budget");
  bytes = null;
  const unknown = await tick(T0 + 31 * HOUR, memory);
  assert.deepEqual([unknown.state.state, unknown.state.reason], ["paused", "market_size_unknown"]);
  // A real measurement counts both the market and the archive tables.
  const real = withGuildDatabase((db) => collectStorageControllerFigures(db, { now: T0, measureMarket: true }));
  assert.ok(real.marketBytes > 0);
}));
