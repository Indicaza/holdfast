// Archive lifecycle: availability, transfer interruptions, duplicates,
// revisions and pruning, simulated over days and weeks on the real HTTP app
// with two research edge devices (testSupport/archiveLifecycleHarness.js).
// Every step ends with sim.check() (invariants 2, 3, 5, 6); every prune is
// checked by sim.control() (invariant 1); invariant 4 (an available replica
// keeps making progress) is asserted where a replica is away.
import assert from "node:assert/strict";
import test from "node:test";
import { DAY, HOUR, withArchiveLifecycle } from "../testSupport/archiveLifecycleHarness.js";

async function twoDevices(sim) {
  const a = await sim.researchDevice("edge-a");
  const b = await sim.researchDevice("edge-b");
  return [a, b];
}

// Ingest `days` of six-hourly snapshots, sealing and checking once a day.
async function days(sim, count, { each = async () => {} } = {}) {
  for (let day = 0; day < count; day += 1) {
    await sim.ingestFor(DAY);
    await sim.seal();
    await each(day);
    await sim.check(`day ${day}`);
  }
}

test("both online: both replicas receive every batch, protected history is pruned, nothing else", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  await days(sim, 4, { each: async () => { await sim.replicate(); await sim.control(); } });
  assert.equal(sim.outstandingOf(a), 0);
  assert.equal(sim.outstandingOf(b), 0);
  assert.equal(sim.backlog().unsealedTotal, 0, "the backlog is sealed");
  assert.ok(sim.prunedRows > 0, "rows past retention and held by both replicas were pruned");
  assert.equal(sim.gate().state, "normal");
  // Payloads both replicas hold are dropped after the grace period.
  sim.advance(2 * DAY);
  await sim.seal();
  const kept = sim.db((db) => db.prepare(`SELECT COUNT(*) AS n FROM archive_batches b JOIN archive_batch_payloads p ON p.batch_no = b.batch_no
    WHERE b.replicated_at IS NOT NULL AND b.replicated_at <= ?`).get(sim.now() - DAY).n);
  assert.equal(kept, 0, "INVARIANT 5: payloads both replicas hold are not kept past the grace period");
  await sim.check("end");
}));

test("either replica offline: the other keeps progressing, nothing is pruned, the absent one catches up", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  for (const [away, present] of [[b, a], [a, b]]) {
    away.online = false;
    const firstAbsence = away === b;
    await days(sim, 3, { each: async () => {
      const before = sim.receiptsOf(present);
      await sim.replicate();
      assert.ok(sim.receiptsOf(present) > before, `INVARIANT 4: ${present.name} keeps making progress while ${away.name} is away`);
      assert.equal(sim.outstandingOf(present), 0);
      // Rows both held before the absence may go (invariant 1 checks each);
      // nothing written since is held by two replicas.
      const tick = await sim.control();
      if (firstAbsence) assert.equal(tick.removed.length, 0, "one replica is not a quorum: nothing pruned");
    } });
    assert.ok(sim.outstandingOf(away) > 0, "the absent replica keeps its obligations");
    away.online = true;
    await sim.replicate();
    assert.equal(sim.outstandingOf(away), 0, "caught up");
    await sim.control();
    await sim.check("caught up");
  }
  assert.ok(sim.prunedRows > 0, "pruned once both hold the history");
}));

