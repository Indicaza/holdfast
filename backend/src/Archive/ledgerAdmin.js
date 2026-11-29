// Site-administrator control of the research-replica permission
// (gw-archive/2). Granting is per paired device, independent of the v1
// archive grant (archive_device:<id>) and of the device owner's role.
// Every change is kept in archive_replicas (granted_by / granted_at,
// revoked_by / revoked_at) and logged as a structured event.
import { withGuildDatabase, withGuildTransaction } from "../Data/database.js";
import {
  activeReplicaForDeviceInDatabase,
  archiveBacklogInDatabase,
  archiveProtectionInDatabase,
  listReplicasInDatabase,
  registerReplicaInDatabase,
  revokeReplicaInDatabase,
} from "./ledger.js";

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function readArchiveReplicaAdmin() {
  return withGuildDatabase((db) => {
    const replicas = listReplicasInDatabase(db, { includeRevoked: true, limit: 200 });
    const active = new Map(replicas.filter((replica) => !replica.revokedAt).map((replica) => [replica.deviceId, replica]));
    const devices = db.prepare(`SELECT d.id, d.member_id, d.name, d.last_seen_at FROM guildweaver_devices d
        WHERE d.revoked_at IS NULL ORDER BY d.last_seen_at DESC LIMIT 500`).all()
      .map((row) => ({ id: row.id, memberId: row.member_id, name: row.name, lastSeenAt: row.last_seen_at, replica: active.get(row.id) || null }));
    return { replicas, devices, protection: archiveProtectionInDatabase(db), backlog: archiveBacklogInDatabase(db, { cap: 100_000, scanLimit: 20_000 }) };
  });
}

export function grantArchiveReplica({ deviceId, required, label, actor, now = nowSeconds() }) {
  if (required !== undefined && typeof required !== "boolean") return { error: "invalid_request" };
  if (label !== undefined && (typeof label !== "string" || label.length > 120)) return { error: "invalid_request" };
  const result = withGuildTransaction((db) => {
    const existing = activeReplicaForDeviceInDatabase(db, deviceId);
    return registerReplicaInDatabase(db, { deviceId, label: label ?? existing?.label ?? "", required: required ?? existing?.required ?? true, grantedBy: actor, now });
  });
  if (!result.error) console.log(JSON.stringify({ event: "archive_replica_granted", replicaId: result.replicaId, deviceId, slot: result.slot, required: result.required, actor }));
  return result;
}

export function revokeArchiveReplica({ deviceId, actor, now = nowSeconds() }) {
  const result = withGuildTransaction((db) => {
    const active = activeReplicaForDeviceInDatabase(db, deviceId);
    return active ? revokeReplicaInDatabase(db, active.replicaId, { now, revokedBy: actor }) : null;
  });
  if (result) console.log(JSON.stringify({ event: "archive_replica_revoked", replicaId: result.replicaId, deviceId, slot: result.slot, actor }));
  return result;
}
