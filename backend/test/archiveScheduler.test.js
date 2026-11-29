// Archive scheduler (feat/archive-scheduler): availability, lease priority,
// stagger, expiry, backoff and disk pressure, with simulated clocks.
import assert from "node:assert/strict";
import test from "node:test";
import { closeGuildDatabase, withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { recordMarketSnapshotInDatabase } from "../src/Market/marketRepository.js";
import { LIMITS, isBatchId } from "../src/Archive/protocol.js";
import {
  acknowledgeBatchInDatabase,
  listOutstandingBatchesInDatabase,
  readBatchHeaderInDatabase,
  registerReplicaInDatabase,
  revokeReplicaInDatabase,
  sealArchiveBatchesInDatabase,
} from "../src/Archive/ledger.js";
import {
  SCHEDULER_DEFAULTS,
  backoffSeconds,
  heartbeatInDatabase,
  leaseBatchesInDatabase,
  leaseHeldInDatabase,
  releaseLeaseInDatabase,
  replicaAvailabilityInDatabase,
  replicaSchedulerStatusInDatabase,
  requestLeasesInDatabase,
  sweepArchiveLeasesInDatabase,
} from "../src/Archive/scheduler.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

const T = 1794300000;
const HOUR = 3600;
const market = (n) => ({ marketKey: `api:us:house-${n}`, kind: "api_house", region: "us", houseId: n, faction: "alliance", name: `API ${n}` });
const item = (itemId, price) => ({ itemKey: `i:${itemId}`, itemId, minUnitBuyout: price, typicalUnitBuyout: price, maxUnitBuyout: price, quantity: 2, listings: 1 });
const snapshot = (at, price, m = market(113)) => withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, {
  market: m, sourceType: "official_api", sourceId: `api-${m.houseId}-${at}`, coverage: "full", scope: "api:auctions", observedAt: at, now: at,
  items: [item(1, price), item(2, price * 2)],
}));
const seal = (now) => withGuildTransaction((db) => sealArchiveBatchesInDatabase(db, { now, maxBatches: 200 }));

function replicas(ids, { required = true } = {}) {
  return withGuildTransaction((db) => ids.map((id) => {
    db.prepare(`INSERT INTO guildweaver_devices (id, member_id, name, token_hash, created_at, last_seen_at) VALUES (?, 'e2e-commander', ?, ?, '2026-11-01', '2026-11-01')`)
      .run(id, id, "hash-" + id);
    return registerReplicaInDatabase(db, { deviceId: id, label: id, required, grantedBy: "e2e-commander", now: T });
  }));
}

const beat = (r, now, freeBytes = 1e12) => withGuildTransaction((db) => heartbeatInDatabase(db, { replicaId: r.replicaId, now, freeBytes, archiveBytes: 0 }));
const poll = (r, now, options = {}) => withGuildTransaction((db) => requestLeasesInDatabase(db, { replicaId: r.replicaId, now, random: () => 0.5, ...options }));
const lease = (r, now, options = {}) => poll(r, now, options).leases;
// What POST /v2/acks does: the ledger receipt, then the scheduler hook.
const ack = (r, l, now, leaseId = l.leaseId ?? null) => withGuildTransaction((db) => {
  const result = acknowledgeBatchInDatabase(db, { replicaId: r.replicaId, batchId: l.batchId, sha256: l.sha256, recordCount: l.recordCount, now });
  if (!result.error) releaseLeaseInDatabase(db, { replicaId: r.replicaId, batchId: l.batchId, leaseId, status: result.status, now });
  return result;
});
const outstanding = (r) => withGuildDatabase((db) => listOutstandingBatchesInDatabase(db, { replicaId: r.replicaId, limit: 500 }).batches);
const leaseRows = (r) => withGuildDatabase((db) => db.prepare("SELECT * FROM archive_leases WHERE replica_id = ? ORDER BY batch_no").all(r.replicaId));
const state = (r) => withGuildDatabase((db) => db.prepare("SELECT * FROM archive_replica_state WHERE replica_id = ?").get(r.replicaId));
const batchNo = (batchId) => withGuildDatabase((db) => readBatchHeaderInDatabase(db, batchId).batchNo);

