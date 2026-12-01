// Archive lifecycle under failure: production restart, disk pressure, SQLite
// lock contention, WAL growth, network faults, revocation, malformed
// requests, repeated failures, legacy attestation, administrator overrides,
// and ordinary devices running alongside all of it
// (testSupport/archiveLifecycleHarness.js; invariants as in
// archiveLifecycle.test.js).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { guildDatabaseFile, withGuildDatabase } from "../src/Data/database.js";
import { PROTOCOL, dataSha256, recordData } from "../src/Archive/protocol.js";
import { runArchiveSealerTick } from "../src/Archive/ledgerSealer.js";
import { isBusyError } from "../src/Archive/storageControllerRetention.js";
import { API, DAY, GiB, HOUR, MINUTE, withArchiveLifecycle } from "../testSupport/archiveLifecycleHarness.js";

async function twoDevices(sim) {
  return [await sim.researchDevice("edge-a"), await sim.researchDevice("edge-b")];
}

async function day(sim, label) {
  await sim.ingestFor(DAY);
  await sim.seal();
  await sim.check(label);
}

const HOURLY = `ah-hourly/official_api/${API.marketKey}`;

test("production restart mid-transfer: state persists, leases expire on schedule, replication completes", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  await day(sim, "day 1");
  await sim.replicate();
  await day(sim, "day 2");
  const crashed = await sim.pass(a, { crashAt: "after-download" });
  assert.equal(crashed.status, "crashed");
  const leases = sim.liveLeases(a);
  assert.ok(leases > 0);
  const receipts = sim.receiptsOf(b);
  await sim.restart();
  assert.equal(sim.liveLeases(a), leases, "leases survive the restart");
  assert.equal(sim.receiptsOf(b), receipts, "receipts survive the restart");
  assert.equal(sim.gate().state, "normal");
  await sim.check("restarted");
  // Still live: not offered again yet; B is unaffected.
  a.crash();
  const early = await sim.pass(a);
  assert.equal(early.leases, 0, "a live lease is not re-offered");
  await sim.pass(b);
  assert.equal(sim.outstandingOf(b), 0);
  // Past expiry (and A's short backoff) the work returns.
  sim.advance(2 * HOUR);
  await sim.replicate();
  assert.equal(sim.outstandingOf(a), 0);
  await sim.restart();
  await day(sim, "after second restart");
  await sim.replicate();
  await sim.control();
  await sim.check("done");
}));

test("production disk pressure: throttles, pauses, resumes with hysteresis, and never prunes unprotected rows", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  const player = await sim.ordinaryDevice("player");
  sim.disk.reusableBytes = 0;
  await day(sim, "normal");
  await sim.replicate();
  assert.equal((await sim.control()).state.state, "normal");
  b.online = false; // pressure while one replica is away: only rows both hold may go
  sim.disk.freeBytes = 4.5 * GiB; // effective 2.5 GiB
  await day(sim, "throttled");
  await sim.replicate();
  assert.deepEqual([(await sim.control()).state.state, sim.gate().reason, sim.gate().throttle], ["throttled", "disk_low", 0.5]);
  sim.disk.freeBytes = 2.5 * GiB; // effective 0.5 GiB
  assert.equal((await sim.control()).state.state, "paused", "escalation is immediate");
  assert.equal((await sim.uploadScan(player)).status, 423, "addon scans refused while paused");
  assert.equal((await sim.syncCharacter(player)).status, 201, "INVARIANT 6: telemetry unaffected");
  await sim.check("paused");
  // Space frees but only just: 1.5 GiB effective is above pause-enter, below pause-exit.
  sim.disk.freeBytes = 3.5 * GiB;
  sim.advance(HOUR);
  assert.equal((await sim.control()).state.state, "paused", "hysteresis: not above the exit threshold");
  // Storage frees: one level per cooldown, only after a continuous calm period.
  sim.disk.freeBytes = 10 * GiB;
  assert.equal((await sim.control()).state.state, "paused", "calm period starts");
  sim.advance(1000);
  sim.disk.freeBytes = 2.5 * GiB; // a dip restarts the calm period
  await sim.control();
  sim.disk.freeBytes = 10 * GiB;
  sim.advance(1000);
  assert.equal((await sim.control()).state.state, "paused", "a dip restarted the calm period");
  sim.advance(1900);
  assert.equal((await sim.control()).state.state, "throttled", "relaxed one level");
  sim.advance(1900);
  await sim.control();
  sim.advance(1900);
  assert.equal((await sim.control()).state.state, "normal", "automatic recovery");
  assert.ok([200, 201].includes((await sim.uploadScan(player)).status));
  b.online = true;
  await sim.replicate();
  await sim.control();
  await sim.check("recovered");
  assert.ok(sim.prunedRows > 0, "protected rows were pruned along the way");
}));

