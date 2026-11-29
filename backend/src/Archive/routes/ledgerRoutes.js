// Owned by feat/archive-ledger: batches, acks, attestations, manifest, status.
// Each route authenticates the device (requireGuildweaverDevice) and the
// research-replica permission on every request; batch bytes are sent only
// after the permission is checked again. Errors use protocol codes
// (protocol.ERRORS). Sealing and gzip never run here (ledgerSealer.js).
//
// Scheduler hooks: `deps.archiveHooks` is shared with schedulerRoutes, which
// may fill it at mount time. Hooks are looked up per request.
//   leaseHeld(db, { replicaId, batchId, now }) → boolean
//     Whether the download is under a live lease. Informational only
//     (X-Archive-Access): an authorized replica may always fetch a stored
//     batch, leased or not (gap repair), and ack it with leaseId null.
//   onAcknowledged(db, { replicaId, batchId, leaseId, status, now })
//     Called in the ack transaction for each accepted ack (lease release).
//   heartbeat(db, { replicaId, now })
//     Called on authorized requests (availability).
import { withGuildDatabase, withGuildTransaction } from "../../Data/database.js";
import { ERRORS, LIMITS, PROTOCOL, isBatchId } from "../protocol.js";
import {
  acknowledgeBatchInDatabase,
  attestLegacyRecordsInDatabase,
  authorizeReplicaInDatabase,
  listBatchHeadersInDatabase,
  readReceiptInDatabase,
  readSealedBatchInDatabase,
  replicaDenialInDatabase,
  replicaStatusInDatabase,
  touchReplicaInDatabase,
} from "../ledger.js";

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function sendArchiveError(res, code, extra = {}) {
  const status = ERRORS[code] ?? 400;
  if (extra.retryAfterSeconds) res.set("Retry-After", String(extra.retryAfterSeconds));
  return res.status(status).json({ error: code, ...extra });
}

function authorize(deviceId) {
  return withGuildDatabase((db) => {
    const replica = authorizeReplicaInDatabase(db, deviceId);
    return replica ? { replica } : { error: replicaDenialInDatabase(db, deviceId) };
  });
}

