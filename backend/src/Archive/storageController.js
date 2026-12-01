// The storage controller (gw-archive/2, docs/ARCHIVE_PROTOCOL.md "Storage
// controller"; docs/DATA_RETENTION.md "Archive-gated retention").
//
// Production protects its disk by pausing Auction House ingestion, never
// by deleting history no quorum of replicas holds. This module is the
// decision and the plan; storageControllerRunner.js runs them on a timer
// with metrics sampled off the request thread (storageControllerMetrics.js).
//
//   evaluateStorageController   pure: metrics + previous state → next state
//                               and the ingestion gate. No clock, no I/O.
//   pruneProtectedMarketDataInDatabase / storagePruneTasks
//                               bounded, archive-gated retention of the gated
//                               tables (series, raw log). Current prices
//                               (market_summaries) are never touched.
//   readStorageControllerStateInDatabase / writeStorageControllerStateInDatabase
//                               the persisted decision (migration 29).
//
// States, least to most restrictive: normal → throttled → paused. A worse
// signal moves the state up at once; a state is left (one level at a time)
// only once every signal has been past its *exit* threshold (on the safe
// side of its enter threshold: hysteresis) continuously for the cooldown,
// and the state has been held at least that long (minimum dwell). A
// signal that keeps swinging back restarts the calm period, so a sawtooth
// keeps the restrictive state instead of flapping.
import { CONTROLLER_STALE_SECONDS } from "./ingestionGate.js";
import { archiveProtectedPredicate, archiveProtectionInDatabase } from "./ledger.js";
import { GATED_TABLES, retentionTargetsInDatabase, runRawPruneBatchInDatabase } from "./storageControllerRetention.js";
import { marketItemRangesInDatabase, runSeriesPruneStepInDatabase, seriesPruneSteps } from "../Market/marketSeries.js";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

export const CONTROLLER_STATES = Object.freeze(["normal", "throttled", "paused"]);
const LEVEL = Object.freeze({ normal: 0, throttled: 1, paused: 2 });

// Thresholds. "Free" is *effective* free: filesystem free + reusable
// SQLite pages − the reserve kept for non-Auction-House functionality.
// Runway: effective free ÷ ingestion rate. WAL: the -wal file (a passive
// checkpoint is requested above walCheckpointBytes). Backlog: archive bytes
// not yet held by every required replica (unreplicated batch payloads +
// unsealed rows); it pauses ingestion only while replicas are away, and
// throttles at most while they are online but behind.
//
// On the 15 GiB production disk with the 2 GiB reserve: throttled below
// 3 GiB effective free (left above 4 GiB), paused below 1 GiB (left above
// 2 GiB).
export const DEFAULT_CONTROLLER_CONFIG = Object.freeze({
  reserveBytes: 2 * GiB,
  throttleEnterFreeBytes: 3 * GiB,
  throttleExitFreeBytes: 4 * GiB,
  pauseEnterFreeBytes: 1 * GiB,
  pauseExitFreeBytes: 2 * GiB,
  throttleEnterRunwayHours: 72,
  throttleExitRunwayHours: 120,
  pauseEnterRunwayHours: 24,
  pauseExitRunwayHours: 48,
  walCheckpointBytes: 256 * MiB,
  walThrottleEnterBytes: 1 * GiB,
  walThrottleExitBytes: 512 * MiB,
  walPauseEnterBytes: 3 * GiB,
  walPauseExitBytes: 1536 * MiB,
  backlogThrottleEnterBytes: 1 * GiB,
  backlogThrottleExitBytes: 768 * MiB,
  backlogPauseEnterBytes: 2 * GiB,
  backlogPauseExitBytes: 1536 * MiB,
  // What the Auction House itself may use (market_* and archive_* tables
  // and indexes, measured every six hours), whatever the disk has free.
  // Pre-migration backups, the nightly snapshot and the live database share
  // the 15 GiB disk, so each byte here can be on it up to four times.
  marketThrottleEnterBytes: 2.5 * GiB,
  marketThrottleExitBytes: 2.25 * GiB,
  marketPauseEnterBytes: 3 * GiB,
  marketPauseExitBytes: 2.75 * GiB,
  // Minimum time in a state before the controller relaxes it by one level.
  cooldownSeconds: 1800,
  // Share of ingestion admitted while throttled: addon uploads are admitted
  // at this share, Blizzard polling intervals are stretched by 1/throttle.
  throttle: 0.5,
  // Replicas that must be online for the backlog not to count as "away"
  // (the prune quorum; metrics.replicasRequired overrides it when sampled).
  requiredReplicas: 2,
});