test("SQLite lock contention during seal, prune and ack: backoff and 503, never corruption or a crash", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  await day(sim, "day 1");
  await sim.replicate();
  await sim.ingestFor(DAY);
  await sim.pass(a, { crashAt: "after-persist" }); // nothing new sealed yet: acks of earlier work, if any
  withGuildDatabase((db) => db.exec("PRAGMA busy_timeout = 50"));
  try {
    const release = sim.lockDatabase();
    try {
      await assert.rejects(runArchiveSealerTick({ now: sim.now }), (error) => isBusyError(error), "the sealing tick fails busy (its loop logs and retries)");
      const tick = await sim.control();
      assert.equal(tick.busy, true);
      assert.equal(tick.prune?.busy, true);
      assert.ok(sim.controllerMemory.backoffUntil > sim.now(), "the prune backs off");
      a.crash();
      const blocked = await sim.pass(a);
      assert.equal(blocked.status, "retry", JSON.stringify(blocked));
      const ack = await b.call("acks", { method: "POST", body: { acks: [{ batchId: "b2_" + "0".repeat(40), leaseId: null, sha256: "0".repeat(64), recordCount: 1 }] } });
      assert.equal(ack.status, 503);
      assert.equal((await sim.request("/api/health")).status, 200, "reads keep working");
    } finally { release(); }
  } finally {
    withGuildDatabase((db) => db.exec("PRAGMA busy_timeout = 5000"));
  }
  assert.equal(withGuildDatabase((db) => db.prepare("PRAGMA integrity_check").get().integrity_check), "ok");
  await sim.seal();
  await sim.replicate();
  sim.advance(2 * HOUR);
  await sim.control();
  await sim.replicate();
  assert.equal(sim.outstandingOf(a), 0);
  assert.equal(sim.outstandingOf(b), 0);
  await sim.check("after the lock");
}));

test("WAL growth: fake metrics throttle and recover; a real WAL held open by a reader counts as pressure", (t) => withArchiveLifecycle(t, async (sim) => {
  await twoDevices(sim);
  sim.disk.walBytes = 1.5 * GiB;
  await day(sim, "wal");
  assert.deepEqual([(await sim.control()).state.state, sim.gate().reason], ["throttled", "wal_large"]);
  sim.disk.walBytes = 3.5 * GiB;
  assert.equal((await sim.control()).state.state, "paused");
  sim.disk.walBytes = 100 * 1024;
  for (let index = 0; index < 4; index += 1) { sim.advance(1900); await sim.control(); }
  assert.equal(sim.gate().state, "normal");
  // Real: a long reader starves checkpoints while ingestion continues.
  sim.disk.walBytes = null;
  withGuildDatabase((db) => db.exec("PRAGMA wal_checkpoint(TRUNCATE)"));
  const reader = new DatabaseSync(guildDatabaseFile(), { readOnly: true });
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) FROM market_series_hourly").get();
    for (let index = 0; index < 40; index += 1) { sim.ingest({ count: 60, price: 200 + index }); sim.advance(HOUR); }
    const wal = fs.statSync(guildDatabaseFile() + "-wal").size;
    assert.ok(wal > 2 * 1024 ** 2, `the WAL grew (${wal} bytes)`);
    const tick = await sim.control();
    assert.equal(tick.metrics.walBytes, wal);
    assert.deepEqual([tick.state.state, tick.state.reason], ["throttled", "wal_large"]);
  } finally {
    reader.exec("ROLLBACK");
    reader.close();
  }
  await sim.check("real wal");
}, { controllerConfig: { walCheckpointBytes: 1024 ** 3 * 8, walThrottleEnterBytes: 2 * 1024 ** 2, walThrottleExitBytes: 1024 ** 2 } }));

