// Reserved migration versions for the archive lifecycle sprint. Each file is
// owned by exactly one worktree (docs/ARCHIVE_PROTOCOL.md, "Ownership") and
// exports `migration` (null until its worktree implements it). Nothing here
// is edited by feature worktrees except their own file, so they never
// conflict on database.js or this index.
import { migration as ledger } from "./027_archiveLedger.js";
import { migration as scheduler } from "./028_archiveScheduler.js";
import { migration as storage } from "./029_storageController.js";
import { migration as marketRestore } from "./030_marketRestore.js";

export const RESERVED_ARCHIVE_VERSIONS = Object.freeze({
  27: "archive_ledger",
  28: "archive_scheduler",
  29: "archive_storage_controller",
  30: "archive_market_restore",
});

// migrateGuildDatabase applies any version not yet recorded, so a reserved
// migration may land before an earlier one. Owners therefore never reference
// another reservation's tables in their own migration (no cross foreign keys).
export const archiveMigrations = [ledger, scheduler, storage, marketRestore].filter(Boolean);
for (const entry of archiveMigrations) {
  if (RESERVED_ARCHIVE_VERSIONS[entry.version] !== entry.name) throw new Error("Archive migration " + entry.version + " does not match its reservation");
}