// [enter, exit] pairs and their direction: "below" (lower is worse) or
// "above" (higher is worse).
const SIGNALS = Object.freeze([
  { name: "effectiveFreeBytes", reason: "disk_low", worse: "below", pause: ["pauseEnterFreeBytes", "pauseExitFreeBytes"], throttle: ["throttleEnterFreeBytes", "throttleExitFreeBytes"] },
  { name: "runwayHours", reason: "runway_short", worse: "below", pause: ["pauseEnterRunwayHours", "pauseExitRunwayHours"], throttle: ["throttleEnterRunwayHours", "throttleExitRunwayHours"] },
  { name: "walBytes", reason: "wal_large", worse: "above", pause: ["walPauseEnterBytes", "walPauseExitBytes"], throttle: ["walThrottleEnterBytes", "walThrottleExitBytes"] },
  { name: "archiveBacklogBytes", reason: "archive_backlog", worse: "above", pause: ["backlogPauseEnterBytes", "backlogPauseExitBytes"], throttle: ["backlogThrottleEnterBytes", "backlogThrottleExitBytes"] },
  { name: "marketBytes", reason: "market_budget", worse: "above", pause: ["marketPauseEnterBytes", "marketPauseExitBytes"], throttle: ["marketThrottleEnterBytes", "marketThrottleExitBytes"] },
]);

const finite = (value) => typeof value === "number" && Number.isFinite(value);

// Configuration from the environment: ARCHIVE_RESERVE_BYTES,
// ARCHIVE_CONTROLLER_COOLDOWN_SECONDS, ARCHIVE_CONTROLLER_THROTTLE, and
// ARCHIVE_CONTROLLER_CONFIG (JSON object of any keys above). A pair whose
// exit is not on the safe side of its enter threshold falls back to its
// defaults.
export function storageControllerConfig(env = process.env) {
  const config = { ...DEFAULT_CONTROLLER_CONFIG };
  try {
    const extra = JSON.parse(env.ARCHIVE_CONTROLLER_CONFIG || "{}");
    for (const [key, value] of Object.entries(extra && typeof extra === "object" ? extra : {})) {
      if (key in config && finite(Number(value)) && Number(value) >= 0) config[key] = Number(value);
    }
  } catch {
    // Unparsable: defaults.
  }
  const number = (name) => (env[name] === undefined || env[name] === "" ? null : Number(env[name]));
  if (finite(number("ARCHIVE_RESERVE_BYTES")) && number("ARCHIVE_RESERVE_BYTES") >= 0) config.reserveBytes = number("ARCHIVE_RESERVE_BYTES");
  if (finite(number("ARCHIVE_CONTROLLER_COOLDOWN_SECONDS")) && number("ARCHIVE_CONTROLLER_COOLDOWN_SECONDS") >= 0) config.cooldownSeconds = number("ARCHIVE_CONTROLLER_COOLDOWN_SECONDS");
  if (finite(number("ARCHIVE_CONTROLLER_THROTTLE")) && number("ARCHIVE_CONTROLLER_THROTTLE") > 0 && number("ARCHIVE_CONTROLLER_THROTTLE") <= 1) config.throttle = number("ARCHIVE_CONTROLLER_THROTTLE");
  return validateControllerConfig(config);
}

