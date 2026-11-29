// Owned by feat/archive-scheduler: heartbeat and leases
// (docs/ARCHIVE_PROTOCOL.md, "HTTP API", "Scheduling").
//
// Both routes authenticate the device and the research-replica permission
// on every request, like the ledger routes. The scheduler also fills
// `deps.archiveHooks` (shared with ledgerRoutes, looked up per request): lease
// checks on downloads, lease release on acks, contact on every v2 request and
// availability in GET /v2/status. Hooks a caller supplied are kept.
import { withGuildDatabase, withGuildTransaction } from "../../Data/database.js";
import { LIMITS, PROTOCOL } from "../protocol.js";
import { authorizeReplicaInDatabase, replicaDenialInDatabase, touchReplicaInDatabase } from "../ledger.js";
import { createArchiveSchedulerHooks, dropRevokedDeviceLeasesInDatabase, heartbeatInDatabase, requestLeasesInDatabase } from "../scheduler.js";
import { sendArchiveError } from "./ledgerRoutes.js";

const nowSeconds = () => Math.floor(Date.now() / 1000);
const MAX_BYTES = Number.MAX_SAFE_INTEGER;
const optionalBytes = (value) => value === undefined || value === null || (Number.isSafeInteger(value) && value >= 0 && value <= MAX_BYTES);

export function schedulerRoutes(router, deps = {}) {
  const { requireGuildweaverDevice, noStore = (_req, _res, next) => next() } = deps;
  if (typeof requireGuildweaverDevice !== "function") throw new Error("schedulerRoutes needs requireGuildweaverDevice");
  const hooks = (deps.archiveHooks ||= {});
  for (const [name, hook] of Object.entries(createArchiveSchedulerHooks())) hooks[name] ??= hook;
  const now = deps.now || nowSeconds;
  const random = deps.random || Math.random;

  function replicaAccess(req, res, next) {
    try {
      const deviceId = req.guildweaverDevice.id;
      const result = withGuildDatabase((db) => {
        const replica = authorizeReplicaInDatabase(db, deviceId);
        return replica ? { replica } : { error: replicaDenialInDatabase(db, deviceId) };
      });
      if (result.error) {
        // A revoked replica's leases go at once, not at the next sweep.
        if (result.error === "replica_revoked") withGuildTransaction((db) => dropRevokedDeviceLeasesInDatabase(db, deviceId));
        return sendArchiveError(res, result.error);
      }
      req.archiveReplica = result.replica;
      withGuildDatabase((db) => touchReplicaInDatabase(db, result.replica.replicaId, now()));
      return next();
    } catch (error) {
      console.error("Archive replica authorization unavailable", error);
      return sendArchiveError(res, "archive_unavailable", { retryAfterSeconds: 30 });
    }
  }

  const guard = [requireGuildweaverDevice, noStore, replicaAccess];

  router.post("/heartbeat", ...guard, (req, res) => {
    const body = req.body || {};
    if (body.protocol !== PROTOCOL) return sendArchiveError(res, typeof body.protocol === "string" ? "protocol_unsupported" : "invalid_request");
    if (!optionalBytes(body.freeBytes) || !optionalBytes(body.archiveBytes)
        || (body.bridgeVersion !== undefined && body.bridgeVersion !== null && (typeof body.bridgeVersion !== "string" || body.bridgeVersion.length > 64))) {
      return sendArchiveError(res, "invalid_request");
    }
    try {
      const result = withGuildTransaction((db) => heartbeatInDatabase(db, { replicaId: req.archiveReplica.replicaId, now: now(),
        freeBytes: body.freeBytes ?? undefined, archiveBytes: body.archiveBytes ?? undefined, bridgeVersion: body.bridgeVersion ?? undefined }));
      if (result.error) return sendArchiveError(res, result.error);
      return res.json(result);
    } catch (error) {
      console.error("Archive heartbeat unavailable", error);
      return sendArchiveError(res, "archive_unavailable", { retryAfterSeconds: 30 });
    }
  });

  router.post("/leases", ...guard, (req, res) => {
    const requested = req.body?.max ?? LIMITS.maxLeasesPerRequest;
    if (!Number.isSafeInteger(requested) || requested < 1 || requested > LIMITS.maxLeasesPerRequest) return sendArchiveError(res, "invalid_request");
    try {
      const result = withGuildTransaction((db) => requestLeasesInDatabase(db, { replicaId: req.archiveReplica.replicaId, now: now(), max: requested, random }));
      if (result.error) return sendArchiveError(res, result.error);
      if (result.backoffUntil) res.set("Retry-After", String(result.pollAfterSeconds));
      return res.json({ leases: result.leases, pollAfterSeconds: result.pollAfterSeconds });
    } catch (error) {
      console.error("Archive leases unavailable", error);
      return sendArchiveError(res, "archive_unavailable", { retryAfterSeconds: 30 });
    }
  });
}
