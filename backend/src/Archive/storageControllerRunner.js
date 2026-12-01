// The storage controller's loop: sample metrics (off the request thread),
// decide (pure evaluateStorageController), persist the decision (one short
// transaction), request a passive WAL checkpoint when the WAL is large,
// and, only with ARCHIVE_RETENTION=on, prune protected rows in bounded
// batches (one short transaction per batch, the event loop free between).
// Started by index.js with the other background services
// (ARCHIVE_STORAGE_CONTROLLER=off disables it); tests call
// runStorageControllerTick with injected metrics and clocks.
//
// SQLITE_BUSY (another connection holds the write lock past busy_timeout)
// never crashes the loop: a busy decision write keeps the last persisted
// gate, a busy prune backs off exponentially (60 s doubling to an hour).
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { withGuildDatabase, withGuildTransaction } from "../Data/database.js";
import { storageControllerEnabled } from "./ingestionGate.js";
import {
  evaluateStorageController,
  readAdminIngestionInDatabase,
  readStorageControllerRowInDatabase,
  readStorageControllerStateInDatabase,
  recordStorageCheckpointInDatabase,
  recordStorageControllerErrorInDatabase,
  recordStoragePruneInDatabase,
  storageControllerConfig,
  storagePruneTasks,
  writeStorageControllerStateInDatabase,
} from "./storageController.js";
import { archiveRetentionEnabled, isBusyError } from "./storageControllerRetention.js";

export const RUNNER_DEFAULTS = Object.freeze({
  delayMs: 45_000,
  intervalMs: 60_000,
  // Rows per prune transaction and prune transactions per tick.
  batchRows: 500,
  maxPruneBatches: 200,
  // Per-table protected/unprotected counts (full scans, in the worker).
  rowCountsEverySeconds: 1800,
  checkpointEverySeconds: 300,
  // The Auction House's size: measured this often (kept across restarts),
  // tried again this soon after a failure, and trusted this long.
  marketSizeEverySeconds: 6 * 3600,
  marketSizeRetrySeconds: 1800,
  marketSizeTrustedSeconds: 24 * 3600,
});

const nowSeconds = () => Math.floor(Date.now() / 1000);
const MAX_BACKOFF_SECONDS = 3600;

export function pruneBackoffSeconds(failures) {
  return Math.min(MAX_BACKOFF_SECONDS, 60 * 2 ** Math.max(0, failures - 1));
}

// Mutable state the loop keeps between ticks (in memory: a restart simply
// starts the prune plan again; it is idempotent).
export function createRunnerMemory() {
  return { tasks: null, pending: undefined, partial: null, busyFailures: 0, backoffUntil: 0, lastRowCountsAt: 0, lastCheckpointAt: 0, marketSize: undefined, marketSizeTriedAt: 0 };
}

// The last measured Auction House size ({ bytes, at }), or null.
function savedMarketSize() {
  try {
    const saved = JSON.parse(withGuildDatabase(readStorageControllerRowInDatabase)?.detail || "{}").marketSize;
    return Number.isFinite(saved?.bytes) && Number.isFinite(saved?.at) ? saved : null;
  } catch {
    return null;
  }
}

function tryWrite(transaction, run) {
  try {
    return { ok: true, value: transaction(run) };
  } catch (error) {
    if (isBusyError(error)) return { ok: false, busy: true };
    throw error;
  }
}

async function prune({ now, memory, transaction, yieldFn, batchRows, maxPruneBatches, env }) {
  if (now < memory.backoffUntil) return { skipped: "backoff", backoffUntil: memory.backoffUntil };
  if (!memory.tasks) {
    memory.tasks = storagePruneTasks(now, { batchRows, env });
    memory.pending = undefined;
    memory.partial = { startedAt: now, batches: 0, maxRowsInTransaction: 0, removed: 0 };
  }
  let batches = 0;
  for (;;) {
    const next = memory.tasks.next(memory.pending);
    if (next.done) {
      const result = { ...next.value, startedAt: memory.partial.startedAt, finishedAt: now, more: false };
      memory.tasks = null;
      memory.pending = undefined;
      return result;
    }
    let outcome;
    try {
      outcome = transaction(next.value.run);
    } catch (error) {
      if (!isBusyError(error)) {
        memory.tasks = null;
        throw error;
      }
      // The plan cannot resume a task that never ran: start over later.
      memory.tasks = null;
      memory.busyFailures += 1;
      memory.backoffUntil = now + pruneBackoffSeconds(memory.busyFailures);
      return { busy: true, task: next.value.name, backoffUntil: memory.backoffUntil, batches, more: true };
    }
    memory.busyFailures = 0;
    memory.pending = outcome;
    if (next.value.name.startsWith("prune_")) {
      batches += 1;
      const removed = Number(outcome?.removed ?? 0);
      memory.partial.batches += 1;
      memory.partial.removed += removed;
      memory.partial.maxRowsInTransaction = Math.max(memory.partial.maxRowsInTransaction, removed);
      if (batches >= maxPruneBatches) return { ...memory.partial, more: true, batches };
    }
    await yieldFn();
  }
}

