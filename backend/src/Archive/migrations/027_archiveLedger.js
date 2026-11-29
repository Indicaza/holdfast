// Migration 27 (feat/archive-ledger): the archive ledger of gw-archive/2
// (docs/ARCHIVE_PROTOCOL.md, "Ledger model").
//
// - archive_journal: one row, the global journal sequence. Every data change
//   of a prune-gated row takes the next sequence inside the writing
//   transaction (triggers below), so sequences become visible in commit
//   order. Sequence 1 is "before the ledger": the first change gets 2, and
//   archive_rev = 1 therefore always means a pre-ledger row.
// - The ledger starts dormant (archive_journal.active_from NULL): no row is
//   marked pending (archive_seq stays NULL), so nothing is indexed as backlog
//   while no replica consumes it, and the triggers do no work at all except
//   on rows a legacy attestation already credited (archive_mask <> 0), whose
//   change takes a new revision and clears the bits. Before activation no
//   batch exists, so a dormant row's revision only has to be exact where a
//   replica's bit names it.
//   The first sealing run activates it (Archive/ledger.js): every row whose
//   revision predates activation is then sealed once by the backfill walk,
//   every later change by the delta path.
// - archive_rev / archive_seq / archive_mask on the four series tables,
//   added with ALTER TABLE ADD COLUMN (constant defaults: no table rewrite).
// - Triggers: AFTER INSERT and AFTER UPDATE OF <data columns> journal the
//   change (archive_rev = archive_seq = s, archive_mask = 0). The UPDATE
//   trigger only fires when a data column really changed (WHEN clause), so
//   no-op upserts keep their revision and their replicas. The triggers' own
//   write touches archive_* columns only, which are not in the UPDATE OF
//   list, so a trigger never re-fires on itself (recursive_triggers is off
//   as well). DELETE has no trigger: pruning never bumps a revision.
// - Weekly and monthly roll-ups rewrite rows with INSERT OR REPLACE. A
//   REPLACE deletes and re-inserts; without help every roll-up would give
//   unchanged rows a new revision and throw their replicas away. A BEFORE
//   INSERT trigger stashes the ledger columns of an existing row whose data
//   is identical to the new row, and the AFTER INSERT trigger restores them.
// - market_raw_observations: the append-only raw log (dataset ah-raw), one
//   row per accepted snapshot part (or byte-bounded piece of one), items
//   gzip-compressed. Revision is always 1; updates of its data are refused.
// - archive_batches, archive_receipts, archive_attestations,
//   archive_replicas, plus the ledger's own walk state (backfill and current
//   snapshots, created on activation). No foreign keys to tables of
//   migrations 28-30.
//
// Data columns are read from the schema when the migration runs. A later
// migration that adds a data column to a series table must recreate that
// table's triggers (ledgerTriggerSql in this file does it).

export const LEDGER_SERIES_TABLES = Object.freeze([
  { table: "market_series_hourly", period: "hour", replace: false },
  { table: "market_series_daily", period: "day", replace: false },
  { table: "market_series_weekly", period: "week", replace: true },
  { table: "market_series_monthly", period: "month", replace: true },
]);

const KEY_COLUMNS = ["market_key", "item_key", "source_type"];

export function dataColumns(db, table) {
  return db.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid").all(table)
    .map((row) => row.name).filter((name) => !name.startsWith("archive_"));
}

const NEXT_SEQ = "(SELECT seq FROM archive_journal WHERE id = 1)";
// The new revision, pending only once the ledger is active, in one lookup.
const JOURNALED = "(SELECT seq, CASE WHEN active_from IS NULL THEN NULL ELSE seq END, 0 FROM archive_journal WHERE id = 1)";
const ACTIVE = "(SELECT active_from FROM archive_journal WHERE id = 1) IS NOT NULL";
// Pending only once the ledger is active.
const PENDING_SEQ = "(SELECT CASE WHEN active_from IS NULL THEN NULL ELSE seq END FROM archive_journal WHERE id = 1)";

