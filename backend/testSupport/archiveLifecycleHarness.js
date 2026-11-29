// Simulation harness for the archive lifecycle suite
// (test/archiveLifecycle*.test.js): the real HTTP app (withHttpApp), a
// simulated clock shared by the app, the sealer, the scheduler and the
// storage controller, simulated research edge devices speaking the real
// gw-archive/2 API (archiveLifecycleDevice.js), ordinary paired devices,
// fake disk metrics, and seeded Auction House ingestion. Days and weeks pass
// in steps, with no real-time waits.
//
// The clock: node:test's mock timers replace Date only (timers stay real),
// so every Date.now() and new Date() in the process — route handlers,
// sessions, the scheduler's and ledger's defaults — reads simulated time.
// The sealer and controller get it injected as well. Each harness starts
// one simulated day after the previous one ended, so module-level state
// (rate-limit windows) never sees time run backwards.
//
// `sim.check()` asserts the lifecycle invariants after a step (see
// INVARIANTS below); `sim.control()` also checks, around every prune, that
// nothing was deleted that every required device has not verified and
// stored at exactly that revision.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "../src/app.js";
import { setSession } from "../src/Auth/session.js";
import { closeGuildDatabase, guildDatabaseFile, withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { recordMarketSnapshotInDatabase, writeMarketIngestionControls } from "../src/Market/marketRepository.js";
import { rollUpSeriesInDatabase } from "../src/Market/marketSeries.js";
import { LIMITS, decodeBatch } from "../src/Archive/protocol.js";
import { archiveBacklogInDatabase, archiveProtectionInDatabase, readSealedBatchInDatabase } from "../src/Archive/ledger.js";
import { runArchiveSealerTick } from "../src/Archive/ledgerSealer.js";
import { createRunnerMemory, runStorageControllerTick } from "../src/Archive/storageControllerRunner.js";
import { DEFAULT_CONTROLLER_CONFIG } from "../src/Archive/storageController.js";
import { createStorageMetricsSampler } from "../src/Archive/storageControllerMetrics.js";
import { collectStorageControllerFigures } from "../src/Archive/storageControllerFigures.js";
import { connect } from "./lootHarness.js";
import { memberIds, withHttpApp } from "./httpHarness.js";
import { createSimulatedDevice } from "./archiveLifecycleDevice.js";

export const GiB = 1024 ** 3;
export const MINUTE = 60;
export const HOUR = 3600;
export const DAY = 86400;
export const API = { marketKey: "api:us:house-113", kind: "api_house", region: "us", houseId: 113, faction: "alliance", name: "API 113" };

// Bounds for invariant 5 (production resource use stays bounded).
export const BOUNDS = Object.freeze({ leaseRowsPerReplica: 64, batchRows: 100 });

const START = Date.UTC(2026, 10, 2, 0, 0, 0) / 1000; // a Monday
let epoch = START;

const quiet = { info() {}, error() {}, warn() {}, log() {} };

// Gated tables, their dataset and record key (docs/ARCHIVE_PROTOCOL.md, "Datasets").
const GATED = [
  { table: "market_raw_observations", dataset: "ah-raw", pk: (row) => String(row.raw_id), key: (row) => "raw:" + row.raw_id, rev: () => 1 },
  { table: "market_series_hourly", dataset: "ah-hourly", period: "hour" },
  { table: "market_series_daily", dataset: "ah-daily", period: "day" },
  { table: "market_series_weekly", dataset: "ah-weekly", period: "week" },
  { table: "market_series_monthly", dataset: "ah-monthly", period: "month" },
].map((spec) => ({
  pk: (row) => [row.market_key, row.item_key, row.source_type, row[spec.period]].join("|"),
  key: (row) => `agg:${row.item_key}|${row[spec.period]}`,
  rev: (row) => row.archive_rev,
  ...spec,
}));

export function gatedRowsInDatabase(db) {
  const rows = [];
  for (const spec of GATED) {
    const statement = db.prepare(`SELECT * FROM ${spec.table}`);
    statement.setReadBigInts(false);
    for (const row of statement.all()) {
      rows.push({ table: spec.table, id: spec.table + "#" + spec.pk(row), partition: `${spec.dataset}/${row.source_type}/${row.market_key}`,
        key: spec.key(row), revision: spec.rev(row), mask: Number(row.archive_mask) });
    }
  }
  return rows;
}

const item = (itemId, price) => ({ itemKey: `i:${itemId}`, itemId, minUnitBuyout: price, typicalUnitBuyout: price, maxUnitBuyout: price, quantity: 2 + (price % 5), listings: 1 });

export async function withArchiveLifecycle(t, run, { env = {}, controllerConfig = {}, items = 3 } = {}) {
  const startAt = epoch;
  t.mock.timers.enable({ apis: ["Date"], now: startAt * 1000 });
  let clock = startAt;
  try {
    await withHttpApp(async ({ base: initialBase, directory, cookie }) => {
      let base = initialBase;
      let restarted = null;

      const raw = (route, { method = "GET", body, headers = {} } = {}) => fetch(base + route, {
        method,
        redirect: "manual",
        headers: { ...(route.startsWith("/api/bridge/") ? { "X-Guildweaver-Release": "forever-live" } : {}), Origin: "https://holdfast.example",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const request = async (route, { persona, rawCookie, headers = {}, ...options } = {}) => {
        const response = await raw(route, { ...options, headers: { ...headers, ...(persona ? { Cookie: cookie(persona) } : {}), ...(rawCookie ? { Cookie: rawCookie } : {}) } });
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        return { status: response.status, json, text, headers: response.headers };
      };

      const disk = { freeBytes: 10 * GiB, capacityBytes: 15 * GiB, walBytes: null, reusableBytes: null };
      const realSample = createStorageMetricsSampler({ dataDir: directory, databaseFile: guildDatabaseFile(), clock: () => Date.now(),
        statfsImpl: async () => ({ bavail: Math.floor(disk.freeBytes / 4096), bsize: 4096, blocks: Math.floor(disk.capacityBytes / 4096) }),
        collect: async (options) => withGuildDatabase((db) => collectStorageControllerFigures(db, options)) });
      const sample = async (options) => {
        const metrics = await realSample(options);
        return { ...metrics, ...(disk.walBytes === null ? {} : { walBytes: disk.walBytes }), ...(disk.reusableBytes === null ? {} : { reusableBytes: disk.reusableBytes }) };
      };
      const config = { ...DEFAULT_CONTROLLER_CONFIG, ...controllerConfig };

      const devices = [];
      const ordinary = [];
      let snapshotNo = 0;
      let researchers = 0;

      const sim = {
        directory,
        disk,
        devices,
        ordinary,
        request,
        controllerMemory: createRunnerMemory(),
        lastPrune: null,
        prunedRows: 0,
        now: () => clock,
        advance(seconds) {
          clock += Math.ceil(seconds);
          t.mock.timers.setTime(clock * 1000);
          return clock;
        },
        db: (callback) => withGuildDatabase(callback),
        tx: (callback) => withGuildTransaction(callback),

        // Auction House ingestion (official API path), `count` items.
        ingest({ market = API, price = 100, count = items, sourceId, at = clock, scope = "api:auctions" } = {}) {
          snapshotNo += 1;
          const list = Array.from({ length: count }, (_, index) => item(index + 1, price + index * 7));
          return withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, { market, sourceType: "official_api", sourceId: sourceId ?? `api-${snapshotNo}`,
            coverage: "full", scope, observedAt: at, now: clock, items: list }));
        },

        // Hours of hourly polling: one snapshot every `every` seconds.
        async ingestFor(seconds, { every = 6 * HOUR, price = (step) => 100 + (step % 5) } = {}) {
          for (let elapsed = 0, step = 0; elapsed < seconds; elapsed += every, step += 1) {
            sim.ingest({ price: price(step) });
            sim.advance(every);
          }
        },

        rollUp: () => withGuildTransaction((db) => rollUpSeriesInDatabase(db, clock, { sinceDays: Infinity })),

        // The sealing loop until the backlog is sealed (bounded ticks).
        async seal({ batchesPerTick = 8, ticks = 50 } = {}) {
          const total = { sealed: 0, records: 0, dropped: 0 };
          for (let index = 0; index < ticks; index += 1) {
            const result = await runArchiveSealerTick({ now: () => clock, batchesPerTick });
            total.sealed += result.sealed;
            total.records += result.records;
            total.dropped += result.dropped;
            if (!result.more) break;
          }
          return total;
        },

        // One storage-controller tick with fake disk metrics. Around the
        // prune: invariant 1 (every deleted row's exact revision verified and
        // stored by every required device) and bounded transactions.
        async control({ retention = true } = {}) {
          const before = withGuildDatabase(gatedRowsInDatabase);
          const result = await runStorageControllerTick({ now: () => clock, sample, memory: sim.controllerMemory, retention, config, env: process.env,
            batchRows: BOUNDS.batchRows, yieldFn: async () => {}, log: quiet });
          const after = new Set(withGuildDatabase(gatedRowsInDatabase).map((row) => row.id));
          const removed = before.filter((row) => !after.has(row.id));
          sim.assertPrunedWereVerified(removed);
          sim.prunedRows += removed.length;
          if (result.prune && !result.prune.skipped && !result.prune.busy) {
            assert.ok(result.prune.maxRowsInTransaction <= BOUNDS.batchRows, "a prune transaction stays bounded");
            sim.lastPrune = result.prune;
          }
          return { ...result, removed };
        },

        gate: () => withGuildDatabase((db) => db.prepare("SELECT state, reason, blizzard, addon, throttle FROM archive_storage_controller WHERE id = 1").get()),

        assertPrunedWereVerified(removed) {
          const required = sim.requiredDevices();
          for (const row of removed) {
            assert.ok(required.length >= 2, `${row.id} pruned without a replica quorum`);
            for (const device of required) {
              assert.ok(device.holds(row.partition, row.key, row.revision),
                `INVARIANT 1: ${row.id} (${row.key} rev ${row.revision}) was pruned but ${device.name} never verified and stored that revision`);
            }
          }
        },

        requiredDevices() {
          const active = new Set(withGuildDatabase((db) => db.prepare("SELECT device_id FROM archive_replicas WHERE required = 1 AND revoked_at IS NULL").all()).map((row) => row.device_id));
          return devices.filter((device) => active.has(device.deviceId));
        },

        async pair(name) {
          researchers += 1;
          const user = { id: `${name}-member`, username: name };
          const paired = await connect(request, user);
          const deviceId = withGuildDatabase((db) => db.prepare("SELECT id FROM guildweaver_devices WHERE member_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(user.id).id);
          return { ...paired, deviceId };
        },

        // A research device: paired by its owner, granted by a site admin.
        async researchDevice(name, { required = true, grant = true } = {}) {
          const paired = await sim.pair(name);
          const device = createSimulatedDevice({ name, token: paired.token, deviceId: paired.deviceId, http: { raw } });
          device.cookie = paired.cookie;
          if (grant) await sim.grant(device, { required });
          devices.push(device);
          return device;
        },

        async grant(device, { required = true } = {}) {
          const granted = await request(`/api/admin/guildweaver/archive/replicas/${device.deviceId}`, { persona: "owner", method: "PUT", body: { required, label: device.name } });
          assert.equal(granted.status, 200, granted.text);
          device.replicaId = granted.json.replica.replicaId;
          device.slot = granted.json.replica.slot;
          // A re-grant after a revocation is a new replica with a new slot.
          (device.replicaIds ||= new Set()).add(device.replicaId);
          (device.slots ||= new Set()).add(device.slot);
          device.halted = null;
          return granted.json.replica;
        },

        async revoke(device) {
          const revoked = await request(`/api/admin/guildweaver/archive/replicas/${device.deviceId}`, { persona: "owner", method: "DELETE" });
          assert.equal(revoked.status, 200, revoked.text);
          return revoked.json.replica;
        },

        // An ordinary player computer: paired, never a replica.
        async ordinaryDevice(name) {
          const paired = await sim.pair(name);
          const entry = { name, ...paired, uploads: 0 };
          ordinary.push(entry);
          return entry;
        },

        // A character sync from an ordinary device (telemetry upload path).
        async syncCharacter(entry) {
          entry.uploads += 1;
          const characterId = `character-${entry.name}`;
          return request("/api/bridge/telemetry", { method: "POST", headers: { Authorization: `Bearer ${entry.token}`, "Idempotency-Key": `${entry.name}-char-${entry.uploads}-${clock}` }, body: {
            streamKey: `character:${characterId}`, kind: "state", revision: clock * 10 + entry.uploads,
            envelope: { schemaVersion: 1, eventType: "character", capturedAt: clock, gameBuild: { version: "1.60.1", build: "70338", interface: 16001 }, realm: "Live Realm", region: "US",
              locale: "enUS", installationId: `install-${entry.name}`, characterId, payloadSchemaVersion: 1,
              payload: { schemaVersion: 1, name: entry.name, realm: "Live Realm", region: "US", level: 20, class: { id: 1, name: "Warrior", token: "WARRIOR" }, race: { id: 4, name: "Night Elf", token: "NightElf" } } } } });
        },

        // An in-game Auction House scan from an ordinary device (addon_scan source).
        async uploadScan(entry, { price = 30, itemId = 2589 } = {}) {
          entry.uploads += 1;
          const scanId = `${entry.name}-scan-${entry.uploads}-${clock}`;
          return request("/api/bridge/telemetry", { method: "POST", headers: { Authorization: `Bearer ${entry.token}`, "Idempotency-Key": scanId }, body: {
            streamKey: `auction_scan:character-${entry.name}:${scanId}`, kind: "event", revision: 1,
            envelope: { schemaVersion: 1, eventType: "auction_scan", capturedAt: clock, characterId: `character-${entry.name}`, installationId: `install-${entry.name}`,
              realm: "Live Realm", region: "US", gameBuild: { build: "70338" }, payloadSchemaVersion: 1,
              payload: { schemaVersion: 1, scanId, observedAt: clock - 30, market: { faction: "alliance" }, query: { kind: "commodity" }, coverage: "items",
                items: [{ itemId, quantity: 20, listings: 2, complete: true, prices: [[price, 20, 2]] }] } } } });
        },

        // One replication pass of a device, after a simulated minute (the
        // archive routes allow 30 requests a minute per address).
        async pass(device, options = {}) {
          sim.advance(MINUTE + 1);
          return device.pass(options);
        },

        // Passes of every online device until none makes progress (bounded).
        async replicate({ rounds = 12, ...options } = {}) {
          const reports = [];
          for (let round = 0; round < rounds; round += 1) {
            let progress = 0;
            for (const device of devices) {
              if (!device.online || device.halted) continue;
              const report = await sim.pass(device, options);
              reports.push({ device: device.name, ...report });
              progress += report.stored + report.acked + report.gapFilled;
            }
            if (!progress) break;
          }
          return reports;
        },

        // A production restart: the app and its database connection are
        // closed and reopened on the same data directory.
        async restart() {
          if (restarted) {
            restarted.closeAllConnections();
            await new Promise((resolve) => restarted.close(resolve));
          }
          closeGuildDatabase();
          sim.controllerMemory = createRunnerMemory();
          const app = createApp({ bridgeAdmission: false });
          restarted = await new Promise((resolve, reject) => {
            const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
            listening.once("error", reject);
          });
          base = `http://127.0.0.1:${restarted.address().port}`;
        },

        // A second connection holding the write lock (another process).
        lockDatabase() {
          const other = new DatabaseSync(guildDatabaseFile());
          other.exec("PRAGMA busy_timeout = 0");
          other.exec("BEGIN IMMEDIATE");
          return () => { try { other.exec("ROLLBACK"); } finally { other.close(); } };
        },

        // Invariants 2, 3, 5 and 6 after a step (1 is checked around every prune).
        async check(label = "step") {
          const byReplica = new Map(devices.flatMap((device) => [...(device.replicaIds ?? [])].map((id) => [id, device])));
          const bySlot = new Map(devices.flatMap((device) => [...(device.slots ?? [])].map((slot) => [slot, device])));
          withGuildDatabase((db) => {
            // 2. No receipt without the device having verified and stored that exact batch.
            for (const receipt of db.prepare("SELECT replica_id, batch_id, sha256, record_count, kind FROM archive_receipts").all()) {
              const device = byReplica.get(receipt.replica_id);
              assert.ok(device, `${label}: receipt for an unknown replica`);
              if (receipt.kind === "ack") {
                const stored = device.store.get(receipt.batch_id);
                assert.ok(stored && stored.header.sha256 === receipt.sha256 && stored.header.recordCount === receipt.record_count,
                  `${label}: INVARIANT 2: receipt ${receipt.batch_id} for ${device.name}, which never verified and stored it`);
              } else {
                const payload = readSealedBatchInDatabase(db, receipt.batch_id);
                if (payload) {
                  const batch = decodeBatch(payload.gzip);
                  const partition = `${batch.dataset}/${batch.partition.source}/${batch.partition.market}`;
                  for (const record of batch.records) {
                    assert.ok(device.holds(partition, record.key, record.revision), `${label}: INVARIANT 2: attested receipt ${receipt.batch_id} covers ${record.key} rev ${record.revision} ${device.name} does not hold`);
                  }
                }
              }
            }
            // 2/3. A replica's bit on a row only for the exact revision it holds.
            for (const row of gatedRowsInDatabase(db)) {
              for (const [slot, device] of bySlot) {
                if (((row.mask >> slot) & 1) === 1) {
                  assert.ok(device.holds(row.partition, row.key, row.revision), `${label}: INVARIANT 2: ${row.id} rev ${row.revision} credited to ${device.name}, which does not hold it`);
                }
              }
            }
            // 5. Bounded production resources.
            for (const row of db.prepare(`SELECT replica_id, COUNT(*) AS rows, SUM(CASE WHEN reclaimed_at IS NULL AND expires_at > ? THEN 1 ELSE 0 END) AS live
                FROM archive_leases GROUP BY replica_id`).all(clock)) {
              assert.ok(row.live <= LIMITS.maxLeasesPerRequest, `${label}: INVARIANT 5: ${row.live} live leases for one replica`);
              assert.ok(row.rows <= BOUNDS.leaseRowsPerReplica, `${label}: INVARIANT 5: ${row.rows} lease rows for one replica`);
            }
            for (const batch of db.prepare("SELECT batch_id, record_count, uncompressed_bytes, bytes FROM archive_batches").all()) {
              assert.ok(batch.record_count <= LIMITS.maxRecordsPerBatch && batch.uncompressed_bytes <= LIMITS.maxBatchUncompressedBytes
                && batch.bytes <= LIMITS.maxBatchCompressedBytes, `${label}: INVARIANT 5: batch ${batch.batch_id} exceeds the protocol limits`);
            }
          });
          // 3. Duplicates never duplicate evidence on a device.
          for (const device of devices) {
            for (const [batchId, count] of device.persists) assert.equal(count, 1, `${label}: INVARIANT 3: ${device.name} stored ${batchId} ${count} times`);
            const sequences = new Set();
            for (const { header } of device.store.values()) {
              const id = `${header.dataset}/${header.partition.source}/${header.partition.market}#${header.sequence}`;
              assert.ok(!sequences.has(id), `${label}: INVARIANT 3: ${device.name} holds two batches at ${id}`);
              sequences.add(id);
            }
          }
          // 6. The core website stays operational.
          const health = await request("/api/health");
          assert.equal(health.status, 200, `${label}: INVARIANT 6: health ${health.status} ${health.text}`);
        },

        backlog: () => withGuildDatabase((db) => archiveBacklogInDatabase(db)),
        protection: () => withGuildDatabase((db) => archiveProtectionInDatabase(db)),
        receiptsOf: (device) => withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_receipts WHERE replica_id = ?").get(device.replicaId).n),
        outstandingOf: (device) => withGuildDatabase((db) => db.prepare(`SELECT COUNT(*) AS n FROM archive_batches WHERE payload_dropped_at IS NULL
          AND batch_id NOT IN (SELECT batch_id FROM archive_receipts WHERE replica_id = ?)`).get(device.replicaId).n),
        storedPayloadBytes: () => withGuildDatabase((db) => db.prepare("SELECT COALESCE(SUM(length(payload)), 0) AS n FROM archive_batch_payloads").get().n),
        liveLeases: (device) => withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_leases WHERE replica_id = ? AND reclaimed_at IS NULL AND expires_at > ?").get(device.replicaId, clock).n),
        replicaState: (device) => withGuildDatabase((db) => db.prepare("SELECT * FROM archive_replica_state WHERE replica_id = ?").get(device.replicaId)),
      };

      // Production defaults start every market outside the rollout
      // (marketIngestionPolicy.js); the scenarios ingest from every market.
      writeMarketIngestionControls({ blizzard: true, addon: true, rollout: { blizzard: { percent: 100 }, addon: { percent: 100 } } }, memberIds.owner);
      try {
        await run(sim);
      } finally {
        if (restarted) {
          restarted.closeAllConnections();
          await new Promise((resolve) => restarted.close(resolve));
        }
      }
    }, { env: { ARCHIVE_PAYLOAD_GRACE_SECONDS: String(DAY), ...env } });
  } finally {
    epoch = Math.max(epoch, clock) + DAY;
    t.mock.timers.reset();
  }
}

export { quiet };