export function validateControllerConfig(config) {
  const out = { ...DEFAULT_CONTROLLER_CONFIG, ...config };
  for (const signal of SIGNALS) {
    for (const pair of [signal.pause, signal.throttle]) {
      const [enter, exit] = pair;
      const safe = signal.worse === "below" ? out[exit] > out[enter] : out[exit] < out[enter];
      if (!safe) {
        out[enter] = DEFAULT_CONTROLLER_CONFIG[enter];
        out[exit] = DEFAULT_CONTROLLER_CONFIG[exit];
      }
    }
  }
  if (!(out.throttle > 0 && out.throttle <= 1)) out.throttle = DEFAULT_CONTROLLER_CONFIG.throttle;
  return Object.freeze(out);
}

// What the decision reads, derived from raw metrics. Unknown inputs are
// null and never relax the state.
export function controllerSignals(metrics, config = DEFAULT_CONTROLLER_CONFIG, previous = null) {
  const m = metrics || {};
  const fsKnown = finite(m.filesystemFreeBytes);
  const effectiveFreeBytes = fsKnown ? m.filesystemFreeBytes + (finite(m.reusableBytes) ? m.reusableBytes : 0) - config.reserveBytes : null;
  // While restricted, ingestion is (partly) off, so the measured rate falls;
  // the rate seen while normal still decides when it is safe to resume.
  const measured = finite(m.ingestionBytesPerHour) ? Math.max(0, m.ingestionBytesPerHour) : null;
  const reference = previous && previous.state !== "normal" && finite(previous.referenceRateBytesPerHour) ? previous.referenceRateBytesPerHour : 0;
  const rate = measured === null ? (reference || null) : Math.max(measured, reference);
  const runwayHours = effectiveFreeBytes === null ? null : rate ? Math.max(0, effectiveFreeBytes) / rate : Infinity;
  const required = finite(m.replicasRequired) ? m.replicasRequired : config.requiredReplicas;
  const replicasAway = finite(m.replicasOnline) ? m.replicasOnline < required : true;
  return {
    effectiveFreeBytes,
    runwayHours,
    walBytes: finite(m.walBytes) ? m.walBytes : null,
    archiveBacklogBytes: finite(m.archiveBacklogBytes) ? m.archiveBacklogBytes : null,
    // Undefined: this sample does not report a size. Null: it could not.
    marketBytes: finite(m.marketBytes) || m.marketBytes === undefined ? m.marketBytes : null,
    replicasAway,
    ingestionBytesPerHour: rate,
  };
}

// The level a signal asks for, given the current level: its enter
// thresholds move up, its exit thresholds decide whether a level is kept.
function signalLevel(signal, value, current, config) {
  if (value === undefined) return 0;
  if (value === null) return current;
  const worse = (threshold) => (signal.worse === "below" ? value < config[threshold] : value > config[threshold]);
  const enter = worse(signal.pause[0]) ? 2 : worse(signal.throttle[0]) ? 1 : 0;
  const hold = current >= 2 && worse(signal.pause[1]) ? 2 : current >= 1 && worse(signal.throttle[1]) ? 1 : 0;
  return Math.max(enter, hold);
}

const GATES = Object.freeze({
  normal: (config) => ({ blizzard: true, addon: true, throttle: 1 }),
  throttled: (config) => ({ blizzard: true, addon: true, throttle: config.throttle }),
  paused: () => ({ blizzard: false, addon: false, throttle: 0 }),
});

// The storage gate of a state, before administrator controls.
export function storageGateFor(state, reason, config = DEFAULT_CONTROLLER_CONFIG) {
  const name = CONTROLLER_STATES.includes(state) ? state : "paused";
  return { ...GATES[name](config), state: name, reason: String(reason || name) };
}

// Administrator controls only ever close the gate further: a source an
// administrator turned off (or a kill switch) stays off whatever storage
// allows. `admin` null: the storage decision alone.
export function composeGate(gate, admin) {
  if (!admin) return gate;
  const killed = Boolean(admin.killSwitch);
  return { ...gate, blizzard: gate.blizzard && !killed && admin.blizzard === true, addon: gate.addon && !killed && admin.addon === true };
}

