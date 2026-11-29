// Availability-aware archive scheduling of gw-archive/2
// (docs/ARCHIVE_PROTOCOL.md, "Scheduling"; tables in migration 28).
//
// Production never connects to a replica. A replica is online while it has
// made an authenticated heartbeat or lease poll within
// LIMITS.offlineAfterSeconds; everything else follows from what replicas ask
// for. A lease is a time-limited offer of one batch to one replica; the
// ledger serves and acknowledges batches with or without one, so the
// scheduler only decides what to offer next and in which order.
//
// Rules, per lease request of replica r (bounded: one index-driven,
// LIMITed window of stored batches plus at most a few hundred lease rows):
//
// - Obligations are stored batches lacking r's receipt. They are walked
//   from r's scan cursor (archive_replica_state.scan_after_batch_no): every
//   stored batch at or below it already has r's receipt, which stays true
//   because receipts are never withdrawn and new batches get higher numbers.
// - Within a partition only the oldest obligation (after any r already
//   holds a live lease on) is offered, and further ones follow it in
//   sequence order, so the replica's continuity checks pass.
// - Priority: 1. batches whose receipt from r completes the required quorum
//   (rows become prune-eligible); 2. evidence no required replica holds,
//   older than SCHEDULER_DEFAULTS.recentSeconds; 3. catch-up of anything
//   else some required replica already holds; 4. recent unheld evidence.
//   Oldest first (batch number) within a rank.
// - Stagger: a batch another replica holds a live lease on is offered to r
//   only when r has no live lease of its own (r never idles, but a busy r
//   does not duplicate in-flight work). Fresh batches an online peer also
//   still needs are split: r takes its fair share of them and leaves the
//   rest, so two replicas polling at once start on different batches.
//   Peers in backoff or with a full lease budget do not count.
// - At most LIMITS.maxLeasesPerRequest live leases per replica; at most one
//   live lease per (replica, batch); different replicas may hold the same
//   batch at once.
// - Expiry returns work: a lease past expires_at is not live; it is
//   reclaimed lazily (the replica's next poll) and by a bounded sweep run
//   on every lease request. A reclaimed lease is a failure when the replica
//   was in contact after the lease was granted (it was there and did not
//   finish); a replica that simply went away is not penalized. Failures
//   back off that replica only: min(2^n, 3600) s × (0.5–1.5) from the
//   expiry; any accepted ack resets it.
// - Disk: a replica that reports freeBytes gets no lease larger than
//   freeBytes − reserve − bytes of its live leases. Recorded acks lower the
//   reported free space until the next heartbeat.
import { randomUUID } from "node:crypto";
import { LIMITS, PROTOCOL } from "./protocol.js";
import { archiveProtectionInDatabase } from "./ledger.js";

export const SCHEDULER_DEFAULTS = Object.freeze({
  // Stored batches looked at per lease request.
  scanLimit: 1000,
  // Unheld evidence sealed within this window is "recent" (priority 4).
  recentSeconds: 3600,
  // Kept free on a replica's disk beyond the leased bytes.
  freeReserveBytes: 64 * 1024 * 1024,
  // Lease rows reclaimed or cleaned up per request by the sweep.
  sweepLimit: 64,
  maxBackoffSeconds: 3600,
  // Reclaimed lease rows (kept for their attempt count) are forgotten after this.
  attemptMemorySeconds: 86400,
  // Contact from other v2 requests is written at most this often.
  contactWriteSeconds: 30,
  pollMoreSeconds: 5,
  pollBusySeconds: 30,
  pollIdleSeconds: LIMITS.heartbeatSeconds,
});

const nowSeconds = () => Math.floor(Date.now() / 1000);

// Seconds to wait after the n-th consecutive failure: min(2^n, 3600) × (0.5–1.5).
export function backoffSeconds(failures, random = Math.random) {
  const n = Math.max(1, Math.floor(Number(failures) || 1));
  const base = Math.min(2 ** Math.min(n, 30), SCHEDULER_DEFAULTS.maxBackoffSeconds);
  const r = Math.min(Math.max(Number(random()) || 0, 0), 1);
  return Math.max(1, Math.ceil(base * (0.5 + r)));
}