// Several partitions (markets), each with `rounds` chained batches.
function history({ markets = 3, rounds = 3, start = T } = {}) {
  let at = start;
  for (let round = 0; round < rounds; round += 1) {
    for (let m = 0; m < markets; m += 1) snapshot(at + m, 100 + round * 10 + m, market(200 + m));
    seal(at + 10);
    at += HOUR;
  }
  return withGuildDatabase((db) => db.prepare("SELECT batch_id FROM archive_batches ORDER BY batch_no").all().map((row) => row.batch_id));
}

// Every lease of a run must keep each partition in sequence order.
function assertPartitionOrder(leases) {
  const last = new Map();
  for (const l of leases) {
    const key = l.dataset + "/" + l.partition.source + "/" + l.partition.market;
    const previous = last.get(key);
    if (previous === undefined) assert.ok(l.sequence === 1 || l.prevBatchId !== null);
    else assert.equal(l.sequence, previous + 1, key + " leased out of sequence order");
    last.set(key, l.sequence);
  }
}

test("lease shape matches the bridge's validation; max and the live budget are respected", () => withHttpApp(async () => {
  const [a] = replicas(["dev-a"]);
  history({ markets: 3, rounds: 2 });
  beat(a, T);
  assert.equal(lease(a, T, { max: 1 }).length, 1);
  const rest = lease(a, T + 1);
  assert.equal(rest.length, LIMITS.maxLeasesPerRequest - 1, "the budget counts the live lease");
  assert.deepEqual(poll(a, T + 2), { leases: [], pollAfterSeconds: SCHEDULER_DEFAULTS.pollBusySeconds });
  for (const l of [...leaseRows(a)].map((row) => row.lease_id)) assert.ok(typeof l === "string" && l.length <= 128);
  for (const l of rest) {
    assert.ok(isBatchId(l.batchId));
    assert.match(l.sha256, /^[a-f0-9]{64}$/);
    assert.ok(l.recordCount >= 0 && l.recordCount <= LIMITS.maxRecordsPerBatch);
    assert.ok(l.bytes >= 1 && l.bytes <= LIMITS.maxBatchCompressedBytes);
    assert.ok(typeof l.dataset === "string" && typeof l.partition.market === "string" && typeof l.partition.source === "string");
    assert.equal(l.prevBatchId === null, l.sequence === 1);
    assert.equal(l.expiresAt, T + 1 + LIMITS.leaseSeconds);
    assert.deepEqual(Object.keys(l).sort(), ["batchId", "bytes", "dataset", "expiresAt", "leaseId", "partition", "prevBatchId", "recordCount", "sequence", "sha256"]);
  }
  assert.ok(withGuildDatabase((db) => leaseHeldInDatabase(db, { replicaId: a.replicaId, batchId: rest[0].batchId, now: T + 2 })));
}));

test("both online: transfers are staggered and both replicas finish without waiting on each other", () => withHttpApp(async () => {
  const [a, b] = replicas(["dev-a", "dev-b"]);
  const all = history({ markets: 3, rounds: 3 });
  let now = T + 3 * HOUR;
  beat(a, now);
  beat(b, now);
  const firstA = lease(a, now);
  const firstB = lease(b, now);
  assert.ok(firstA.length > 0 && firstB.length > 0);
  assert.notEqual(firstA[0].batchId, firstB[0].batchId, "they start on different batches");
  const freshB = firstB.filter((l) => !firstA.some((x) => x.batchId === l.batchId));
  assert.ok(freshB.length > 0, "B got work A is not already transferring");
  const seen = { a: [...firstA], b: [...firstB] };
  for (const l of firstA) ack(a, l, now + 1);
  for (const l of firstB) ack(b, l, now + 1);
  for (let round = 0; round < 20 && (outstanding(a).length || outstanding(b).length); round += 1) {
    now += 30;
    for (const [name, r] of [["a", a], ["b", b]]) {
      const leases = lease(r, now);
      assert.ok(leases.length <= LIMITS.maxLeasesPerRequest);
      seen[name].push(...leases);
      for (const l of leases) ack(r, l, now + 1);
    }
  }
  assert.equal(outstanding(a).length, 0);
  assert.equal(outstanding(b).length, 0);
  assert.equal(new Set(seen.a.map((l) => l.batchId)).size, all.length);
  assert.equal(new Set(seen.b.map((l) => l.batchId)).size, all.length);
  assertPartitionOrder(seen.a);
  assertPartitionOrder(seen.b);
}));