// Pure decision. `state` is the previous persisted state (null on first
// run), `now` Unix seconds. Returns the next state (to persist) and the
// gate (storage decision composed with `admin`).
export function evaluateStorageController({ metrics, state = null, config = DEFAULT_CONTROLLER_CONFIG, admin = null, now }) {
  const settings = validateControllerConfig(config);
  const previous = state && CONTROLLER_STATES.includes(state.state) ? state : null;
  const current = previous ? LEVEL[previous.state] : 0;
  const since = previous && finite(previous.since) ? previous.since : now;
  const signals = controllerSignals(metrics, settings, previous);
  let target = 0;
  let cause = "ok";
  const levels = {};
  for (const signal of SIGNALS) {
    let level = signalLevel(signal, signals[signal.name], current, settings);
    // A backlog pauses only while replicas are away; with them online it
    // throttles at most (they are behind, not gone).
    if (signal.name === "archiveBacklogBytes" && !signals.replicasAway) level = Math.min(level, 1);
    levels[signal.name] = level;
    if (level > target) {
      target = level;
      cause = signal.name === "archiveBacklogBytes" && signals.replicasAway ? "archive_backlog_replicas_away" : signal.reason;
    }
  }
  // Auction House size not measured for a day: the cap cannot be kept.
  if (metrics?.marketSizeUnknown) {
    target = LEVEL.paused;
    cause = "market_size_unknown";
  }
  const sampled = metrics != null && signals.effectiveFreeBytes !== null;
  const lastSampleAt = sampled ? now : previous?.lastSampleAt ?? previous?.updatedAt ?? now;
  if (!sampled) {
    // No usable sample: hold (never relax on missing data), and pause once
    // the last one is too old to say anything about the disk.
    target = Math.max(target, current);
    if (target === current && previous) cause = previous.reason;
    if (now - lastSampleAt > CONTROLLER_STALE_SECONDS) {
      target = LEVEL.paused;
      cause = "metrics_unavailable";
    }
  }
  let level = current;
  let nextSince = since;
  let reason = previous?.reason ?? "ok";
  // Since when the signals have asked for less than the current state,
  // without interruption (null: they do not).
  let calmSince = null;
  if (!previous) {
    level = target;
    nextSince = now;
    reason = target ? cause : "ok";
  } else if (target > current) {
    level = target;
    nextSince = now;
    reason = cause;
  } else if (target < current) {
    calmSince = finite(previous.calmSince) ? previous.calmSince : now;
    if (now - since >= settings.cooldownSeconds && now - calmSince >= settings.cooldownSeconds) {
      level = current - 1;
      nextSince = now;
      // Relaxed one level; the next one needs its own calm period.
      calmSince = level > target ? now : null;
      reason = level === target ? (target ? cause : "recovered") : previous.reason;
    }
  } else if (target > 0) {
    reason = cause;
  }
  const name = CONTROLLER_STATES[level];
  const changed = !previous || name !== previous.state;
  // The ingestion rate to judge the runway by: as measured while normal;
  // while restricted (ingestion partly off) never lower than before.
  const measuredRate = finite(metrics?.ingestionBytesPerHour) ? Math.max(0, metrics.ingestionBytesPerHour) : null;
  const previousRate = finite(previous?.referenceRateBytesPerHour) ? previous.referenceRateBytesPerHour : 0;
  const referenceRateBytesPerHour = name === "normal" ? (measuredRate ?? previousRate) : Math.max(previousRate, measuredRate ?? 0);
  const nextState = {
    state: name,
    reason,
    since: nextSince,
    updatedAt: now,
    lastSampleAt,
    transitions: (previous?.transitions ?? 0) + (previous && changed ? 1 : 0),
    referenceRateBytesPerHour,
    target: CONTROLLER_STATES[target],
    calmSince,
    cooldownUntil: level > 0 ? Math.max(nextSince, calmSince ?? now) + settings.cooldownSeconds : null,
    signals,
    levels,
  };
  return { state: nextState, gate: composeGate(storageGateFor(name, reason, settings), admin), changed };
}

