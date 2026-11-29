// Migration 29 (feat/storage-controller): the storage controller's persisted
// decision (docs/ARCHIVE_PROTOCOL.md, "Storage controller";
// docs/DATA_RETENTION.md, "Archive-gated retention").
//
// archive_storage_controller holds one row: the controller's state
// (normal / throttled / paused), why, since when, and the gate it implies,
// so a restart resumes exactly where the controller was (a paused website
// comes back paused). `detail` is the last decision's inputs (metrics,
// signals, thresholds) as JSON, `last_prune` the last bounded prune run.
// readArchiveIngestionGate() (Archive/ingestionGate.js) is one primary-key
// read of this row.
//
// No foreign keys and no references to the tables of migrations 27, 28 or
// 30 (Archive/migrations/index.js: a reserved migration may land before an
// earlier one).
export const migration = {
  version: 29,
  name: "archive_storage_controller",
  up(db) {
    db.exec(`
      CREATE TABLE archive_storage_controller (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state TEXT NOT NULL CHECK (state IN ('normal', 'throttled', 'paused')),
        reason TEXT NOT NULL,
        since INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        blizzard INTEGER NOT NULL CHECK (blizzard IN (0, 1)),
        addon INTEGER NOT NULL CHECK (addon IN (0, 1)),
        throttle REAL NOT NULL CHECK (throttle >= 0 AND throttle <= 1),
        transitions INTEGER NOT NULL DEFAULT 0,
        detail TEXT NOT NULL DEFAULT '{}',
        last_prune TEXT,
        last_prune_at INTEGER,
        prune_backoff_until INTEGER,
        last_checkpoint_at INTEGER,
        last_error TEXT
      );
      INSERT INTO archive_storage_controller (id, state, reason, since, updated_at, blizzard, addon, throttle)
        VALUES (1, 'normal', 'controller_not_started', CAST(strftime('%s', 'now') AS INTEGER), CAST(strftime('%s', 'now') AS INTEGER), 1, 1, 1);
    `);
  },
};