test("one replica offline: the other completes everything; the absent one keeps every obligation", () => withHttpApp(async () => {
  const [a, b] = replicas(["dev-a", "dev-b"]);
  const all = history({ markets: 2, rounds: 3 });
  beat(b, T);
  let now = T + 3 * HOUR;
  const availability = withGuildDatabase((db) => replicaAvailabilityInDatabase(db, now));
  assert.equal(availability.find((r) => r.replicaId === b.replicaId).online, false);
  assert.equal(availability.find((r) => r.replicaId === a.replicaId).online, false, "never seen: offline");
  for (let round = 0; round < 10 && outstanding(a).length; round += 1) {
    beat(a, now);
    const leases = lease(a, now);
    assert.ok(leases.length > 0, "an online replica is never starved by an offline one");
    for (const l of leases) ack(a, l, now + 1);
    now += 60;
  }
  assert.equal(outstanding(a).length, 0);
  assert.equal(outstanding(b).length, all.length, "nothing is dropped while B is away");
  assert.equal(withGuildDatabase((db) => replicaAvailabilityInDatabase(db, now)).find((r) => r.replicaId === a.replicaId).online, true);
}));

test("both offline: leases expire, nothing is lost, and work is offered again without penalty", () => withHttpApp(async () => {
  const [a, b] = replicas(["dev-a", "dev-b"]);
  const all = history({ markets: 1, rounds: 2 });
  beat(a, T + HOUR);
  beat(b, T + HOUR);
  const la = lease(a, T + HOUR);
  const lb = lease(b, T + HOUR);
  assert.ok(la.length && lb.length);
  const later = T + 30 * HOUR;
  assert.ok(withGuildDatabase((db) => replicaAvailabilityInDatabase(db, later)).every((r) => !r.online && r.liveLeases === 0));
  assert.equal(withGuildDatabase((db) => leaseHeldInDatabase(db, { replicaId: a.replicaId, batchId: la[0].batchId, now: later })), false);
  // A sweep (from any request) reclaims them; nobody was in contact after the grant, so nobody failed.
  const swept = withGuildTransaction((db) => sweepArchiveLeasesInDatabase(db, { now: later }));
  assert.equal(swept.reclaimed, la.length + lb.length);
  assert.equal(swept.failures, 0);
  assert.equal(outstanding(a).length, all.length);
  assert.equal(outstanding(b).length, all.length);
  beat(a, later);
  const again = lease(a, later);
  assert.equal(again[0].batchId, la[0].batchId, "oldest first again");
  assert.notEqual(again[0].leaseId, la[0].leaseId);
  assert.equal(leaseRows(a).find((row) => row.batch_id === la[0].batchId).attempt, 2);
  assert.equal(state(a).consecutive_failures, 0);
}));