export function ledgerTriggerSql(db, { table, period, replace }) {
  const columns = dataColumns(db, table);
  const key = [...KEY_COLUMNS, period];
  const match = (left, right) => key.map((column) => `${left}${column} = ${right}.${column}`).join(" AND ");
  const changed = columns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ");
  const statements = [
    `DROP TRIGGER IF EXISTS ${table}_archive_insert`,
    `DROP TRIGGER IF EXISTS ${table}_archive_update`,
    `DROP TRIGGER IF EXISTS ${table}_archive_replace`,
  ];
  if (replace) {
    const stashKey = (right, s = "s") => `${s}.tbl = '${table}' AND ${s}.market_key = ${right}.market_key AND ${s}.item_key = ${right}.item_key
        AND ${s}.source_type = ${right}.source_type AND ${s}.period = ${right}.${period}`;
    const identical = columns.map((column) => `o.${column} IS NEW.${column}`).join(" AND ");
    statements.push(`CREATE TRIGGER ${table}_archive_replace BEFORE INSERT ON ${table} BEGIN
      DELETE FROM archive_replace_stash WHERE ${stashKey("NEW", "archive_replace_stash")};
      INSERT INTO archive_replace_stash (tbl, market_key, item_key, source_type, period, rev, seq, mask)
        SELECT '${table}', o.market_key, o.item_key, o.source_type, o.${period}, o.archive_rev, o.archive_seq, o.archive_mask
        FROM ${table} o WHERE ${match("o.", "NEW")} AND ${identical};
    END`);
    statements.push(`CREATE TRIGGER ${table}_archive_insert AFTER INSERT ON ${table}
    WHEN ${ACTIVE} OR EXISTS (SELECT 1 FROM archive_replace_stash AS s WHERE ${stashKey("NEW")}) BEGIN
      UPDATE archive_journal SET seq = seq + 1 WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM archive_replace_stash AS s WHERE ${stashKey("NEW")});
      UPDATE ${table} SET
        archive_rev = COALESCE((SELECT s.rev FROM archive_replace_stash AS s WHERE ${stashKey("NEW")}), ${NEXT_SEQ}),
        archive_seq = CASE WHEN EXISTS (SELECT 1 FROM archive_replace_stash AS s WHERE ${stashKey("NEW")})
          THEN (SELECT s.seq FROM archive_replace_stash AS s WHERE ${stashKey("NEW")}) ELSE ${PENDING_SEQ} END,
        archive_mask = COALESCE((SELECT s.mask FROM archive_replace_stash AS s WHERE ${stashKey("NEW")}), 0)
      WHERE ${match("", "NEW")};
      DELETE FROM archive_replace_stash WHERE ${stashKey("NEW", "archive_replace_stash")};
    END`);
  } else {
    statements.push(`CREATE TRIGGER ${table}_archive_insert AFTER INSERT ON ${table} WHEN ${ACTIVE} BEGIN
      UPDATE archive_journal SET seq = seq + 1 WHERE id = 1;
      UPDATE ${table} SET (archive_rev, archive_seq, archive_mask) = ${JOURNALED} WHERE ${match("", "NEW")};
    END`);
  }
  statements.push(`CREATE TRIGGER ${table}_archive_update AFTER UPDATE OF ${columns.join(", ")} ON ${table}
    WHEN (${changed}) AND (OLD.archive_mask <> 0 OR ${ACTIVE}) BEGIN
      UPDATE archive_journal SET seq = seq + 1 WHERE id = 1;
      UPDATE ${table} SET (archive_rev, archive_seq, archive_mask) = ${JOURNALED} WHERE ${match("", "NEW")};
    END`);
  return statements;
}

const RAW_DATA_COLUMNS = ["snapshot_id", "market_key", "source_type", "source_id", "coverage", "scope_key", "contributor_key",
  "observed_at", "received_at", "part", "parts", "item_count", "items"];