test("network timeouts and HTTP 503 on every route: the device retries, the other replica is unaffected", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  await day(sim, "day 1");
  const faults = [["heartbeat", "timeout"], ["heartbeat", "http503"], ["leases", "http503"], ["leases", "timeout"], ["batches", "timeout"], ["batches", "http503"], ["acks", "http503"], ["acks", "timeout"]];
  for (const [route, mode] of faults) {
    a.fail(route, mode, 1);
    const report = await sim.pass(a);
    assert.ok(report.status !== "halted", `${route} ${mode}: never halts`);
    const before = sim.receiptsOf(b);
    await sim.pass(b);
    assert.ok(sim.outstandingOf(b) === 0 || sim.receiptsOf(b) > before, "INVARIANT 4: B keeps progressing");
    await sim.check(`${route} ${mode}`);
    sim.advance(700);
  }
  assert.equal(sim.outstandingOf(b), 0);
  sim.advance(2 * HOUR);
  await sim.replicate();
  assert.equal(sim.outstandingOf(a), 0, "A completes once the network recovers");
  assert.equal(a.pendingAcks.length, 0);
  await sim.check("recovered");
}));

test("a research device revoked mid-run loses access at once; nothing it acks counts; re-granted it re-acks without downloading", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  const player = await sim.ordinaryDevice("player");
  await day(sim, "day 1");
  await sim.replicate();
  await day(sim, "day 2");
  await sim.pass(a, { crashAt: "after-persist" });
  assert.ok(a.pendingAcks.length > 0 && sim.liveLeases(a) === 0 || a.pendingAcks.length > 0);
  const receipts = sim.receiptsOf(a);
  await sim.revoke(a);
  a.crash();
  const denied = await sim.pass(a);
  assert.equal(denied.status, "halted");
  for (const [route, options] of [["acks", { method: "POST", body: { acks: a.pendingAcks } }], ["leases", { method: "POST", body: {} }], ["status", {}],
    ["batches", { path: "batches/" + a.pendingAcks[0].batchId }]]) {
    const answer = await a.call(route, options);
    assert.deepEqual([answer.status, answer.json?.error], [403, "replica_revoked"], route);
  }
  assert.equal(sim.receiptsOf(a), receipts, "no receipt after revocation");
  assert.equal(sim.db((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_leases l JOIN archive_replicas r USING (replica_id) WHERE r.revoked_at IS NOT NULL").get().n), 0, "its leases are gone");
  await sim.pass(b);
  assert.equal(sim.outstandingOf(b), 0, "B is unaffected");
  assert.equal(sim.protection().quorumReady, false);
  const tick = await sim.control();
  assert.equal(tick.removed.length, 0, "no quorum: nothing pruned");
  assert.equal(tick.prune.skipped, "quorum_not_ready");
  assert.equal((await sim.syncCharacter(player)).status, 201);
  await sim.check("revoked");
  // Re-granted: a new replica in a new slot; the stored copies are re-acked, not fetched again.
  const before = new Map(a.downloads);
  const regranted = await sim.grant(a);
  assert.notEqual(regranted.slot, 0);
  await sim.replicate();
  assert.equal(sim.outstandingOf(a), 0);
  for (const [batchId, count] of before) assert.equal(a.downloads.get(batchId), count, "no stored batch downloaded again");
  await sim.control();
  await sim.check("re-granted");
}));

test("malformed manifest, attestation, ack, lease and heartbeat requests are refused and write nothing", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a] = await twoDevices(sim);
  await day(sim, "day 1");
  const writes = () => sim.db((db) => ["archive_receipts", "archive_attestations", "archive_leases"].map((table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n));
  const before = writes();
  const manifest = (query) => a.call("manifest", { path: "manifest?" + new URLSearchParams(query) });
  for (const query of [{}, { dataset: "ah-hourly" }, { dataset: "nope", market: API.marketKey, source: "official_api" }, { dataset: "ah-hourly", market: API.marketKey, source: "scraped" },
    { dataset: "ah-hourly", market: API.marketKey, source: "official_api", afterSequence: "-1" }, { dataset: "ah-hourly", market: API.marketKey, source: "official_api", afterSequence: "1.5" },
    { dataset: "ah-hourly", market: "x".repeat(300), source: "official_api" }]) {
    const answer = await manifest(query);
    assert.deepEqual([answer.status, answer.json?.error], [400, "invalid_request"], JSON.stringify(query));
    sim.advance(3);
  }
  sim.advance(MINUTE);
  const partition = { market: API.marketKey, source: "official_api" };
  const good = { key: "agg:i:1|1", dataSha256: "a".repeat(64) };
  for (const body of [{}, { legacyDataset: "market-hourly", partition, records: "x" }, { legacyDataset: "market-raw", partition, records: [good] },
    { legacyDataset: "market-hourly", partition: { market: API.marketKey, source: "scraped" }, records: [good] },
    { legacyDataset: "market-hourly", partition, records: [{ key: "agg:i:1|1", dataSha256: "nothex" }] },
    { legacyDataset: "market-hourly", partition, records: [{ key: 7, dataSha256: "a".repeat(64) }] },
    { legacyDataset: "market-hourly", partition, holdId: 5, records: [good] },
    { legacyDataset: "market-hourly", partition, records: Array.from({ length: 2001 }, () => good) }]) {
    const answer = await a.attest(body);
    assert.equal(answer.status, 400, JSON.stringify(body).slice(0, 120));
  }
  sim.advance(MINUTE);
  for (const body of [{}, { acks: [] }, { acks: Array.from({ length: 33 }, () => ({})) }, { acks: [{ batchId: "nope", sha256: "a", recordCount: 1 }] },
    { acks: [{ batchId: "b2_" + "a".repeat(40), sha256: "a".repeat(64), recordCount: 1.5 }] }]) {
    assert.equal((await a.call("acks", { method: "POST", body })).status, 400, JSON.stringify(body).slice(0, 80));
  }
  const unknown = await a.call("acks", { method: "POST", body: { acks: [{ batchId: "b2_" + "a".repeat(40), leaseId: null, sha256: "a".repeat(64), recordCount: 1 }] } });
  assert.deepEqual(unknown.json.rejected, [{ batchId: "b2_" + "a".repeat(40), error: "batch_unknown" }]);
  const sealed = sim.db((db) => db.prepare("SELECT batch_id, sha256, record_count FROM archive_batches LIMIT 1").get());
  const mismatch = await a.call("acks", { method: "POST", body: { acks: [{ batchId: sealed.batch_id, leaseId: null, sha256: "f".repeat(64), recordCount: sealed.record_count }] } });
  assert.deepEqual(mismatch.json.rejected, [{ batchId: sealed.batch_id, error: "checksum_mismatch" }]);
  sim.advance(MINUTE);
  assert.equal((await a.call("leases", { method: "POST", body: { max: 5 } })).status, 400);
  assert.equal((await a.call("leases", { method: "POST", body: { max: 0 } })).status, 400);
  assert.equal((await a.call("heartbeat", { method: "POST", body: { protocol: "gw-archive/9" } })).status, 426);
  assert.equal((await a.call("heartbeat", { method: "POST", body: { protocol: PROTOCOL, freeBytes: -1 } })).status, 400);
  assert.equal((await a.call("batches", { path: "batches/not-a-batch" })).status, 400);
  assert.equal((await a.call("batches", { path: "batches/b2_" + "a".repeat(40) })).status, 404);
  assert.equal((await a.call("nothing", { path: "nothing" })).status, 404);
  assert.deepEqual(writes(), before, "nothing was written");
  await sim.check("malformed");
}));