// Persistence (migration 29) ------------------------------------------------------------

const json = (value, fallback) => {
  try { return JSON.parse(value); } catch { return fallback; }
};

export function storageControllerInstalledInDatabase(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'archive_storage_controller'").get());
}

export function readStorageControllerRowInDatabase(db) {
  if (!storageControllerInstalledInDatabase(db)) return null;
  return db.prepare("SELECT * FROM archive_storage_controller WHERE id = 1").get() ?? null;
}

// The previous decision as evaluateStorageController takes it; null before
// the controller has decided anything (the migration's initial row).
export function readStorageControllerStateInDatabase(db) {
  const row = readStorageControllerRowInDatabase(db);
  if (!row || row.reason === "controller_not_started") return null;
  const detail = json(row.detail, {});
  return { state: row.state, reason: row.reason, since: row.since, updatedAt: row.updated_at, transitions: row.transitions,
    referenceRateBytesPerHour: detail.referenceRateBytesPerHour ?? 0, calmSince: detail.calmSince ?? null,
    lastSampleAt: detail.lastSampleAt ?? row.updated_at };
}

export function writeStorageControllerStateInDatabase(db, { state, gate, metrics = null, config = null, extra = {} }) {
  const storage = storageGateFor(state.state, state.reason, config || DEFAULT_CONTROLLER_CONFIG);
  const detail = { referenceRateBytesPerHour: state.referenceRateBytesPerHour ?? 0, calmSince: state.calmSince ?? null, lastSampleAt: state.lastSampleAt ?? null, target: state.target ?? null, cooldownUntil: state.cooldownUntil ?? null,
    signals: state.signals ?? null, levels: state.levels ?? null, metrics, composedGate: gate ?? null, ...extra };
  db.prepare(`INSERT INTO archive_storage_controller (id, state, reason, since, updated_at, blizzard, addon, throttle, transitions, detail)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET state = excluded.state, reason = excluded.reason, since = excluded.since, updated_at = excluded.updated_at,
      blizzard = excluded.blizzard, addon = excluded.addon, throttle = excluded.throttle, transitions = excluded.transitions, detail = excluded.detail`)
    .run(storage.state, storage.reason, state.since, state.updatedAt, storage.blizzard ? 1 : 0, storage.addon ? 1 : 0, storage.throttle, state.transitions ?? 0,
      JSON.stringify(detail, (key, value) => (value === Infinity ? null : value)));
}

export function recordStoragePruneInDatabase(db, { at, result, backoffUntil = null }) {
  db.prepare("UPDATE archive_storage_controller SET last_prune = ?, last_prune_at = ?, prune_backoff_until = ? WHERE id = 1")
    .run(JSON.stringify(result), at, backoffUntil);
}

export function recordStorageCheckpointInDatabase(db, { at, result }) {
  const row = readStorageControllerRowInDatabase(db);
  const detail = json(row?.detail, {});
  db.prepare("UPDATE archive_storage_controller SET last_checkpoint_at = ?, detail = ? WHERE id = 1").run(at, JSON.stringify({ ...detail, checkpoint: result }));
}

export function recordStorageControllerErrorInDatabase(db, message) {
  db.prepare("UPDATE archive_storage_controller SET last_error = ? WHERE id = 1").run(String(message).slice(0, 300));
}

// The administrator's Auction House controls as the controller composes
// them: app_meta market_ingestion_controls, where any truthy killSwitch
// (feat/restore-market-ingestion) turns both sources off. Matches
// readMarketIngestionControls: no saved row means on outside production.
export function readAdminIngestionInDatabase(db, { env = process.env } = {}) {
  const row = db.prepare("SELECT value FROM app_meta WHERE key = 'market_ingestion_controls'").get();
  const stored = json(row?.value, null);
  const initial = !row && env.NODE_ENV !== "production";
  const killSwitch = Boolean(stored?.killSwitch);
  return { blizzard: !killSwitch && (stored?.blizzard === true || initial), addon: !killSwitch && (stored?.addon === true || initial), killSwitch };
}

