// combat_sim_jobs (migration 36): the queue between the website/MCP and the
// member's own Guildweaver Bridge (docs/combat-lab/contracts.md, C4). Every
// function takes a database handle; callers hold the transaction.

import crypto from "node:crypto";

export const LEASE_MS = 120_000;
export const UNCLAIMED_EXPIRY_MS = 10 * 60_000;
export const MAX_CLAIMS = 2;
export const OPEN_JOBS_PER_MEMBER = 5;
export const JOBS_PER_MEMBER_PER_DAY = 100;
export const CACHE_MS = 7 * 24 * 60 * 60_000;
export const RETENTION_MS = 14 * 24 * 60 * 60_000;
export const PRUNE_BATCH = 500;

export const OPEN_STATUSES = Object.freeze(["queued", "claimed", "running"]);
export const FINISHED_STATUSES = Object.freeze(["completed", "failed", "unsupported", "timeout", "cancelled", "expired"]);
const OPEN = `('queued', 'claimed', 'running')`;
const FINISHED = `('completed', 'failed', 'unsupported', 'timeout', 'cancelled', 'expired')`;
const DAY_MS = 24 * 60 * 60_000;

const iso = (ms) => new Date(ms).toISOString();

// "sim-" + a ULID-like id: 48-bit time, then 80 random bits, Crockford base32.
const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function newSimJobId(now = Date.now()) {
  let time = "";
  let value = now;
  for (let i = 0; i < 10; i++) { time = BASE32[value % 32] + time; value = Math.floor(value / 32); }
  const bytes = crypto.randomBytes(16);
  let random = "";
  for (let i = 0; i < 16; i++) random += BASE32[bytes[i] % 32];
  return `sim-${time}${random}`;
}

export function newComparisonId() {
  return `cmp-${crypto.randomBytes(9).toString("base64url")}`;
}

export function readJob(db, jobId) {
  if (typeof jobId !== "string" || jobId.length > 64) return null;
  return db.prepare("SELECT * FROM combat_sim_jobs WHERE id = ?").get(jobId) || null;
}

export function readComparison(db, memberId, comparisonId) {
  return db.prepare("SELECT * FROM combat_sim_jobs WHERE member_id = ? AND comparison_id = ? ORDER BY variant_index, created_at, id")
    .all(memberId, comparisonId);
}

export function countOpenJobs(db, memberId) {
  return db.prepare(`SELECT COUNT(*) AS n FROM combat_sim_jobs WHERE member_id = ? AND status IN ${OPEN}`).get(memberId).n;
}

// Engine runs requested in the last 24 hours (cache hits cost nothing).
export function countJobsToday(db, memberId, now) {
  return db.prepare("SELECT COUNT(*) AS n FROM combat_sim_jobs WHERE member_id = ? AND created_at >= ? AND cached_from IS NULL")
    .get(memberId, iso(now - DAY_MS)).n;
}

// A completed run of the same request on the same engine release in the
// last 7 days, for this member only (contracts C4 cache).
export function findCachedJob(db, { memberId, requestHash, engineId, engineVersion, now }) {
  return db.prepare(`SELECT * FROM combat_sim_jobs WHERE member_id = ? AND request_hash = ? AND engine_id = ? AND engine_version = ?
      AND status = 'completed' AND cached_from IS NULL AND finished_at >= ?
    ORDER BY finished_at DESC LIMIT 1`).get(memberId, requestHash, engineId, engineVersion, iso(now - CACHE_MS)) || null;
}

export function findOpenDuplicate(db, { memberId, requestHash, engineId }) {
  return db.prepare(`SELECT * FROM combat_sim_jobs WHERE member_id = ? AND request_hash = ? AND engine_id = ? AND status IN ${OPEN}
      AND comparison_id IS NULL ORDER BY created_at LIMIT 1`).get(memberId, requestHash, engineId) || null;
}