test("reconnect after a long absence: oldest first, partitions in sequence order, bounded per request", () => withHttpApp(async () => {
  const [a, b] = replicas(["dev-a", "dev-b"]);
  const all = history({ markets: 3, rounds: 4 });
  let now = T + 4 * HOUR;
  for (const id of all) {
    const header = withGuildDatabase((db) => readBatchHeaderInDatabase(db, id));
    ack(a, header, now);
  }
  now += 7 * 24 * HOUR;
  beat(b, now);
  const leased = [];
  let requests = 0;
  // A tiny scan window: the cursor has to carry the catch-up across requests.
  while (outstanding(b).length && requests < 50) {
    requests += 1;
    const leases = lease(b, now, { scanLimit: 3 });
    assert.ok(leases.length <= LIMITS.maxLeasesPerRequest);
    leased.push(...leases);
    for (const l of leases) ack(b, l, now + 1);
    now += 5;
  }
  assert.equal(outstanding(b).length, 0);
  assert.equal(leased.length, all.length, "every batch exactly once");
  assert.ok(requests >= Math.ceil(all.length / LIMITS.maxLeasesPerRequest));
  const numbers = leased.map((l) => batchNo(l.batchId));
  assert.deepEqual(numbers, [...numbers].sort((x, y) => x - y), "oldest first");
  assertPartitionOrder(leased);
  assert.deepEqual(lease(b, now, { scanLimit: 3 }), []);
  assert.equal(state(b).scan_after_batch_no, batchNo(all.at(-1)), "the cursor moved past every received batch");
}));

test("interrupted transfer: an expired lease is re-offered after a short backoff with a new lease id", () => withHttpApp(async () => {
  const [a] = replicas(["dev-a"]);
  history({ markets: 1, rounds: 1 });
  beat(a, T + HOUR);
  const [first] = lease(a, T + HOUR, { max: 1 });
  beat(a, T + HOUR + 120); // still there, download never finishes
  const expiry = first.expiresAt;
  const blocked = poll(a, expiry + 1, { max: 1 });
  assert.deepEqual(blocked.leases, []);
  assert.equal(state(a).consecutive_failures, 1);
  assert.equal(state(a).backoff_until, expiry + 2, "2^1 s × 1.0 after the expiry");
  assert.equal(blocked.pollAfterSeconds, 1);
  const [retry] = lease(a, expiry + 2, { max: 1 });
  assert.equal(retry.batchId, first.batchId);
  assert.notEqual(retry.leaseId, first.leaseId);
  assert.equal(leaseRows(a)[0].attempt, 2);
  assert.equal(ack(a, retry, expiry + 3).status, "recorded");
  assert.equal(state(a).consecutive_failures, 0, "success resets the streak");
  assert.equal(state(a).backoff_until, null);
}));

test("duplicate, lost and late acks are idempotent: lease released once, no double credit", () => withHttpApp(async () => {
  const [a] = replicas(["dev-a"]);
  history({ markets: 1, rounds: 1 });
  beat(a, T + HOUR, 10_000_000_000);
  const leases = lease(a, T + HOUR, { max: 2 });
  const [l] = leases;
  assert.equal(ack(a, l, T + HOUR + 1).status, "recorded");
  const free = state(a).free_bytes;
  assert.equal(free, 10_000_000_000 - l.bytes, "a recorded ack uses the replica's reported space");
  assert.equal(ack(a, l, T + HOUR + 2).status, "duplicate", "the response was lost; the bridge acks again");
  assert.equal(ack(a, l, T + HOUR + 3, null).status, "duplicate");
  assert.equal(state(a).free_bytes, free, "duplicates change nothing");
  assert.equal(leaseRows(a).filter((row) => row.batch_id === l.batchId).length, 0);
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_receipts WHERE batch_id = ?").get(l.batchId).n), 1);
  // A late ack (lease expired) is accepted and releases the lease; it is no failure.
  const late = leases[1];
  beat(a, T + HOUR + 60, 10_000_000_000);
  assert.equal(ack(a, late, late.expiresAt + 100).status, "recorded");
  withGuildTransaction((db) => sweepArchiveLeasesInDatabase(db, { now: late.expiresAt + 200 }));
  assert.equal(state(a).consecutive_failures, 0);
  assert.ok(!leaseRows(a).some((row) => row.batch_id === late.batchId));
  // Not leased again.
  assert.ok(!lease(a, late.expiresAt + 300).some((x) => x.batchId === l.batchId || x.batchId === late.batchId));
}));