export const isOnline = (state, now) => {
  const last = Math.max(state?.last_heartbeat_at ?? -Infinity, state?.last_poll_at ?? -Infinity);
  return Number.isFinite(last) && now - last <= LIMITS.offlineAfterSeconds;
};

function readReplica(db, replicaId) {
  return db.prepare("SELECT replica_id, slot, required, revoked_at, label FROM archive_replicas WHERE replica_id = ?").get(String(replicaId ?? "")) || null;
}

function ensureState(db, replicaId) {
  db.prepare("INSERT INTO archive_replica_state (replica_id) VALUES (?) ON CONFLICT (replica_id) DO NOTHING").run(replicaId);
}

function readState(db, replicaId) {
  return db.prepare("SELECT * FROM archive_replica_state WHERE replica_id = ?").get(replicaId) || null;
}

const denial = (replica) => (replica ? "replica_revoked" : "replica_not_authorized");

// Drops every lease of a replica (revocation). Bounded per call.
export function dropReplicaLeasesInDatabase(db, replicaId, { limit = 512 } = {}) {
  const result = db.prepare(`DELETE FROM archive_leases WHERE rowid IN (SELECT rowid FROM archive_leases INDEXED BY archive_leases_replica_idx
    WHERE replica_id = ? LIMIT ?)`).run(String(replicaId ?? ""), limit);
  return Number(result.changes);
}

// Drops the leases of every revoked replica of a device (route denial path).
export function dropRevokedDeviceLeasesInDatabase(db, deviceId) {
  let dropped = 0;
  for (const row of db.prepare("SELECT replica_id FROM archive_replicas WHERE device_id = ? AND revoked_at IS NOT NULL LIMIT 64").all(String(deviceId ?? ""))) {
    dropped += dropReplicaLeasesInDatabase(db, row.replica_id);
  }
  return dropped;
}