export const migration = {
  version: 27,
  name: "archive_ledger",
  up(db) {
    db.exec(`
      CREATE TABLE archive_journal (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        seq INTEGER NOT NULL,
        next_slot INTEGER NOT NULL DEFAULT 0,
        -- Journal sequence and highest raw id when the ledger was activated.
        active_from INTEGER,
        raw_watermark INTEGER,
        activated_at INTEGER
      );
      INSERT INTO archive_journal (id, seq, next_slot) VALUES (1, 1, 0);

      CREATE TABLE archive_replace_stash (
        tbl TEXT NOT NULL,
        market_key TEXT NOT NULL,
        item_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        period TEXT NOT NULL,
        rev INTEGER NOT NULL,
        seq INTEGER,
        mask INTEGER NOT NULL,
        PRIMARY KEY (tbl, market_key, item_key, source_type, period)
      ) WITHOUT ROWID;

      CREATE TABLE market_raw_observations (
        raw_id INTEGER PRIMARY KEY AUTOINCREMENT,
        snapshot_id INTEGER,
        market_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        coverage TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        contributor_key TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        part INTEGER NOT NULL,
        parts INTEGER NOT NULL,
        item_count INTEGER NOT NULL,
        items BLOB NOT NULL,
        archive_rev INTEGER NOT NULL DEFAULT 1 CHECK (archive_rev = 1),
        archive_seq INTEGER,
        archive_mask INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX market_raw_observations_archive_idx ON market_raw_observations(market_key, source_type, archive_seq) WHERE archive_seq IS NOT NULL;
      CREATE INDEX market_raw_observations_received_idx ON market_raw_observations(received_at);
      CREATE INDEX market_raw_observations_partition_idx ON market_raw_observations(market_key, source_type, raw_id);
      CREATE TRIGGER market_raw_observations_archive_insert AFTER INSERT ON market_raw_observations WHEN ${ACTIVE} BEGIN
        UPDATE archive_journal SET seq = seq + 1 WHERE id = 1;
        UPDATE market_raw_observations SET archive_seq = ${PENDING_SEQ} WHERE raw_id = NEW.raw_id;
      END;
      CREATE TRIGGER market_raw_observations_immutable BEFORE UPDATE OF raw_id, ${RAW_DATA_COLUMNS.join(", ")} ON market_raw_observations BEGIN
        SELECT RAISE(ABORT, 'market_raw_observations is append-only');
      END;

      CREATE TABLE archive_replicas (
        replica_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        slot INTEGER NOT NULL UNIQUE CHECK (slot BETWEEN 0 AND 62),
        required INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0, 1)),
        granted_by TEXT NOT NULL,
        granted_at INTEGER NOT NULL,
        revoked_at INTEGER,
        revoked_by TEXT,
        last_seen_at INTEGER
      );
      CREATE UNIQUE INDEX archive_replicas_device_idx ON archive_replicas(device_id) WHERE revoked_at IS NULL;

      CREATE TABLE archive_batches (
        batch_no INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id TEXT NOT NULL UNIQUE,
        dataset TEXT NOT NULL,
        market_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        prev_batch_id TEXT,
        kind TEXT NOT NULL,
        seq_from INTEGER NOT NULL,
        seq_to INTEGER NOT NULL,
        record_count INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        uncompressed_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        sealed_at INTEGER NOT NULL,
        -- Item-key range of a series batch (NULL otherwise): which batches
        -- a legacy attestation can complete (archive ledger, "attested").
        key_from TEXT,
        key_to TEXT,
        receipt_mask INTEGER NOT NULL DEFAULT 0,
        replicated_at INTEGER,
        payload_dropped_at INTEGER,
        UNIQUE (dataset, source_type, market_key, sequence)
      );
      -- Batches whose payload is still stored: the replication backlog plus grace.
      CREATE INDEX archive_batches_held_idx ON archive_batches(batch_no) WHERE payload_dropped_at IS NULL;
      CREATE INDEX archive_batches_keys_idx ON archive_batches(dataset, source_type, market_key, key_from) WHERE payload_dropped_at IS NULL;
      -- Payloads apart from headers, so header scans never read blob pages.
      CREATE TABLE archive_batch_payloads (
        batch_no INTEGER PRIMARY KEY,
        payload BLOB NOT NULL,
        record_index BLOB
      );

      CREATE TABLE archive_receipts (
        replica_id TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        receipt_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        record_count INTEGER NOT NULL,
        credited INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        -- 'ack': the replica downloaded and verified the batch.
        -- 'attested': it already held every record at these revisions
        -- through a legacy attestation; counts exactly like an ack.
        kind TEXT NOT NULL DEFAULT 'ack' CHECK (kind IN ('ack', 'attested')),
        PRIMARY KEY (replica_id, batch_id)
      ) WITHOUT ROWID;
      CREATE INDEX archive_receipts_batch_idx ON archive_receipts(batch_id);
      CREATE INDEX archive_receipts_recent_idx ON archive_receipts(replica_id, received_at);

      CREATE TABLE archive_attestations (
        receipt_id TEXT PRIMARY KEY,
        replica_id TEXT NOT NULL,
        dataset TEXT NOT NULL,
        legacy_dataset TEXT NOT NULL,
        market_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        hold_id TEXT,
        submitted INTEGER NOT NULL,
        matched INTEGER NOT NULL,
        mismatched INTEGER NOT NULL,
        unknown INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX archive_attestations_replica_idx ON archive_attestations(replica_id, dataset, market_key, source_type, created_at);

      -- Rows from before activation, walked once per dataset and market in key order.
      CREATE TABLE archive_backfill (
        dataset TEXT NOT NULL,
        market_key TEXT NOT NULL,
        cursor_item_key TEXT NOT NULL DEFAULT '',
        cursor_source TEXT NOT NULL DEFAULT '',
        cursor_period TEXT,
        rows_seen INTEGER NOT NULL DEFAULT 0,
        records INTEGER NOT NULL DEFAULT 0,
        done_at INTEGER,
        PRIMARY KEY (dataset, market_key)
      ) WITHOUT ROWID;

      -- ah-current: at most one snapshot per market and day.
      CREATE TABLE archive_current_snapshots (
        market_key TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        cursor_item_key TEXT NOT NULL DEFAULT '',
        completed_at INTEGER
      ) WITHOUT ROWID;
    `);
    for (const spec of LEDGER_SERIES_TABLES) {
      const { table } = spec;
      db.exec(`
        ALTER TABLE ${table} ADD COLUMN archive_rev INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE ${table} ADD COLUMN archive_seq INTEGER;
        ALTER TABLE ${table} ADD COLUMN archive_mask INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX ${table}_archive_idx ON ${table}(market_key, source_type, archive_seq) WHERE archive_seq IS NOT NULL;
      `);
      for (const statement of ledgerTriggerSql(db, spec)) db.exec(statement);
    }
  },
};