test("restart: leases, availability and backoff survive reopening the database", () => withHttpApp(async () => {
  const [a, b] = replicas(["dev-a", "dev-b"]);
  history({ markets: 2, rounds: 1 });
  const now = T + HOUR;
  beat(b, now);
  const [lb] = lease(b, now, { max: 1 });
  beat(b, now + 60);
  poll(b, lb.expiresAt + 1); // B was there and did not finish: it fails once and backs off
  const backoff = state(b).backoff_until;
  assert.ok(backoff > lb.expiresAt);
  const at = lb.expiresAt + 2;
  beat(a, at);
  const leases = lease(a, at);
  assert.ok(leases.length > 0);
  closeGuildDatabase();
  assert.ok(withGuildDatabase((db) => leaseHeldInDatabase(db, { replicaId: a.replicaId, batchId: leases[0].batchId, now: at + 5 })));
  const availability = withGuildDatabase((db) => replicaAvailabilityInDatabase(db, at + 5));
  assert.equal(availability.find((r) => r.replicaId === a.replicaId).online, true);
  assert.equal(availability.find((r) => r.replicaId === a.replicaId).liveLeases, leases.length);
  assert.equal(state(b).backoff_until, backoff);
  assert.equal(state(b).consecutive_failures, 1);
  assert.deepEqual(lease(a, at + 5).filter((l) => leases.some((x) => x.batchId === l.batchId)), [], "no second live lease of the same batch");
}));

test("repeated failures: backoff grows exponentially, jitter stays within 0.5-1.5, capped at an hour, reset by success", () => withHttpApp(async () => {
  for (let n = 1; n <= 14; n += 1) {
    const base = Math.min(2 ** n, 3600);
    assert.equal(backoffSeconds(n, () => 0.5), base);
    assert.ok(backoffSeconds(n, () => 0) >= Math.max(1, base * 0.5) && backoffSeconds(n, () => 0) <= Math.ceil(base * 0.5));
    assert.ok(backoffSeconds(n, () => 0.999999) <= Math.ceil(base * 1.5));
  }
  assert.equal(backoffSeconds(40, () => 0.5), 3600);
  const [a, b] = replicas(["dev-a", "dev-b"]);
  history({ markets: 1, rounds: 1 });
  let now = T + HOUR;
  const delays = [];
  for (let n = 1; n <= 5; n += 1) {
    beat(a, now);
    const result = poll(a, now, { max: 1 });
    assert.equal(result.leases.length, 1, "offered again once the backoff has passed");
    beat(a, now + 10);
    const expiry = result.leases[0].expiresAt;
    poll(a, expiry + 1, { max: 1 });
    const s = state(a);
    assert.equal(s.consecutive_failures, n);
    delays.push(s.backoff_until - expiry);
    now = s.backoff_until;
  }
  assert.deepEqual(delays, [2, 4, 8, 16, 32]);
  // B is unaffected by A's backoff.
  beat(b, now - 20);
  assert.ok(lease(b, now - 20).length > 0);
  assert.equal(state(b).consecutive_failures, 0);
  beat(a, now);
  const [l] = lease(a, now, { max: 1 });
  ack(a, l, now + 1);
  assert.equal(state(a).consecutive_failures, 0);
}));

test("a slow replica never starves a fast one", () => withHttpApp(async () => {
  const [slow, fast] = replicas(["dev-slow", "dev-fast"]);
  const all = history({ markets: 3, rounds: 3 });
  let now = T + 3 * HOUR;
  beat(slow, now);
  const held = lease(slow, now);
  assert.equal(held.length, LIMITS.maxLeasesPerRequest);
  for (let round = 0; round < 20 && outstanding(fast).length; round += 1) {
    beat(slow, now); // online, holding its leases, never finishing
    beat(fast, now);
    const leases = lease(fast, now);
    assert.ok(leases.length > 0, "round " + round);
    for (const l of leases) ack(fast, l, now + 1);
    now += 20;
  }
  assert.equal(outstanding(fast).length, 0);
  assert.equal(outstanding(slow).length, all.length);
}));

