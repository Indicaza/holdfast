// Test support for archive-gated retention (feat/storage-controller).
// Retention now deletes only rows every required replica holds at their
// current revision. Tests about *what* retention keeps (resolutions,
// coarser rows, bookkeeping) simulate complete replication with this:
// two required replicas are registered and every gated row's archive_mask
// gets both bits, exactly what verified receipts for every current
// revision would set (no revision changes). Rows written afterwards are
// unprotected again, as in production.
import { registerReplicaInDatabase, archiveProtectionInDatabase } from "../src/Archive/ledger.js";
import { GATED_TABLES } from "../src/Archive/storageControllerRetention.js";

export function ensureTestReplicasInDatabase(db, { count = 2, now = 1_700_000_000 } = {}) {
  db.prepare(`INSERT OR IGNORE INTO members (id, username, display_name, initials, rank, status, first_seen_at, updated_at)
    VALUES ('test-replica-owner', 'replica-owner', 'Replica owner', 'RO', 'member', 'active', '2026-11-01', '2026-11-01')`).run();
  for (let index = 0; index < count; index += 1) {
    const id = `test-replica-${index}`;
    db.prepare(`INSERT OR IGNORE INTO guildweaver_devices (id, member_id, name, token_hash, created_at, last_seen_at)
      VALUES (?, 'test-replica-owner', ?, ?, '2026-11-01', '2026-11-01')`).run(id, id, `hash-${id}`);
    registerReplicaInDatabase(db, { deviceId: id, label: id, required: true, grantedBy: "test", now });
  }
  return archiveProtectionInDatabase(db);
}

export function replicateEverythingInDatabase(db) {
  const { requiredMask } = ensureTestReplicasInDatabase(db);
  for (const table of Object.keys(GATED_TABLES)) db.prepare(`UPDATE ${table} SET archive_mask = archive_mask | ?`).run(requiredMask);
  return requiredMask;
}
