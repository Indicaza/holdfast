// The schema versions a fully migrated database has: 1-26, then every
// archive lifecycle migration that has landed (27-30 are reserved and land
// independently, Archive/migrations/index.js). Derived from the reserved
// list so the pins stay right whichever of the parallel branches (scheduler
// 28, storage controller 29, market restore 30) merges first. Versions after
// the reserved range follow.
import { archiveMigrations } from "../src/Archive/migrations/index.js";

export const BASE_MIGRATION_VERSIONS = Object.freeze(Array.from({ length: 26 }, (_, index) => index + 1));

export const POST_ARCHIVE_MIGRATION_VERSIONS = Object.freeze([31, 32, 33, 34, 35, 36]);

export function expectedMigrationVersions() {
  return [
    ...BASE_MIGRATION_VERSIONS,
    ...archiveMigrations.map((entry) => entry.version).sort((a, b) => a - b),
    ...POST_ARCHIVE_MIGRATION_VERSIONS,
  ];
}

export const LATEST_MIGRATION_VERSION = Math.max(...expectedMigrationVersions());