test("priority: quorum-completing batches, then old unheld evidence, then catch-up, then recent data", () => withHttpApp(async () => {
  // Three required replicas so "held by some, not completed by B" exists.
  const [a, b, c] = replicas(["dev-a", "dev-b", "dev-c"]);
  const now = T + 10 * HOUR;
  const group = (n, sealAt) => {
    snapshot(T + n, 100 + n, market(300 + n));
    return seal(sealAt);
  };
  const catchUp = group(1, now - 5 * HOUR); // held by A only: B does not complete it
  const oldUnheld = group(2, now - 4 * HOUR);
  const completes = group(3, now - 3 * HOUR); // held by A and C: B completes it
  const recent = group(4, now - 60);
  for (const h of catchUp) ack(a, h, now - HOUR);
  for (const h of completes) { ack(a, h, now - HOUR); ack(c, h, now - HOUR); }
  beat(b, now);
  const order = [];
  for (let round = 0; round < 10 && outstanding(b).length; round += 1) {
    const leases = lease(b, now + round);
    order.push(...leases.map((l) => l.batchId));
    for (const l of leases) ack(b, l, now + round);
  }
  const ids = (headers) => headers.map((h) => h.batchId);
  assert.deepEqual(order, [...ids(completes), ...ids(oldUnheld), ...ids(catchUp), ...ids(recent)]);
}));

test("disk pressure: a replica gets no lease larger than the space it reported", () => withHttpApp(async () => {
  const [a] = replicas(["dev-a"]);
  history({ markets: 1, rounds: 1 });
  const sizes = withGuildDatabase((db) => db.prepare("SELECT bytes FROM archive_batches ORDER BY bytes").all().map((row) => row.bytes));
  const reserve = 1000;
  beat(a, T + HOUR, 0);
  assert.deepEqual(poll(a, T + HOUR, { freeReserveBytes: reserve }), { leases: [], pollAfterSeconds: SCHEDULER_DEFAULTS.pollBusySeconds });
  beat(a, T + HOUR + 1, reserve + sizes[0]);
  const fits = lease(a, T + HOUR + 1, { freeReserveBytes: reserve });
  assert.equal(fits.length, 1);
  assert.equal(fits[0].bytes, sizes[0]);
  beat(a, T + HOUR + 2, 1e12);
  assert.equal(lease(a, T + HOUR + 2, { freeReserveBytes: reserve }).length, sizes.length - 1);
}));

test("revoked replica: no leases, its leases are dropped, the other replica is unaffected", () => withHttpApp(async () => {
  const [a, b] = replicas(["dev-a", "dev-b"]);
  history({ markets: 1, rounds: 1 });
  beat(a, T + HOUR);
  beat(b, T + HOUR);
  assert.ok(lease(a, T + HOUR).length > 0);
  withGuildTransaction((db) => revokeReplicaInDatabase(db, a.replicaId, { now: T + HOUR + 1 }));
  // Swept by any other request.
  assert.ok(lease(b, T + HOUR + 2).length > 0);
  assert.equal(leaseRows(a).length, 0);
  assert.deepEqual(poll(a, T + HOUR + 3).error, "replica_revoked");
  assert.equal(beat(a, T + HOUR + 3).error, "replica_revoked");
  assert.ok(!withGuildDatabase((db) => replicaAvailabilityInDatabase(db, T + HOUR + 3)).some((r) => r.replicaId === a.replicaId));
  const status = withGuildDatabase((db) => replicaSchedulerStatusInDatabase(db, { replicaId: b.replicaId, now: T + HOUR + 3 }));
  assert.equal(status.availability.online, true);
  assert.ok(status.scheduler.liveLeases > 0);
}));
