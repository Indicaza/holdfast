// What administrators see of the storage controller (Sync Console:
// GET /api/admin/guildweaver/archive/storage; storage observatory:
// GET /api/admin/storage/archive). Cheap: one row, a few pragmas and the
// protection mask. Per-table protected/unprotected counts are the ones the
// metrics worker last collected (every half hour), never counted here.
import { withGuildDatabase } from "../Data/database.js";
import { archiveProtectionInDatabase } from "./ledger.js";
import { CONTROLLER_STALE_SECONDS, readArchiveIngestionGateInDatabase, storageControllerEnabled } from "./ingestionGate.js";
import { readAdminIngestionInDatabase, readStorageControllerRowInDatabase, storageControllerConfig } from "./storageController.js";
import { archiveRetentionEnabled, retentionTargetsInDatabase } from "./storageControllerRetention.js";

const json = (value, fallback) => {
  try { return JSON.parse(value); } catch { return fallback; }
};

export function readStorageControllerStatusInDatabase(db, { env = process.env, now = Math.floor(Date.now() / 1000) } = {}) {
  const row = readStorageControllerRowInDatabase(db);
  const detail = json(row?.detail, {});
  const config = storageControllerConfig(env);
  const protection = archiveProtectionInDatabase(db, { env });
  return {
    enabled: storageControllerEnabled(env),
    installed: Boolean(row),
    state: row?.state ?? null,
    reason: row?.reason ?? null,
    since: row?.since ?? null,
    updatedAt: row?.updated_at ?? null,
    // A runner that stopped deciding closes the gate (ingestionGate.js).
    stale: row ? now - row.updated_at > CONTROLLER_STALE_SECONDS : null,
    transitions: row?.transitions ?? 0,
    target: detail.target ?? null,
    cooldownUntil: detail.cooldownUntil ?? null,
    gate: readArchiveIngestionGateInDatabase(db, { env, now }),
    admin: readAdminIngestionInDatabase(db, { env }),
    // Effective ingestion = admin AND hold AND gate; this is the last
    // composition the controller computed.
    effective: detail.composedGate ?? null,
    signals: detail.signals ?? null,
    levels: detail.levels ?? null,
    metrics: detail.metrics ?? null,
    thresholds: config,
    protection,
    retention: { automatic: archiveRetentionEnabled(env) ? "on" : "off", targets: retentionTargetsInDatabase(db, { env }) },
    rows: detail.rowCounts ?? null,
    lastPrune: row?.last_prune ? { at: row.last_prune_at, ...json(row.last_prune, {}) } : null,
    pruneBackoffUntil: row?.prune_backoff_until ?? null,
    lastCheckpoint: row?.last_checkpoint_at ? { at: row.last_checkpoint_at, ...(detail.checkpoint ?? {}) } : null,
    lastError: row?.last_error ?? null,
    note: "Observations missed while ingestion is paused cannot be guaranteed recoverable (docs/DATA_RETENTION.md).",
  };
}

export function readStorageControllerStatus(options = {}) {
  return withGuildDatabase((db) => readStorageControllerStatusInDatabase(db, options));
}