test("both offline: backlog grows, ingestion pauses, nothing unprotected is pruned; both return and it resumes", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  const player = await sim.ordinaryDevice("player");
  await days(sim, 1, { each: async () => { await sim.replicate(); await sim.control(); } });
  a.online = false;
  b.online = false;
  await days(sim, 3, { each: async () => {
    await sim.control(); // invariant 1: only rows both held before they left may go
    assert.equal((await sim.syncCharacter(player)).status, 201, "INVARIANT 6: telemetry keeps working");
  } });
  assert.deepEqual([sim.gate().state, sim.gate().reason], ["paused", "archive_backlog_replicas_away"]);
  const refused = await sim.uploadScan(player);
  assert.deepEqual([refused.status, refused.json.error], [503, "auction_ingestion_paused"], "addon scans refused while paused");
  assert.equal((await sim.syncCharacter(player)).status, 201, "character sync is never paused");
  a.online = true;
  b.online = true;
  await sim.replicate();
  await sim.seal();
  await sim.replicate();
  // Relaxed one level per cooldown, only once the backlog stays drained.
  for (let tick = 0; tick < 8 && sim.gate().state !== "normal"; tick += 1) {
    sim.advance(1000);
    await sim.seal();
    await sim.replicate();
    await sim.control();
    await sim.check(`recovery ${tick}`);
  }
  assert.equal(sim.gate().state, "normal", "automatic recovery once replicas drain the backlog");
  assert.ok([200, 201].includes((await sim.uploadScan(player)).status), "addon scans accepted again");
}, { controllerConfig: { backlogThrottleEnterBytes: 600, backlogThrottleExitBytes: 300, backlogPauseEnterBytes: 1000, backlogPauseExitBytes: 500 } }));

test("a replica returning after 21 days catches up oldest first, in sequence, with bounded work per pass", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  b.online = false;
  await days(sim, 21, { each: async () => { await sim.replicate(); await sim.control(); } });
  assert.equal(sim.prunedRows, 0);
  const owed = sim.outstandingOf(b);
  assert.ok(owed > 40, `three weeks of batches are owed (${owed})`);
  b.online = true;
  let passes = 0;
  while (sim.outstandingOf(b) > 0 && passes < 40) {
    const report = await sim.pass(b, { maxBatches: 8 });
    passes += 1;
    assert.ok(report.stored + report.gapFilled <= 8, "INVARIANT 5: bounded work per pass");
    assert.equal(report.skipped.length, 0, JSON.stringify(report.skipped));
    await sim.check(`catch-up pass ${passes}`);
  }
  assert.equal(sim.outstandingOf(b), 0, "caught up");
  assert.ok(passes >= Math.ceil(owed / 8), "the catch-up was spread over passes");
  assert.equal(b.store.size, a.store.size);
  await sim.control();
  assert.ok(sim.prunedRows > 0);
}));

test("shutdown during transfer: the lease expires and the work is offered again; nothing is credited meanwhile", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  await sim.ingestFor(DAY);
  await sim.seal();
  for (const crashAt of ["after-leases", "before-download", "after-download"]) {
    const crashed = await sim.pass(a, { crashAt });
    assert.equal(crashed.status, "crashed");
    assert.ok(sim.liveLeases(a) > 0, `${crashAt}: the leases are still held`);
    assert.equal(sim.receiptsOf(a), 0, "nothing acknowledged");
    await sim.check(crashAt);
    a.crash();
    sim.advance(700);
    // B is not held up by A's stale leases.
    await sim.pass(b);
  }
  assert.equal(sim.outstandingOf(b), 0, "INVARIANT 4: B finished while A kept crashing");
  // A was in contact after its leases were granted: a short backoff, then the same batches again.
  sim.advance(2 * HOUR);
  await sim.replicate();
  assert.equal(sim.outstandingOf(a), 0, "the expired work was offered again and completed");
  await sim.check("done");
}));

test("shutdown after local persist but before ack: re-acked from disk, never downloaded twice, credited once", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a] = await twoDevices(sim);
  await sim.ingestFor(DAY);
  await sim.seal();
  const crashed = await sim.pass(a, { crashAt: "after-persist" });
  assert.equal(crashed.status, "crashed");
  assert.ok(a.store.size > 0 && a.pendingAcks.length === a.store.size, "stored, acks pending");
  assert.equal(sim.receiptsOf(a), 0);
  await sim.check("crashed");
  a.crash();
  sim.advance(HOUR); // leases expired meanwhile
  const resumed = await sim.pass(a);
  assert.equal(resumed.acked, a.store.size, "pending acks sent on restart");
  assert.equal(resumed.stored, 0, "nothing downloaded again");
  assert.ok([...a.downloads.values()].every((count) => count === 1), "each batch fetched exactly once");
  assert.equal(sim.receiptsOf(a), a.store.size);
  const credited = sim.db((db) => db.prepare("SELECT SUM(credited) AS n, SUM(record_count) AS records FROM archive_receipts WHERE replica_id = ?").get(a.replicaId));
  assert.ok(credited.n <= credited.records, "never more credit than records");
  await sim.check("resumed");
}));