test("repeated transfer failures back off exponentially with jitter; a success resets the streak", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  await day(sim, "day 1");
  for (let failure = 1; failure <= 5; failure += 1) {
    const crashed = await sim.pass(a, { crashAt: "after-download" });
    assert.equal(crashed.status, "crashed");
    a.crash();
    // Back exactly when the leases expire: A was in contact after they were granted.
    const expiry = sim.db((db) => db.prepare("SELECT MAX(expires_at) AS at FROM archive_leases WHERE replica_id = ?").get(a.replicaId).at);
    sim.advance(expiry + 1 - sim.now());
    const reclaimed = await a.pass();
    const state = sim.replicaState(a);
    assert.equal(state.consecutive_failures, failure);
    const wait = state.backoff_until - state.last_failure_at;
    assert.ok(wait >= 0.5 * 2 ** failure && wait <= 1.5 * 2 ** failure + 1, `failure ${failure}: backoff ${wait} s within 2^n x (0.5-1.5)`);
    if (state.backoff_until > sim.now()) assert.equal(reclaimed.leases, 0, "in backoff: no leases");
    const answer = await a.call("leases", { method: "POST", body: { max: 1 } });
    if (state.backoff_until > sim.now()) {
      assert.deepEqual(answer.json.leases, []);
      assert.equal(Number(answer.headers.get("retry-after")), state.backoff_until - sim.now());
    }
    await sim.pass(b);
    await sim.check(`failure ${failure}`);
    sim.advance(Math.max(0, state.backoff_until - sim.now()));
    // Leases granted during this cycle expire before the next one.
    sim.advance(601);
  }
  assert.equal(sim.outstandingOf(b), 0, "INVARIANT 4: B was never held back");
  await sim.replicate();
  assert.equal(sim.outstandingOf(a), 0);
  assert.equal(sim.replicaState(a).consecutive_failures, 0, "reset by success");
  await sim.check("recovered");
}));