function validBytes(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Heartbeat: availability and the replica's disk figures.
export function heartbeatInDatabase(db, { replicaId, now = nowSeconds(), freeBytes, archiveBytes, bridgeVersion } = {}) {
  const replica = readReplica(db, replicaId);
  if (!replica || replica.revoked_at != null) {
    if (replica) dropReplicaLeasesInDatabase(db, replica.replica_id);
    return { error: denial(replica) };
  }
  ensureState(db, replica.replica_id);
  const free = validBytes(freeBytes);
  const archive = validBytes(archiveBytes);
  db.prepare(`UPDATE archive_replica_state SET last_heartbeat_at = ?, last_contact_at = MAX(COALESCE(last_contact_at, 0), ?),
      free_bytes = CASE WHEN ? THEN ? ELSE free_bytes END, archive_bytes = CASE WHEN ? THEN ? ELSE archive_bytes END,
      bridge_version = COALESCE(?, bridge_version)
    WHERE replica_id = ?`).run(now, now, free === null ? 0 : 1, free, archive === null ? 0 : 1, archive,
    typeof bridgeVersion === "string" && bridgeVersion ? bridgeVersion.slice(0, 64) : null, replica.replica_id);
  return { replicaId: replica.replica_id, serverTime: now, pollAfterSeconds: SCHEDULER_DEFAULTS.pollIdleSeconds, leaseSeconds: LIMITS.leaseSeconds };
}

// Contact from any authorized v2 request (ledger hook). Throttled writes.
// Availability itself counts heartbeats and lease polls only.
export function recordContactInDatabase(db, { replicaId, now = nowSeconds() }) {
  if (!replicaId) return;
  db.prepare(`INSERT INTO archive_replica_state (replica_id, last_contact_at) VALUES (?, ?)
    ON CONFLICT (replica_id) DO UPDATE SET last_contact_at = excluded.last_contact_at
    WHERE last_contact_at IS NULL OR last_contact_at < excluded.last_contact_at - ?`).run(replicaId, now, SCHEDULER_DEFAULTS.contactWriteSeconds);
}

export function leaseHeldInDatabase(db, { replicaId, batchId, now = nowSeconds() }) {
  return Boolean(db.prepare(`SELECT 1 FROM archive_leases WHERE replica_id = ? AND batch_id = ? AND reclaimed_at IS NULL AND expires_at > ?`)
    .get(String(replicaId ?? ""), String(batchId ?? ""), now));
}

// Ack hook (inside the ledger's ack transaction): the batch is received, so
// whatever lease the replica had on it is released, and the replica's
// failure streak ends. A duplicate ack changes no byte counts.
export function releaseLeaseInDatabase(db, { replicaId, batchId, status, now = nowSeconds() }) {
  if (!replicaId || !batchId) return { released: 0 };
  const released = Number(db.prepare("DELETE FROM archive_leases WHERE replica_id = ? AND batch_id = ?").run(replicaId, batchId).changes);
  ensureState(db, replicaId);
  let bytes = 0;
  if (status === "recorded") bytes = db.prepare("SELECT bytes FROM archive_batches WHERE batch_id = ?").get(batchId)?.bytes ?? 0;
  db.prepare(`UPDATE archive_replica_state SET consecutive_failures = 0, backoff_until = NULL, last_success_at = ?,
      free_bytes = CASE WHEN free_bytes IS NULL THEN NULL ELSE MAX(0, free_bytes - ?) END,
      archive_bytes = CASE WHEN archive_bytes IS NULL THEN NULL ELSE archive_bytes + ? END
    WHERE replica_id = ?`).run(now, bytes, bytes, replicaId);
  return { released };
}

// Reclaims expired leases: of one replica, or the oldest of all (sweep).
export function reclaimExpiredLeasesInDatabase(db, { now = nowSeconds(), replicaId = null, limit = SCHEDULER_DEFAULTS.sweepLimit, random = Math.random } = {}) {
  const rows = replicaId
    ? db.prepare(`SELECT rowid AS id, replica_id, batch_id, granted_at, expires_at FROM archive_leases INDEXED BY archive_leases_replica_idx
        WHERE replica_id = ? AND expires_at <= ? AND reclaimed_at IS NULL ORDER BY expires_at LIMIT ?`).all(replicaId, now, limit)
    : db.prepare(`SELECT rowid AS id, replica_id, batch_id, granted_at, expires_at FROM archive_leases INDEXED BY archive_leases_open_idx
        WHERE reclaimed_at IS NULL AND expires_at <= ? ORDER BY expires_at LIMIT ?`).all(now, limit);
  const result = { reclaimed: 0, released: 0, failures: 0 };
  if (rows.length === 0) return result;
  const hasReceipt = db.prepare("SELECT 1 FROM archive_receipts WHERE replica_id = ? AND batch_id = ?");
  const remove = db.prepare("DELETE FROM archive_leases WHERE rowid = ?");
  const reclaim = db.prepare("UPDATE archive_leases SET reclaimed_at = ? WHERE rowid = ?");
  for (const [id, leases] of Map.groupBy(rows, (row) => row.replica_id)) {
    const replica = readReplica(db, id);
    const state = readState(db, id);
    let failedAt = null;
    let expired = 0;
    for (const lease of leases) {
      // Received after all (an ack without the hook, or a lost response): no failure.
      if (!replica || replica.revoked_at != null || hasReceipt.get(id, lease.batch_id)) {
        remove.run(lease.id);
        result.released += 1;
        continue;
      }
      reclaim.run(now, lease.id);
      expired += 1;
      result.reclaimed += 1;
      if ((state?.last_contact_at ?? -Infinity) > lease.granted_at) failedAt = Math.max(failedAt ?? 0, lease.expires_at);
    }
    if (!replica || replica.revoked_at != null) continue;
    ensureState(db, id);
    if (expired) db.prepare("UPDATE archive_replica_state SET leases_expired = leases_expired + ? WHERE replica_id = ?").run(expired, id);
    if (failedAt !== null) {
      const failures = (state?.consecutive_failures ?? 0) + 1;
      const until = failedAt + backoffSeconds(failures, random);
      db.prepare(`UPDATE archive_replica_state SET consecutive_failures = ?, backoff_until = MAX(COALESCE(backoff_until, 0), ?), last_failure_at = ?
        WHERE replica_id = ?`).run(failures, until, failedAt, id);
      result.failures += 1;
    }
  }
  return result;
}

// Bounded housekeeping: reclaim expired leases of every replica, drop the
// leases of revoked replicas, and forget reclaimed rows whose batch was
// received or dropped, or whose attempt count is old.
export function sweepArchiveLeasesInDatabase(db, { now = nowSeconds(), limit = SCHEDULER_DEFAULTS.sweepLimit, random = Math.random } = {}) {
  const reclaimed = reclaimExpiredLeasesInDatabase(db, { now, limit, random });
  let removed = 0;
  for (const row of db.prepare("SELECT replica_id FROM archive_replicas WHERE revoked_at IS NOT NULL LIMIT 64").all()) {
    removed += dropReplicaLeasesInDatabase(db, row.replica_id, { limit });
  }
  const stale = db.prepare(`SELECT l.rowid AS id, l.reclaimed_at,
      EXISTS (SELECT 1 FROM archive_receipts r WHERE r.replica_id = l.replica_id AND r.batch_id = l.batch_id) AS received,
      (SELECT b.payload_dropped_at IS NULL FROM archive_batches b WHERE b.batch_id = l.batch_id) AS stored
    FROM archive_leases l INDEXED BY archive_leases_reclaimed_idx WHERE l.reclaimed_at IS NOT NULL ORDER BY l.reclaimed_at LIMIT ?`).all(limit);
  const remove = db.prepare("DELETE FROM archive_leases WHERE rowid = ?");
  for (const row of stale) {
    if (row.received || row.stored !== 1 || row.reclaimed_at < now - SCHEDULER_DEFAULTS.attemptMemorySeconds) {
      remove.run(row.id);
      removed += 1;
    }
  }
  return { ...reclaimed, removed };
}

const bit = (slot) => 1n << BigInt(slot);
const toBig = (value) => (typeof value === "bigint" ? value : BigInt(value ?? 0));

function liveLeaseCountsInDatabase(db, now) {
  return new Map(db.prepare(`SELECT replica_id, COUNT(*) AS n FROM archive_leases INDEXED BY archive_leases_open_idx
    WHERE reclaimed_at IS NULL AND expires_at > ? GROUP BY replica_id LIMIT 128`).all(now).map((row) => [row.replica_id, row.n]));
}

// The window of stored batches after `after`, with this replica's view of each.
function scanWindow(db, { after, scanLimit, slot, requiredMask, contestMask }) {
  return db.prepare(`SELECT batch_no, batch_id, dataset, market_key, source_type, sequence, prev_batch_id, record_count, sha256, bytes, sealed_at,
      (receipt_mask >> ?) & 1 AS mine,
      (receipt_mask & ?) <> 0 AS req_held,
      ((receipt_mask | (1 << ?)) & ?) = ? AS completes,
      (receipt_mask & ?) <> ? AS contested
    FROM archive_batches INDEXED BY archive_batches_held_idx
    WHERE payload_dropped_at IS NULL AND batch_no > ? ORDER BY batch_no LIMIT ?`)
    .all(slot, requiredMask, slot, requiredMask, requiredMask, contestMask, contestMask, after, scanLimit);
}

const leaseView = (row, lease) => ({
  leaseId: lease.leaseId,
  batchId: row.batch_id,
  sha256: row.sha256,
  recordCount: row.record_count,
  bytes: row.bytes,
  dataset: row.dataset,
  partition: { market: row.market_key, source: row.source_type },
  sequence: row.sequence,
  prevBatchId: row.prev_batch_id ?? null,
  expiresAt: lease.expiresAt,
});

// One lease poll: { leases, pollAfterSeconds } or { error, leases: [] }.
export function requestLeasesInDatabase(db, { replicaId, now = nowSeconds(), max = LIMITS.maxLeasesPerRequest, random = Math.random, env = process.env,
  scanLimit = SCHEDULER_DEFAULTS.scanLimit, recentSeconds = SCHEDULER_DEFAULTS.recentSeconds, freeReserveBytes = SCHEDULER_DEFAULTS.freeReserveBytes } = {}) {
  const replica = readReplica(db, replicaId);
  if (!replica || replica.revoked_at != null) {
    if (replica) dropReplicaLeasesInDatabase(db, replica.replica_id);
    return { error: denial(replica), leases: [], pollAfterSeconds: SCHEDULER_DEFAULTS.pollIdleSeconds };
  }
  const id = replica.replica_id;
  ensureState(db, id);
  // Contact before this poll decides whether this replica's expired leases failed.
  reclaimExpiredLeasesInDatabase(db, { now, replicaId: id, random });
  sweepArchiveLeasesInDatabase(db, { now, random });
  db.prepare("UPDATE archive_replica_state SET last_poll_at = ?, last_contact_at = MAX(COALESCE(last_contact_at, 0), ?) WHERE replica_id = ?").run(now, now, id);
  const state = readState(db, id);
  if (state.backoff_until != null && state.backoff_until > now) return { leases: [], pollAfterSeconds: state.backoff_until - now, backoffUntil: state.backoff_until };

  const myLive = db.prepare(`SELECT batch_id, bytes FROM archive_leases INDEXED BY archive_leases_replica_idx
    WHERE replica_id = ? AND expires_at > ? AND reclaimed_at IS NULL LIMIT 64`).all(id, now);
  // Never more than LIMITS.maxLeasesPerRequest live leases, nor more than asked for.
  const room = Math.min(Math.max(0, Math.floor(Number(max) || 0)), LIMITS.maxLeasesPerRequest - myLive.length);
  if (room <= 0) return { leases: [], pollAfterSeconds: SCHEDULER_DEFAULTS.pollBusySeconds };

  const protection = archiveProtectionInDatabase(db, { env });
  const requiredMask = toBig(protection.requiredMask);
  // Peers that would take fresh work now: online, not backing off, with room.
  const liveCounts = liveLeaseCountsInDatabase(db, now);
  const peers = db.prepare(`SELECT r.replica_id, r.slot, s.last_heartbeat_at, s.last_poll_at, s.backoff_until FROM archive_replicas r
      LEFT JOIN archive_replica_state s ON s.replica_id = r.replica_id WHERE r.revoked_at IS NULL AND r.replica_id <> ? ORDER BY r.slot LIMIT 64`).all(id)
    .filter((peer) => isOnline(peer, now) && !(peer.backoff_until > now) && (liveCounts.get(peer.replica_id) ?? 0) < LIMITS.maxLeasesPerRequest);
  const contestMask = peers.reduce((mask, peer) => mask | bit(peer.slot), 0n);

  // Walk the window from the cursor, moving the cursor past received batches.
  let after = state.scan_after_batch_no;
  let rows = [];
  let more = false;
  for (let pass = 0; pass < 2; pass += 1) {
    const window = scanWindow(db, { after, scanLimit, slot: replica.slot, requiredMask, contestMask });
    let prefix = 0;
    while (prefix < window.length && window[prefix].mine === 1) prefix += 1;
    if (prefix > 0) after = window[prefix - 1].batch_no;
    rows = window.slice(prefix);
    more = window.length >= scanLimit;
    if (rows.length > 0 || !more) break;
  }
  if (after !== state.scan_after_batch_no) db.prepare("UPDATE archive_replica_state SET scan_after_batch_no = ? WHERE replica_id = ?").run(after, id);
  const outstanding = rows.filter((row) => row.mine === 0);

  const mine = new Set(myLive.map((lease) => lease.batch_id));
  const othersLive = new Set(db.prepare(`SELECT l.batch_id FROM archive_leases l INDEXED BY archive_leases_open_idx
      JOIN archive_replicas r ON r.replica_id = l.replica_id AND r.revoked_at IS NULL
    WHERE l.reclaimed_at IS NULL AND l.expires_at > ? AND l.replica_id <> ? LIMIT 512`).all(now, id).map((row) => row.batch_id));
  const recentAfter = now - recentSeconds;
  const rank = (row) => (replica.required === 1 && row.req_held === 1 && row.completes === 1 ? 1
    : row.req_held === 0 && row.sealed_at <= recentAfter ? 2 : row.req_held === 1 ? 3 : 4);

  // Fair share of fresh batches an online peer also needs.
  const contestedFresh = outstanding.filter((row) => row.contested === 1 && !mine.has(row.batch_id) && !othersLive.has(row.batch_id)).length;
  const heldContested = outstanding.filter((row) => row.contested === 1 && mine.has(row.batch_id)).length;
  const share = peers.length === 0 ? Infinity : Math.max(0, Math.ceil((contestedFresh + heldContested) / (1 + peers.length)) - heldContested);

  const queues = [...Map.groupBy(outstanding, (row) => row.dataset + "/" + row.source_type + "/" + row.market_key).values()]
    .map((queue) => ({ queue, at: 0, blocked: false }));
  const head = (partition) => {
    while (partition.at < partition.queue.length && mine.has(partition.queue[partition.at].batch_id)) partition.at += 1;
    return partition.queue[partition.at] ?? null;
  };
  const freeKnown = state.free_bytes != null;
  let available = freeKnown ? state.free_bytes - freeReserveBytes - myLive.reduce((sum, lease) => sum + lease.bytes, 0) : Infinity;
  const chosen = [];
  let contestedTaken = 0;
  let held = false;
  const select = (allowShared) => {
    while (chosen.length < room) {
      let best = null;
      for (const partition of queues) {
        if (partition.blocked) continue;
        const row = head(partition);
        if (!row || (!allowShared && othersLive.has(row.batch_id))) continue;
        const key = [rank(row), row.batch_no];
        if (!best || key[0] < best.key[0] || (key[0] === best.key[0] && key[1] < best.key[1])) best = { partition, row, key };
      }
      if (!best) return;
      const { partition, row } = best;
      const fresh = !othersLive.has(row.batch_id);
      if (row.bytes > available || (fresh && row.contested === 1 && contestedTaken >= share)) {
        partition.blocked = true;
        held = true;
        continue;
      }
      chosen.push(row);
      available -= row.bytes;
      if (fresh && row.contested === 1) contestedTaken += 1;
      partition.at += 1;
    }
  };
  select(false);
  // A replica with nothing in hand never waits: it may share in-flight work.
  if (myLive.length === 0) select(true);

  const grant = db.prepare(`INSERT INTO archive_leases (lease_id, replica_id, batch_id, batch_no, bytes, granted_at, expires_at, attempt)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT (replica_id, batch_id) DO UPDATE SET lease_id = excluded.lease_id, batch_no = excluded.batch_no, bytes = excluded.bytes,
      granted_at = excluded.granted_at, expires_at = excluded.expires_at, attempt = archive_leases.attempt + 1, reclaimed_at = NULL`);
  const expiresAt = now + LIMITS.leaseSeconds;
  const leases = chosen.map((row) => {
    const leaseId = "ls_" + randomUUID();
    grant.run(leaseId, id, row.batch_id, row.batch_no, row.bytes, now, expiresAt);
    return leaseView(row, { leaseId, expiresAt });
  });
  if (leases.length) db.prepare("UPDATE archive_replica_state SET leases_granted = leases_granted + ? WHERE replica_id = ?").run(leases.length, id);
  const remaining = outstanding.length - leases.length - myLive.length;
  const pollAfterSeconds = leases.length > 0 && (remaining > 0 || more) ? SCHEDULER_DEFAULTS.pollMoreSeconds
    : leases.length > 0 || held || remaining > 0 ? SCHEDULER_DEFAULTS.pollBusySeconds
      : more ? SCHEDULER_DEFAULTS.pollMoreSeconds : SCHEDULER_DEFAULTS.pollIdleSeconds;
  return { leases, pollAfterSeconds };
}

// The leases granted by one poll (acceptance interface).
export function leaseBatchesInDatabase(db, options = {}) {
  return requestLeasesInDatabase(db, options).leases;
}

function availabilityView(row, now, live) {
  return {
    replicaId: row.replica_id,
    label: row.label,
    slot: row.slot,
    required: row.required === 1,
    online: isOnline(row, now),
    lastHeartbeatAt: row.last_heartbeat_at ?? null,
    lastPollAt: row.last_poll_at ?? null,
    lastContactAt: row.last_contact_at ?? null,
    liveLeases: live,
    consecutiveFailures: row.consecutive_failures ?? 0,
    backoffUntil: row.backoff_until != null && row.backoff_until > now ? row.backoff_until : null,
    freeBytes: row.free_bytes ?? null,
    archiveBytes: row.archive_bytes ?? null,
    bridgeVersion: row.bridge_version ?? null,
  };
}

// Every active replica and whether it is online at `now`.
export function replicaAvailabilityInDatabase(db, now = nowSeconds(), { limit = 64 } = {}) {
  const live = liveLeaseCountsInDatabase(db, now);
  return db.prepare(`SELECT r.replica_id, r.label, r.slot, r.required, s.last_heartbeat_at, s.last_poll_at, s.last_contact_at,
      s.consecutive_failures, s.backoff_until, s.free_bytes, s.archive_bytes, s.bridge_version FROM archive_replicas r
      LEFT JOIN archive_replica_state s ON s.replica_id = r.replica_id WHERE r.revoked_at IS NULL ORDER BY r.slot LIMIT ?`)
    .all(Math.min(Math.max(1, limit), 64))
    .map((row) => availabilityView(row, now, live.get(row.replica_id) ?? 0));
}

// GET /v2/status additions for one replica.
export function replicaSchedulerStatusInDatabase(db, { replicaId, now = nowSeconds() }) {
  const row = db.prepare(`SELECT r.replica_id, r.label, r.slot, r.required, s.last_heartbeat_at, s.last_poll_at, s.last_contact_at, s.consecutive_failures,
      s.backoff_until, s.free_bytes, s.archive_bytes, s.bridge_version, s.leases_granted, s.leases_expired
    FROM archive_replicas r LEFT JOIN archive_replica_state s ON s.replica_id = r.replica_id WHERE r.replica_id = ?`).get(String(replicaId ?? ""));
  if (!row) return {};
  const live = db.prepare(`SELECT COUNT(*) AS n, MIN(expires_at) AS next FROM archive_leases INDEXED BY archive_leases_replica_idx
    WHERE replica_id = ? AND expires_at > ? AND reclaimed_at IS NULL`).get(row.replica_id, now);
  const view = availabilityView(row, now, live.n);
  return {
    availability: { online: view.online, lastHeartbeatAt: view.lastHeartbeatAt, lastPollAt: view.lastPollAt, lastContactAt: view.lastContactAt,
      offlineAfterSeconds: LIMITS.offlineAfterSeconds },
    scheduler: { protocol: PROTOCOL, liveLeases: live.n, nextLeaseExpiry: live.next ?? null, leaseSeconds: LIMITS.leaseSeconds,
      consecutiveFailures: view.consecutiveFailures, backoffUntil: view.backoffUntil, freeBytes: view.freeBytes, archiveBytes: view.archiveBytes,
      leasesGranted: row.leases_granted ?? 0, leasesExpired: row.leases_expired ?? 0 },
  };
}

// The hooks the ledger routes call per request (routes/ledgerRoutes.js).
export function createArchiveSchedulerHooks() {
  return {
    leaseHeld: (db, args) => leaseHeldInDatabase(db, args),
    onAcknowledged: (db, args) => { releaseLeaseInDatabase(db, args); },
    heartbeat: (db, args) => recordContactInDatabase(db, args),
    status: (db, args) => replicaSchedulerStatusInDatabase(db, args),
  };
}