test("corrupted and truncated batches are rejected by the device, never acked; the server is unaffected", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  await sim.ingestFor(DAY);
  await sim.seal();
  const before = sim.db((db) => db.prepare("SELECT batch_id, sha256 FROM archive_batches ORDER BY batch_no").all());
  a.fail("batches", "corrupt", 1).fail("batches", "truncate", 1);
  const report = await sim.pass(a, { maxBatches: 2, max: 2 });
  assert.deepEqual(report.skipped.map((entry) => entry.code), ["checksum_mismatch", "checksum_mismatch"]);
  assert.equal(a.store.size, 0, "nothing stored");
  assert.equal(sim.receiptsOf(a), 0, "nothing acknowledged");
  await sim.check("rejected");
  // The same batches are intact on the server: B verifies them.
  await sim.replicate();
  assert.equal(sim.outstandingOf(b), 0);
  assert.deepEqual(sim.db((db) => db.prepare("SELECT batch_id, sha256 FROM archive_batches ORDER BY batch_no").all()).slice(0, before.length), before, "stored batches never change");
  sim.advance(2 * HOUR);
  await sim.replicate();
  assert.equal(sim.outstandingOf(a), 0, "A completes after its leases expire");
  await sim.check("done");
}));

test("duplicate transfer, duplicate ack and lost ack response: one copy, one receipt, no double credit, no re-download", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  await sim.ingestFor(DAY);
  await sim.seal();
  // A lease request delivered twice: the second answer is empty (the first
  // used the lease budget), so nothing is offered twice; the first leases expire.
  a.fail("leases", "duplicate", 1);
  const doubled = await sim.pass(a);
  assert.equal(doubled.leases, 0);
  assert.ok(sim.liveLeases(a) > 0 && sim.liveLeases(a) <= 4);
  await sim.check("duplicate lease request");
  sim.advance(700);
  a.fail("batches", "duplicate", 2).fail("acks", "duplicate", 1);
  const first = await sim.pass(a);
  assert.ok(first.stored > 0, JSON.stringify(first));
  assert.ok(first.duplicateAcks > 0, "the repeated ack is answered as a duplicate");
  await sim.check("duplicates");
  b.fail("acks", "drop", 1);
  const lost = await sim.pass(b);
  assert.equal(lost.status, "retry");
  assert.ok(b.pendingAcks.length > 0, "the response was lost: the device still has its acks pending");
  assert.ok(sim.receiptsOf(b) > 0, "but the server committed them");
  const fetched = new Map(b.downloads);
  const again = await sim.pass(b);
  assert.ok(again.duplicateAcks > 0, "re-ack answered duplicate");
  for (const [batchId, count] of fetched) assert.equal(b.downloads.get(batchId), count, "no batch downloaded again after a lost ack response");
  await sim.replicate();
  await sim.check("done");
  for (const device of [a, b]) {
    const receipts = sim.db((db) => db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT batch_id) AS d FROM archive_receipts WHERE replica_id = ?").get(device.replicaId));
    assert.equal(receipts.n, receipts.d);
    assert.equal(receipts.n, device.store.size, "one receipt per stored batch");
  }
}));