export function ledgerRoutes(router, deps = {}) {
  const { requireGuildweaverDevice, noStore = (_req, _res, next) => next() } = deps;
  if (typeof requireGuildweaverDevice !== "function") throw new Error("ledgerRoutes needs requireGuildweaverDevice");
  const hooks = (deps.archiveHooks ||= {});
  const now = deps.now || nowSeconds;

  function replicaAccess(req, res, next) {
    try {
      const result = authorize(req.guildweaverDevice.id);
      if (result.error) return sendArchiveError(res, result.error);
      req.archiveReplica = result.replica;
      withGuildDatabase((db) => {
        touchReplicaInDatabase(db, result.replica.replicaId, now());
        hooks.heartbeat?.(db, { replicaId: result.replica.replicaId, now: now() });
      });
      return next();
    } catch (error) {
      console.error("Archive replica authorization unavailable", error);
      return sendArchiveError(res, "archive_unavailable", { retryAfterSeconds: 30 });
    }
  }

  const guard = [requireGuildweaverDevice, noStore, replicaAccess];

  router.get("/batches/:batchId", ...guard, (req, res) => {
    const { batchId } = req.params;
    if (!isBatchId(batchId)) return sendArchiveError(res, "invalid_request");
    try {
      const replica = req.archiveReplica;
      const at = now();
      const stored = withGuildDatabase((db) => {
        const batch = readSealedBatchInDatabase(db, batchId);
        if (!batch) return { error: "batch_unknown" };
        // Served to any authorized replica: under a live lease (scheduled
        // transfer), with a receipt (re-verification, restore), or without
        // either for sequence-gap repair after reading the manifest (the
        // bridge then acks with leaseId null). The lease is informational.
        const receipt = readReceiptInDatabase(db, { replicaId: replica.replicaId, batchId });
        const leased = hooks.leaseHeld ? Boolean(hooks.leaseHeld(db, { replicaId: replica.replicaId, batchId, now: at })) : null;
        return { ...batch, access: leased ? "lease" : receipt ? "receipt" : "repair" };
      });
      if (stored.error) return sendArchiveError(res, stored.error);
      hooks.afterBatchRead?.({ replicaId: replica.replicaId, batchId });
      // The permission may have been revoked while the bytes were read.
      const again = authorize(req.guildweaverDevice.id);
      if (again.error || again.replica.replicaId !== replica.replicaId) return sendArchiveError(res, again.error || "replica_revoked");
      res.set({
        "Content-Type": "application/gzip",
        "Content-Length": String(stored.gzip.length),
        "X-Archive-Batch-Id": stored.header.batchId,
        "X-Archive-Sha256": stored.header.sha256,
        "X-Archive-Record-Count": String(stored.header.recordCount),
        "X-Archive-Protocol": PROTOCOL,
        "X-Archive-Access": stored.access,
      });
      return res.status(200).end(stored.gzip);
    } catch (error) {
      console.error("Archive batch unavailable", error);
      return sendArchiveError(res, "archive_unavailable", { retryAfterSeconds: 30 });
    }
  });

  router.post("/acks", ...guard, (req, res) => {
    const acks = req.body?.acks;
    if (!Array.isArray(acks) || acks.length === 0 || acks.length > LIMITS.maxAcksPerRequest) return sendArchiveError(res, "invalid_request");
    if (acks.some((ack) => !ack || typeof ack !== "object" || !isBatchId(ack.batchId) || typeof ack.sha256 !== "string"
        || !Number.isSafeInteger(ack.recordCount) || (ack.leaseId !== undefined && ack.leaseId !== null && (typeof ack.leaseId !== "string" || ack.leaseId.length > 128)))) {
      return sendArchiveError(res, "invalid_request");
    }
    try {
      const replica = req.archiveReplica;
      const at = now();
      const answer = withGuildTransaction((db) => {
        const receipts = [];
        const rejected = [];
        for (const ack of acks) {
          const result = acknowledgeBatchInDatabase(db, { replicaId: replica.replicaId, batchId: ack.batchId, sha256: ack.sha256, recordCount: ack.recordCount, now: at });
          if (result.error) { rejected.push({ batchId: ack.batchId, error: result.error }); continue; }
          receipts.push({ batchId: result.batchId, receiptId: result.receiptId, status: result.status });
          hooks.onAcknowledged?.(db, { replicaId: replica.replicaId, batchId: result.batchId, leaseId: ack.leaseId ?? null, status: result.status, now: at });
        }
        return { receipts, rejected };
      });
      return res.json(answer);
    } catch (error) {
      console.error("Archive acknowledgement unavailable", error);
      return sendArchiveError(res, "archive_unavailable", { retryAfterSeconds: 30 });
    }
  });

  router.post("/attestations", ...guard, (req, res) => {
    const body = req.body || {};
    if (!Array.isArray(body.records) || body.records.length > LIMITS.maxAttestationRecords
        || (body.holdId !== undefined && body.holdId !== null && (typeof body.holdId !== "string" || body.holdId.length > 64))) {
      return sendArchiveError(res, "invalid_request");
    }
    try {
      const replica = req.archiveReplica;
      const result = withGuildTransaction((db) => attestLegacyRecordsInDatabase(db, { replicaId: replica.replicaId, legacyDataset: body.legacyDataset,
        partition: body.partition, records: body.records, holdId: body.holdId ?? null, now: now() }));
      if (result.error) return sendArchiveError(res, result.error);
      return res.json(result);
    } catch (error) {
      console.error("Archive attestation unavailable", error);
      return sendArchiveError(res, "archive_unavailable", { retryAfterSeconds: 30 });
    }
  });

  router.get("/manifest", ...guard, (req, res) => {
    const { dataset, market, source } = req.query;
    const rawAfter = req.query.afterSequence;
    const afterSequence = rawAfter === undefined ? 0 : Number(rawAfter);
    if (typeof dataset !== "string" || typeof market !== "string" || typeof source !== "string" || !Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      return sendArchiveError(res, "invalid_request");
    }
    try {
      const page = withGuildDatabase((db) => listBatchHeadersInDatabase(db, { dataset, market, source, afterSequence, limit: 500, replicaId: req.archiveReplica.replicaId }));
      if (!page) return sendArchiveError(res, "invalid_request");
      return res.json({ protocol: PROTOCOL, batches: page.batches.map(({ batchNo: _no, sealedAt: _at, uncompressedBytes: _u, ...header }) => header), next: page.next });
    } catch (error) {
      console.error("Archive manifest unavailable", error);
      return sendArchiveError(res, "archive_unavailable", { retryAfterSeconds: 30 });
    }
  });

  router.get("/status", ...guard, (req, res) => {
    try {
      const status = withGuildDatabase((db) => replicaStatusInDatabase(db, req.archiveReplica));
      const extra = hooks.status ? withGuildDatabase((db) => hooks.status(db, { replicaId: req.archiveReplica.replicaId, now: now() })) : {};
      return res.json({ ...status, outstandingBatches: status.outstanding.batches, outstandingBytes: status.outstanding.bytes, ...extra, serverTime: now() });
    } catch (error) {
      console.error("Archive status unavailable", error);
      return sendArchiveError(res, "archive_unavailable", { retryAfterSeconds: 30 });
    }
  });
}
