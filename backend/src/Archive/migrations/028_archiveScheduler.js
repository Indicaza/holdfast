// Migration 28 (feat/archive-scheduler): availability-aware archive
// scheduling of gw-archive/2 (docs/ARCHIVE_PROTOCOL.md, "Scheduling").
//
// - archive_leases: one row per (replica, batch) the scheduler has offered.
//   A lease is live while expires_at > now and reclaimed_at IS NULL. When it
//   expires without an ack it is reclaimed (reclaimed_at set) and the row is
//   kept, so a re-offer of the same batch counts its attempt; an ack deletes
//   the row. batch_no orders work without reading archive_batches.
// - archive_replica_state: per-replica availability (heartbeat and lease
//   polls), retry backoff, the disk figures the bridge reports and the scan
//   cursor below which the replica has no outstanding obligation.
//
// No foreign keys to ledger tables (migration 27): a reserved migration may
// land before another, and revocation never deletes ledger rows anyway.
export const migration = {
  version: 28,
  name: "archive_scheduler",
  up(db) {
    db.exec(`
      CREATE TABLE archive_leases (
        lease_id TEXT PRIMARY KEY,
        replica_id TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        batch_no INTEGER NOT NULL,
        bytes INTEGER NOT NULL DEFAULT 0,
        granted_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        reclaimed_at INTEGER,
        UNIQUE (replica_id, batch_id)
      );
      -- Live leases of a replica (budget, lease check) and the expiry sweep.
      CREATE INDEX archive_leases_replica_idx ON archive_leases(replica_id, expires_at);
      CREATE INDEX archive_leases_open_idx ON archive_leases(expires_at) WHERE reclaimed_at IS NULL;
      CREATE INDEX archive_leases_reclaimed_idx ON archive_leases(reclaimed_at) WHERE reclaimed_at IS NOT NULL;

      CREATE TABLE archive_replica_state (
        replica_id TEXT PRIMARY KEY,
        last_heartbeat_at INTEGER,
        last_poll_at INTEGER,
        last_contact_at INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        backoff_until INTEGER,
        last_failure_at INTEGER,
        last_success_at INTEGER,
        free_bytes INTEGER,
        archive_bytes INTEGER,
        bridge_version TEXT,
        scan_after_batch_no INTEGER NOT NULL DEFAULT 0,
        leases_granted INTEGER NOT NULL DEFAULT 0,
        leases_expired INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
    `);
  },
};