test("late observations and roll-up finalization revise records; replicas receive the new revision before anything is pruned", (t) => withArchiveLifecycle(t, async (sim) => {
  await twoDevices(sim);
  await days(sim, 5, { each: async () => { await sim.replicate(); await sim.control(); } });
  sim.rollUp(); // open weeks: not final yet
  await sim.seal();
  await sim.replicate();
  const week = sim.db((db) => db.prepare("SELECT week, archive_rev, final FROM market_series_weekly WHERE item_key = 'i:1' ORDER BY week LIMIT 1").get());
  assert.equal(week.final, 0);
  await days(sim, 11, { each: async () => { await sim.replicate(); await sim.control(); } });
  // A late observation for an hour three days ago (within the 48 h raw window? no: a revision of an old hourly row).
  const oldHour = Math.floor((sim.now() - 3 * DAY) / HOUR) * HOUR;
  sim.ingest({ at: oldHour + 600, price: 77, sourceId: "late-retry", scope: "api:auctions:late" });
  const revised = sim.db((db) => db.prepare("SELECT COUNT(*) AS n FROM market_series_hourly WHERE archive_mask = 0 AND hour < ?").get(Math.floor((sim.now() - 2 * DAY) / HOUR)).n);
  assert.ok(revised > 0, "the late observation revised history past its retention");
  const tick = await sim.control();
  await sim.check("late");
  assert.ok(tick.removed.every((row) => row.mask !== 0));
  // Weeks become final: a roll-up revises the weekly rows.
  sim.rollUp();
  const finalized = sim.db((db) => db.prepare("SELECT archive_rev, final, archive_seq FROM market_series_weekly WHERE item_key = 'i:1' AND week = ?").get(week.week));
  assert.equal(finalized.final, 1);
  assert.ok(finalized.archive_rev > week.archive_rev && finalized.archive_seq !== null, "the finalized week is journaled as a new revision");
  await sim.seal();
  await sim.replicate();
  await sim.control();
  await sim.check("rolled up");
  assert.equal(sim.db((db) => db.prepare("SELECT COUNT(*) AS n FROM market_series_weekly WHERE archive_mask <> 3").get().n), 0, "both replicas hold every final week's current revision");
}));

test("concurrent ingestion between a seal's read and its clear stays pending and reaches the replicas later", (t) => withArchiveLifecycle(t, async (sim) => {
  const [a, b] = await twoDevices(sim);
  await sim.ingestFor(DAY);
  await sim.seal(); // activates the ledger and seals the backfill
  await sim.ingestFor(DAY);
  const { sealArchiveStepInDatabase } = await import("../src/Archive/ledger.js");
  let interleaved = 0;
  sim.tx((db) => sealArchiveStepInDatabase(db, { now: sim.now(), maxBatches: 50, afterRead: ({ dataset }) => {
    if (dataset !== "ah-hourly" || interleaved) return;
    interleaved += 1;
    sim.ingest({ price: 999, sourceId: "interleaved" });
  } }));
  assert.equal(interleaved, 1);
  assert.ok(sim.backlog().unsealedTotal > 0, "the interleaved write is still pending");
  await sim.replicate();
  await sim.check("first export");
  await sim.seal();
  assert.equal(sim.backlog().unsealedTotal, 0);
  await sim.replicate();
  assert.ok(a.holds(`ah-hourly/official_api/api:us:house-113`, `agg:i:1|${Math.floor(sim.now() / HOUR)}`,
    sim.db((db) => db.prepare("SELECT archive_rev FROM market_series_hourly WHERE item_key = 'i:1' AND hour = ?").get(Math.floor(sim.now() / HOUR)).archive_rev)),
    "the interleaved revision arrived in a later batch");
  assert.equal(sim.outstandingOf(b), 0);
  await sim.check("second export");
}));

test("a record modified between archival and pruning is kept until its new revision is replicated", (t) => withArchiveLifecycle(t, async (sim) => {
  await twoDevices(sim);
  await days(sim, 4, { each: async () => { await sim.replicate(); } });
  // An hourly row past its 48 h retention.
  const hour = sim.db((db) => db.prepare("SELECT hour FROM market_series_hourly WHERE item_key = 'i:1' AND hour < ? ORDER BY hour DESC LIMIT 1").get(Math.floor(sim.now() / HOUR) - 50).hour);
  const target = hour * HOUR;
  const row = () => sim.db((db) => db.prepare("SELECT archive_rev, archive_mask FROM market_series_hourly WHERE item_key = 'i:1' AND hour = ?").get(hour));
  assert.equal(row()?.archive_mask, 3, "archived by both");
  sim.ingest({ at: target + 60, price: 55, sourceId: "modified", scope: "api:auctions:fix" });
  assert.equal(row().archive_mask, 0, "the change took a new revision");
  const tick = await sim.control();
  assert.ok(tick.removed.length > 0, "other protected rows were pruned");
  assert.ok(row(), "the modified row was not pruned");
  await sim.seal();
  await sim.replicate();
  await sim.control();
  assert.equal(row(), undefined, "pruned once both replicas hold its new revision");
  await sim.check("done");
}));