test("the historical archive attested twice: idempotent, covered batches owe nothing, a partial match still downloads", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  await day(sim, "day 1"); // backfill batch of the first day
  await day(sim, "day 2"); // delta batch of the second day
  const batches = sim.db((db) => db.prepare("SELECT batch_id, sequence, key_from, kind FROM archive_batches WHERE dataset = 'ah-hourly' ORDER BY sequence").all());
  assert.ok(batches.length >= 2);
  // A verified v1 archive of the hourly history: exact for the first batch's
  // rows, one row differing in the second (it changed after the v1 export).
  const { gunzipSync } = await import("node:zlib");
  const refsOf = (batchId) => JSON.parse(gunzipSync(sim.db((db) => db.prepare("SELECT p.record_index FROM archive_batch_payloads p JOIN archive_batches b USING (batch_no) WHERE b.batch_id = ?").get(batchId).record_index)).toString());
  const rows = sim.db((db) => db.prepare("SELECT * FROM market_series_hourly WHERE market_key = ? ORDER BY hour, item_key").all(API.marketKey));
  const second = new Set(refsOf(batches[1].batch_id).map((ref) => ref[0] + "|" + ref[1]));
  let tampered = null;
  const records = rows.map((row) => {
    const key = `agg:${row.item_key}|${row.hour}`;
    if (!tampered && second.has(row.item_key + "|" + row.hour)) { tampered = key; return { key, dataSha256: "e".repeat(64) }; }
    return { key, dataSha256: dataSha256(recordData(row)) };
  });
  a.importLegacy(rows.filter((row) => `agg:${row.item_key}|${row.hour}` !== tampered).map((row) => ({ partition: HOURLY, key: `agg:${row.item_key}|${row.hour}`, revision: row.archive_rev })));
  const body = { legacyDataset: "market-hourly", partition: { market: API.marketKey, source: "official_api" }, holdId: null, records };
  const first = await a.attest(body);
  assert.equal(first.status, 200, first.text);
  assert.deepEqual([first.json.matched, first.json.mismatched, first.json.unknown], [records.length - 1, 1, 0]);
  assert.ok(first.json.coveredBatches >= 1);
  sim.advance(MINUTE);
  const second2 = await a.attest(body);
  assert.equal(second2.json.receiptId, first.json.receiptId, "idempotent");
  assert.equal(second2.json.coveredBatches, 0, "nothing covered twice");
  assert.equal(sim.db((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_attestations").get().n), 1);
  const receipt = (batchId) => sim.db((db) => db.prepare("SELECT kind FROM archive_receipts WHERE replica_id = ? AND batch_id = ?").get(a.replicaId, batchId)?.kind ?? null);
  assert.equal(receipt(batches[0].batch_id), "attested", "fully covered: no obligation");
  assert.equal(receipt(batches[1].batch_id), null, "partial match: still owed");
  await sim.check("attested");
  // The scheduler never leases the covered batch to A.
  await sim.replicate();
  const offered = a.leased;
  assert.ok(!offered.includes(batches[0].batch_id), "no lease for the attested batch");
  assert.ok(offered.includes(batches[1].batch_id), "the partially matching batch is leased");
  assert.equal(sim.outstandingOf(a), 0);
  assert.equal(sim.outstandingOf(b), 0);
  // Gap repair records the attested batch from the manifest (receipt kind
  // "attested") instead of downloading it again.
  assert.equal(receipt(batches[0].batch_id), "attested");
  assert.equal(a.downloads.get(batches[0].batch_id) ?? 0, 0, "the attested batch is never downloaded");
  assert.ok(a.heldByLegacy.has(batches[0].batch_id), "recorded as held by the legacy import");
  await sim.control();
  await sim.check("done");
}));

test("a manual administrator pause overrides automatic recovery; the composed kill switch stays off", (t) => withArchiveLifecycle(t, async (sim) => {
  await twoDevices(sim);
  const player = await sim.ordinaryDevice("player");
  await day(sim, "day 1");
  await sim.replicate();
  sim.disk.freeBytes = 2.5 * GiB;
  assert.equal((await sim.control()).state.state, "paused");
  const paused = await sim.request("/api/admin/guildweaver/ingestion", { persona: "owner", method: "PUT", body: { blizzard: false, addon: false } });
  assert.equal(paused.status, 200, paused.text);
  sim.disk.freeBytes = 10 * GiB;
  for (let index = 0; index < 4; index += 1) { sim.advance(1900); await sim.control(); }
  assert.equal(sim.gate().state, "normal", "storage recovered by itself");
  const status = await sim.request("/api/admin/guildweaver/archive/storage", { persona: "owner" });
  assert.equal(status.status, 200, status.text);
  assert.deepEqual([status.json.controller.effective.blizzard, status.json.controller.effective.addon], [false, false], "the administrator's pause still applies");
  const refused = await sim.uploadScan(player);
  assert.deepEqual([refused.status, refused.json.error], [423, "auction_ingestion_paused"]);
  assert.equal((await sim.syncCharacter(player)).status, 201);
  // A kill switch, as stored by the ingestion rollout controls, is composed off as well.
  sim.tx((db) => db.prepare("UPDATE app_meta SET value = ? WHERE key = 'market_ingestion_controls'").run(JSON.stringify({ blizzard: true, addon: true, killSwitch: true })));
  sim.advance(MINUTE);
  const killed = await sim.control();
  assert.deepEqual([killed.gate.blizzard, killed.gate.addon], [false, false], "a kill switch is never overridden");
  assert.equal(sim.gate().addon, 1, "the persisted storage gate stays the storage decision alone");
  const killedScan = await sim.uploadScan(player);
  assert.deepEqual([killedScan.status, killedScan.json.error], [423, "auction_ingestion_paused"], "the kill switch stops addon ingestion itself, not only the composed gate");
  await sim.request("/api/admin/guildweaver/ingestion", { persona: "owner", method: "PUT", body: { blizzard: true, addon: true, killSwitch: false } });
  assert.ok([200, 201].includes((await sim.uploadScan(player)).status), "resumed by the administrator");
  await sim.check("resumed");
}));

test("ordinary devices and telemetry are unaffected while replication, failures and pruning run; v2 answers them 403", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  const players = [await sim.ordinaryDevice("player-1"), await sim.ordinaryDevice("player-2")];
  for (let index = 0; index < 4; index += 1) {
    await sim.ingestFor(DAY);
    // A day passed: the controller's decision is renewed, as it is each minute.
    await sim.control({ retention: false });
    for (const player of players) {
      assert.equal((await sim.syncCharacter(player)).status, 201, "character sync");
      assert.ok([200, 201].includes((await sim.uploadScan(player, { price: 30 + index })).status), "addon scans ingested");
    }
    a.fail("batches", index % 2 ? "corrupt" : "timeout", 1);
    await sim.seal();
    await sim.replicate();
    sim.advance(HOUR);
    await sim.replicate();
    await sim.control();
    await sim.check(`day ${index}`);
  }
  assert.ok(sim.db((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_batches WHERE source_type = 'addon_scan'").get().n) > 0, "addon scans are archived too");
  assert.ok(sim.prunedRows > 0);
  const research = await sim.syncCharacter({ name: "edge-a", token: a.token, uploads: 0 });
  assert.equal(research.status, 201, "a research device's own telemetry works too");
  for (const player of players) {
    const headers = { Authorization: `Bearer ${player.token}` };
    for (const [route, method, body] of [["heartbeat", "POST", { protocol: PROTOCOL }], ["leases", "POST", {}], ["acks", "POST", { acks: [] }], ["status", "GET"],
      [`manifest?dataset=ah-hourly&market=${encodeURIComponent(API.marketKey)}&source=official_api`, "GET"], ["attestations", "POST", { records: [] }], [`batches/b2_${"a".repeat(40)}`, "GET"]]) {
      const answer = await sim.request(`/api/bridge/archive/v2/${route}`, { method, body, headers });
      assert.deepEqual([answer.status, answer.json?.error], [403, "replica_not_authorized"], route);
    }
    sim.advance(MINUTE);
  }
  assert.equal(b.halted, null);
  await sim.check("done");
}));