// Retention of the gated tables ---------------------------------------------------------

const task = (name, run) => ({ name, run });

// Small units of work, each meant for its own short transaction and each
// deleting at most `batchRows` rows: series (finest resolution first, per
// market and item range, coarser-row conditions kept) then the raw log.
// Every DELETE carries the protection predicate (storageControllerRetention).
export function* storagePruneTasks(now, { batchRows = 500, itemPage = 500, env = process.env } = {}) {
  const removed = { hourly: 0, daily: 0, weekly: 0, monthly: 0, raw: 0 };
  const held = { hourly: 0, daily: 0, weekly: 0, monthly: 0 };
  const unprotected = { hourly: 0, daily: 0, weekly: 0, monthly: 0 };
  let batches = 0;
  let maxRowsInTransaction = 0;
  const count = (rows) => {
    batches += 1;
    maxRowsInTransaction = Math.max(maxRowsInTransaction, rows);
  };
  const targets = yield task("retention_targets", (db) => retentionTargetsInDatabase(db, { env }));
  const quorumReady = yield task("protection", (db) => archiveProtectionInDatabase(db, { env }).quorumReady);
  if (!quorumReady) return { removed, held, unprotected, batches, maxRowsInTransaction, skipped: "quorum_not_ready", targets };
  const markets = yield task("markets", (db) => db.prepare(`SELECT market_key FROM market_markets UNION SELECT DISTINCT market_key FROM market_summaries
    ORDER BY market_key`).all().map((row) => row.market_key));
  const ranges = [];
  for (const marketKey of markets) {
    for (const range of yield task("item_ranges", (db) => marketItemRangesInDatabase(db, marketKey, itemPage))) ranges.push({ marketKey, range });
  }
  for (const step of seriesPruneSteps(now, { targets })) {
    for (const { marketKey, range } of ranges) {
      for (;;) {
        const result = yield task(`prune_${step.name}`, (db) => runSeriesPruneStepInDatabase(db, step, marketKey, range, { limit: batchRows, env }));
        count(result.removed);
        removed[step.name] += result.removed;
        if (result.removed < batchRows) {
          held[step.name] += result.held;
          unprotected[step.name] += result.unprotected;
          break;
        }
      }
    }
  }
  const cutoff = now - targets.rawHours * 3600;
  for (let cursor = 0; ;) {
    const result = yield task("prune_raw", (db) => runRawPruneBatchInDatabase(db, { cutoff, afterRawId: cursor, limit: batchRows, env }));
    count(result.removed);
    removed.raw += result.removed;
    cursor = result.cursor;
    if (result.done) break;
  }
  return { removed, held, unprotected, batches, maxRowsInTransaction, skipped: null, targets };
}

function runAll(db, tasks) {
  let next = tasks.next();
  while (!next.done) next = tasks.next(next.value.run(db));
  return next.value;
}

// The whole gated prune in the caller's transaction (tests, tools). The
// runner (storageControllerRunner.js) runs the same tasks one transaction
// each, yielding in between.
export function pruneProtectedMarketDataInDatabase(db, { now = Math.floor(Date.now() / 1000), batchRows = 500, env = process.env } = {}) {
  return runAll(db, storagePruneTasks(now, { batchRows, env }));
}

// Rows per gated table and how many of them are protected (every required
// replica holds their current revision). Reads every row: only ever called
// from the metrics worker, never on the request thread.
export function protectedRowCountsInDatabase(db, { env = process.env } = {}) {
  const protection = archiveProtectionInDatabase(db, { env });
  const predicate = archiveProtectedPredicate(protection);
  const out = {};
  for (const table of Object.keys(GATED_TABLES)) {
    const row = predicate === "0"
      ? { n: db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, p: 0 }
      : db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(${predicate}), 0) AS p FROM ${table}`).get();
    out[table] = { rows: Number(row.n), protected: Number(row.p), unprotected: Number(row.n) - Number(row.p) };
  }
  return out;
}