export function insertJob(db, job) {
  db.prepare(`INSERT INTO combat_sim_jobs (id, member_id, character_id, status, label, comparison_id, variant_index, request_json, request_hash,
      engine_id, engine_version, result_json, error_code, error_message, cached_from, notes_json, created_at, queued_at, finished_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    job.id, job.memberId, job.characterId, job.status, job.label, job.comparisonId ?? null, job.variantIndex ?? 0, job.requestJson, job.requestHash,
    job.engineId, job.engineVersion ?? "", job.resultJson ?? null, job.errorCode ?? null, job.errorMessage ?? null, job.cachedFrom ?? null, JSON.stringify(job.notes ?? []),
    job.createdAt, job.createdAt, job.finishedAt ?? null, job.createdAt,
  );
  return readJob(db, job.id);
}

// Lease ran out: back to the queue on the first claim, failed after that.
function releaseExpiredLease(db, job, nowIso) {
  if (job.claim_count < MAX_CLAIMS) {
    db.prepare(`UPDATE combat_sim_jobs SET status = 'queued', device_id = NULL, lease_expires_at = NULL, queued_at = ?, updated_at = ?
      WHERE id = ? AND status IN ('claimed', 'running')`).run(nowIso, nowIso, job.id);
    return "requeued";
  }
  db.prepare(`UPDATE combat_sim_jobs SET status = 'failed', error_code = 'lease_expired',
      error_message = 'The Bridge stopped reporting progress on this simulation twice.', lease_expires_at = NULL, finished_at = ?, updated_at = ?
    WHERE id = ? AND status IN ('claimed', 'running')`).run(nowIso, nowIso, job.id);
  return "failed";
}

/**
 * Housekeeping, cheap enough to run on every access (indexed, bounded):
 * unclaimed jobs expire after 10 minutes with bridge_offline, expired
 * leases requeue once and then fail, and finished jobs older than 14 days
 * are deleted. With `memberId` only that member's open jobs are swept.
 */
export function sweepSimJobsInDatabase(db, { now = Date.now(), memberId = null, prune = true } = {}) {
  const nowIso = iso(now);
  const scope = memberId ? " AND member_id = ?" : "";
  const params = memberId ? [memberId] : [];
  const counts = { expired: 0, requeued: 0, failed: 0, pruned: 0 };

  // Leases first, so a requeued job gets its fresh 10 minutes.
  const leased = db.prepare(`SELECT id, claim_count FROM combat_sim_jobs WHERE status IN ('claimed', 'running') AND lease_expires_at < ?${scope}
    LIMIT ${PRUNE_BATCH}`).all(nowIso, ...params);
  for (const job of leased) counts[releaseExpiredLease(db, job, nowIso)] += 1;

  counts.expired = Number(db.prepare(`UPDATE combat_sim_jobs SET status = 'expired', error_code = 'bridge_offline',
      error_message = 'No Guildweaver Bridge picked this simulation up within 10 minutes.', finished_at = ?, updated_at = ?
    WHERE status = 'queued' AND queued_at < ?${scope}`).run(nowIso, nowIso, iso(now - UNCLAIMED_EXPIRY_MS), ...params).changes);

  if (prune) {
    counts.pruned = Number(db.prepare(`DELETE FROM combat_sim_jobs WHERE id IN (
        SELECT id FROM combat_sim_jobs WHERE finished_at < ? AND status IN ${FINISHED} LIMIT ${PRUNE_BATCH})`).run(iso(now - RETENTION_MS)).changes);
  }
  return counts;
}

/** The device's own stale claims: the Bridge runs one job at a time, so a
 * new claim means anything it still holds was abandoned (a restart). */
export function releaseDeviceClaims(db, { deviceId, now }) {
  const nowIso = iso(now);
  const held = db.prepare("SELECT id, claim_count FROM combat_sim_jobs WHERE device_id = ? AND status IN ('claimed', 'running')").all(deviceId);
  for (const job of held) releaseExpiredLease(db, job, nowIso);
  return held.length;
}

/**
 * Claims the member's oldest queued job for one of the offered engines
 * (`offers`: Map of engine id → version). Returns the claimed row or null.
 */
export function claimJob(db, { memberId, deviceId, offers, now }) {
  const ids = [...offers.keys()];
  if (!ids.length) return null;
  const job = db.prepare(`SELECT id, engine_id FROM combat_sim_jobs WHERE member_id = ? AND status = 'queued' AND engine_id IN (${ids.map(() => "?").join(", ")})
    ORDER BY created_at, rowid LIMIT 1`).get(memberId, ...ids);
  if (!job) return null;
  const nowIso = iso(now);
  const changed = db.prepare(`UPDATE combat_sim_jobs SET status = 'claimed', device_id = ?, engine_version = ?, lease_expires_at = ?,
      claim_count = claim_count + 1, claimed_at = ?, heartbeat_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'queued'`).run(deviceId, offers.get(job.engine_id), iso(now + LEASE_MS), nowIso, nowIso, job.id).changes;
  return changed ? readJob(db, job.id) : null;
}

export function heartbeatJob(db, { jobId, now }) {
  const nowIso = iso(now);
  db.prepare(`UPDATE combat_sim_jobs SET status = 'running', lease_expires_at = ?, heartbeat_at = ?, updated_at = ?
    WHERE id = ? AND status IN ('claimed', 'running')`).run(iso(now + LEASE_MS), nowIso, nowIso, jobId);
  return readJob(db, jobId);
}

export function finishJob(db, { jobId, status, result, now }) {
  const nowIso = iso(now);
  db.prepare(`UPDATE combat_sim_jobs SET status = ?, result_json = ?, engine_version = ?, error_code = ?, error_message = ?,
      lease_expires_at = NULL, finished_at = ?, updated_at = ?
    WHERE id = ? AND status IN ('claimed', 'running')`).run(
    status, JSON.stringify(result), result.engine.version, result.error?.code ?? (status === "cancelled" ? "bridge_cancelled" : null),
    result.error?.message ?? null, nowIso, nowIso, jobId,
  );
  return readJob(db, jobId);
}

export function cancelJob(db, { jobId, now }) {
  const nowIso = iso(now);
  db.prepare(`UPDATE combat_sim_jobs SET status = 'cancelled', error_code = 'cancelled_by_player', error_message = 'Cancelled.',
      finished_at = ?, updated_at = ?
    WHERE id = ? AND status IN ${OPEN}`).run(nowIso, nowIso, jobId);
  return readJob(db, jobId);
}