export async function runStorageControllerTick({
  now = nowSeconds,
  sample,
  memory = createRunnerMemory(),
  env = process.env,
  config = storageControllerConfig(env),
  retention = archiveRetentionEnabled(env),
  transaction = withGuildTransaction,
  yieldFn = yieldToEventLoop,
  batchRows = RUNNER_DEFAULTS.batchRows,
  maxPruneBatches = RUNNER_DEFAULTS.maxPruneBatches,
  rowCountsEverySeconds = RUNNER_DEFAULTS.rowCountsEverySeconds,
  log = console,
} = {}) {
  const at = now();
  const result = { at, state: null, gate: null, changed: false, metrics: null, checkpoint: null, prune: null, busy: false, error: null };
  const countRows = at - memory.lastRowCountsAt >= rowCountsEverySeconds;
  if (memory.marketSize === undefined) memory.marketSize = savedMarketSize();
  const measureMarket = (!memory.marketSize || at - memory.marketSize.at >= RUNNER_DEFAULTS.marketSizeEverySeconds)
    && at - memory.marketSizeTriedAt >= RUNNER_DEFAULTS.marketSizeRetrySeconds;
  if (measureMarket) memory.marketSizeTriedAt = at;
  let metrics = null;
  try {
    metrics = await sample({ checkpoint: false, countRows, measureMarket });
    if (countRows) memory.lastRowCountsAt = at;
    if (metrics && "marketBytes" in metrics) {
      if (measureMarket && Number.isFinite(metrics.marketBytes)) memory.marketSize = { bytes: metrics.marketBytes, at };
      const known = memory.marketSize && at - memory.marketSize.at <= RUNNER_DEFAULTS.marketSizeTrustedSeconds;
      metrics = { ...metrics, marketBytes: known ? memory.marketSize.bytes : null, marketSizeUnknown: !known };
    }
  } catch (error) {
    result.error = `metrics: ${String(error.message || error).slice(0, 200)}`;
  }
  result.metrics = metrics;
  // A large WAL: request a passive checkpoint (rate-limited).
  if (metrics && metrics.walBytes >= config.walCheckpointBytes && at - memory.lastCheckpointAt >= RUNNER_DEFAULTS.checkpointEverySeconds) {
    memory.lastCheckpointAt = at;
    try {
      const after = await sample({ checkpoint: true, countRows: false });
      result.checkpoint = after.checkpoint ?? null;
      if (after.walBytes !== undefined) metrics = { ...metrics, walBytes: after.walBytes };
    } catch (error) {
      result.checkpoint = { error: String(error.message || error).slice(0, 200) };
    }
  }
  const rowCounts = metrics?.rowCounts ?? null;
  const decided = tryWrite(transaction, (db) => {
    const previous = readStorageControllerStateInDatabase(db);
    const admin = readAdminIngestionInDatabase(db, { env });
    const decision = evaluateStorageController({ metrics, state: previous, config, admin, now: at });
    const prior = readStorageControllerRowInDatabase(db);
    const priorDetail = prior ? JSON.parse(prior.detail || "{}") : {};
    // Kept across ticks: the last row counts and the last checkpoint.
    const keepCounts = rowCounts ?? priorDetail.rowCounts ?? null;
    const { rowCounts: _ignored, ...lean } = metrics || {};
    writeStorageControllerStateInDatabase(db, { state: decision.state, gate: decision.gate, metrics: metrics ? lean : null, config,
      extra: { rowCounts: keepCounts, marketSize: memory.marketSize ?? null, checkpoint: priorDetail.checkpoint ?? null, retention: retention ? "on" : "off", error: result.error } });
    if (result.checkpoint) recordStorageCheckpointInDatabase(db, { at, result: result.checkpoint });
    return { decision, previous };
  });
  if (!decided.ok) {
    result.busy = true;
  } else {
    const { decision, previous } = decided.value;
    result.state = decision.state;
    result.gate = decision.gate;
    result.changed = decision.changed;
    if (decision.changed) {
      log.info?.(JSON.stringify({ event: "archive_storage_controller", from: previous?.state ?? null, to: decision.state.state, reason: decision.state.reason,
        effectiveFreeBytes: decision.state.signals.effectiveFreeBytes, walBytes: decision.state.signals.walBytes, backlogBytes: decision.state.signals.archiveBacklogBytes }));
    }
  }
  if (retention) {
    try {
      result.prune = await prune({ now: at, memory, transaction, yieldFn, batchRows, maxPruneBatches, env });
      if (result.prune.busy) result.busy = true;
      if (!result.prune.skipped) {
        tryWrite(transaction, (db) => recordStoragePruneInDatabase(db, { at, result: result.prune, backoffUntil: memory.backoffUntil || null }));
      }
    } catch (error) {
      result.error = `prune: ${String(error.message || error).slice(0, 200)}`;
      tryWrite(transaction, (db) => recordStorageControllerErrorInDatabase(db, result.error));
    }
  }
  return result;
}

export function startStorageController({ sample, enabled = () => storageControllerEnabled(), log = console, ...options } = {}) {
  const config = { ...RUNNER_DEFAULTS, ...options };
  const memory = createRunnerMemory();
  let stopped = false;
  let timer = null;
  let running = false;
  const schedule = (delay) => {
    if (stopped) return;
    timer = setTimeout(tick, delay);
    timer.unref?.();
  };
  async function tick() {
    if (stopped || running) return;
    running = true;
    let more = false;
    try {
      if (enabled()) {
        const result = await runStorageControllerTick({ ...config, sample, memory, log });
        more = Boolean(result.prune?.more && !result.prune?.busy);
        if (result.error) log.error?.(JSON.stringify({ event: "archive_storage_controller_error", error: result.error }));
        if (result.prune && !result.prune.skipped && (result.prune.removed || result.prune.busy)) {
          log.info?.(JSON.stringify({ event: "archive_storage_prune", ...result.prune, targets: undefined }));
        }
      }
    } catch (error) {
      log.error?.("Storage controller tick failed", error);
    } finally {
      running = false;
      schedule(more ? Math.min(5_000, config.intervalMs) : config.intervalMs);
    }
  }
  schedule(config.delayMs);
  return () => { stopped = true; clearTimeout(timer); };
}
