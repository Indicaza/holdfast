import { Worker } from "node:worker_threads";
import { beginMarketArchiveWriter, readMarketArchiveHold } from "./marketArchiveHold.js";

import { guildDatabaseFile, withGuildDatabase, withGuildTransaction } from "../Data/database.js";
import { archiveRetentionEnabled } from "../Archive/storageControllerRetention.js";
// The storage controller's gate (Archive/ingestionGate.js): checked next to
// every administrator/hold check below; it only ever restricts.
import { archiveGateAllows, archivePollingStretch } from "../Archive/ingestionGate.js";
import { iconStorageConfig, storeIcons } from "../GameData/iconRegistry.js";
import {
  addMarketSnapshotItemsInDatabase,
  beginMarketSnapshotInDatabase,
  ITEM_LOOKUP_RETRY_SECONDS,
  ensureMarketInDatabase,
  absentMarketItemsInDatabase,
  recordMarketCheckInDatabase,
  ensureItemMetaInDatabase,
  itemsMissingTooltipsInDatabase,
  itemsToLookUpInDatabase,
  lastMarketMaintenanceInDatabase,
  marketMaintenanceTasks,
  markItemsLookedUpInDatabase,
  recordMarketStorageInDatabase,
  settleMarketSnapshotInDatabase,
  syncMarketCatalogInDatabase,
} from "./marketRepository.js";

// Large houses are stored a chunk at a time, letting requests in between,
// so the website never pauses for a whole house.
// 200 items is about 70 ms of writes on a fast disk and well under a second
// on production's (measured 0.5-CPU instance, network disk), far inside the
// platform's five-second health check.
const CHUNK_ITEMS = 200;
const yieldToRequests = () => new Promise((resolve) => setImmediate(resolve));

// Refreshes external market data a little at a time: each tick reads at
// most one house, the most important one that is due. Failures back off
// (5 min doubling to 6 h) and never touch stored data, so the last good
// snapshot keeps being served, marked stale by its age.
//
// Priority: the official API returns whole houses, never single items, so
// favorites cannot make one item refresh sooner. They decide which houses
// refresh first and most often: houses holding items people favorited,
// shop for or look at refresh every interval; houses no one uses refresh
// at a quarter of the rate.
const TICK_MS = 60_000;
const DISCOVER_SECONDS = 6 * 3600;
const MAX_BACKOFF_SECONDS = 6 * 3600;
const IDLE_MULTIPLIER = 4;
// Retention runs every six hours (hourly history is kept 48 hours, so it
// never holds more than 54); roll-ups and reference prices once a day
// within it. With or without a provider (in-game scans need them too).
const MAINTENANCE_SECONDS = 6 * 3600;
const MAINTENANCE_CHECK_MS = 3600_000;
const MAINTENANCE_BATCH_ROWS = 2000;
const ITEM_PAGE = 500;
// The Auction House item index follows the game data every few minutes, a
// bounded batch per transaction (see syncMarketCatalogInDatabase).
const CATALOG_SYNC_MS = 5 * 60_000;
const CATALOG_BATCHES_PER_RUN = 100;
// Listed items without names are looked up every minute, up to 240 a run.
const NAMES_MS = 60_000;
const ITEM_LOOKUP_ERROR_SECONDS = 3600;

function nowSeconds(now) {
  return Math.floor(now() / 1000);
}

export function backoffSeconds(failures) {
  return Math.min(MAX_BACKOFF_SECONDS, 300 * 2 ** Math.max(0, failures - 1));
}

// How much people care about a market right now: favorites, shopping-list
// items and recent item views whose items it has.
export function marketPriorityInDatabase(db, marketKey) {
  return db.prepare(`SELECT
      (SELECT COUNT(*) FROM market_favorites f JOIN market_summaries s ON s.item_id = f.item_id AND s.market_key = ?) * 3
    + (SELECT COUNT(*) FROM market_shopping_list_items i JOIN market_summaries s ON s.item_id = i.item_id AND s.market_key = ?) * 2
    + (SELECT COALESCE(SUM(v.views), 0) FROM market_item_interest v JOIN market_summaries s ON s.item_id = v.item_id AND s.market_key = ?
        WHERE v.day >= date('now', '-7 day')) AS score`).get(marketKey, marketKey, marketKey).score;
}

// `marketAllowed(marketKey)`: the administrator's per-market rollout
// (marketIngestionPolicy.js). A house outside it stays due and is never
// fetched until it is rolled in.
export function createMarketRefresher({ provider, now = () => Date.now(), log = console, enabled = () => true, marketAllowed = () => true } = {}) {
  let lastDiscovery = 0;
  let running = false;
  const stats = { ticks: 0, refreshed: 0, unchanged: 0, failed: 0, skipped: 0 };

  async function discover() {
    if (!enabled() || readMarketArchiveHold() || !archiveGateAllows("blizzard")) return [];
    const markets = [];
    for (const region of provider.config.regions) {
      if (!enabled()) break;
      try {
        markets.push(...await provider.discoverMarkets(region));
      } catch (error) {
        log.warn?.(`[market] ${provider.name} ${region}: could not list auction houses (${error.code || error.message})`);
      }
    }
    if (markets.length && enabled() && !readMarketArchiveHold() && archiveGateAllows("blizzard")) {
      withGuildTransaction((db) => {
        for (const market of markets) {
          ensureMarketInDatabase(db, market);
          db.prepare(`INSERT OR IGNORE INTO market_provider_state (provider, market_key, next_due_at) VALUES (?, ?, 0)`).run(provider.name, market.marketKey);
        }
      });
      lastDiscovery = nowSeconds(now);
    }
    return markets;
  }

  function nextMarket() {
    const at = nowSeconds(now);
    return withGuildDatabase((db) => {
      const due = db.prepare(`SELECT p.*, m.region, m.ruleset_id, m.house_id, m.faction, m.name FROM market_provider_state p
        JOIN market_markets m ON m.market_key = p.market_key WHERE p.provider = ? AND p.next_due_at <= ?`).all(provider.name, at)
        .filter((row) => marketAllowed(row.market_key));
      if (!due.length) return null;
      const ranked = due.map((row) => ({ row, priority: marketPriorityInDatabase(db, row.market_key), neverFetched: !row.last_success_at }))
        .sort((a, b) => Number(b.neverFetched) - Number(a.neverFetched) || b.priority - a.priority || a.row.next_due_at - b.row.next_due_at);
      return ranked[0];
    });
  }

  function finishRun(runId, fields) {
    withGuildDatabase((db) => db.prepare(`UPDATE market_provider_runs SET finished_at = ?, status = ?, http_status = ?, auctions = ?, snapshot_id = ?, error = ?, detail = ?
      WHERE id = ?`).run(nowSeconds(now), fields.status, fields.httpStatus ?? null, fields.auctions ?? null, fields.snapshotId ?? null, fields.error || "", fields.detail || "", runId));
  }

  function endpointState(marketKey) {
    return new Map(withGuildDatabase((db) => db.prepare("SELECT * FROM market_provider_endpoints WHERE provider = ? AND market_key = ?").all(provider.name, marketKey))
      .map((row) => [row.endpoint, row]));
  }

  // Stores one endpoint's answer: a new or unchanged snapshot (in chunks,
  // letting requests in between), a "not modified" check, or a failure.
  // Every outcome is recorded against that endpoint alone.
  async function storeEndpoint(market, result, previous) {
    const at = nowSeconds(now);
    const scope = `api:${result.endpoint}`;
    let outcome = { endpoint: result.endpoint, status: result.status, httpStatus: result.httpStatus ?? null };
    if (result.status === "ok") {
      const input = { market, sourceType: provider.sourceType, sourceId: `${provider.name}:${scope}:${result.lastModified || result.observedAt}`,
        coverage: "full", scope, observedAt: result.observedAt, items: result.items, allowEmpty: result.empty === true, now: at,
        // last_modified is saved only once an answer is stored completely: a
        // generation begun but not saved was cut short and is finished now.
        resume: Boolean(result.lastModified) && previous?.last_modified !== result.lastModified };
      const begun = withGuildTransaction((db) => beginMarketSnapshotInDatabase(db, input));
      for (let start = 0; (begun.status === "recorded" || begun.status === "unchanged") && start < begun.items.length; start += CHUNK_ITEMS) {
        await yieldToRequests();
        withGuildTransaction((db) => addMarketSnapshotItemsInDatabase(db, { ...input, snapshotId: begun.snapshotId, observedAt: begun.observedAt,
          items: begun.items.slice(start, start + CHUNK_ITEMS), mode: begun.status, now: at }));
      }
      // Items gone since the last full snapshot become "none listed", in
      // chunks like the rest: thousands can disappear in an hour (a vanished
      // listing may have been bought, cancelled or expired; it is never
      // counted as a sale). A run cut short is caught up by the next one
      // (absentMarketItemsInDatabase).
      let absent = 0;
      if (begun.status === "recorded") {
        await yieldToRequests();
        const gone = withGuildDatabase((db) => absentMarketItemsInDatabase(db, { snapshotId: begun.snapshotId }));
        for (let start = 0; start < gone.items.length; start += CHUNK_ITEMS) {
          withGuildTransaction((db) => addMarketSnapshotItemsInDatabase(db, { snapshotId: begun.snapshotId, market, sourceType: provider.sourceType,
            coverage: "full", observedAt: gone.observedAt, items: gone.items.slice(start, start + CHUNK_ITEMS), raw: false, now: at }));
          absent += Math.min(CHUNK_ITEMS, gone.items.length - start);
          await yieldToRequests();
        }
        // Items still not listed now belong to this snapshot, so the one
        // before it is no longer referenced and maintenance can drop it.
        if (!gone.waiting) withGuildTransaction((db) => settleMarketSnapshotInDatabase(db, { snapshotId: begun.snapshotId }));
      }
      outcome = { ...outcome, status: begun.status === "empty" ? "empty" : begun.status, snapshotId: begun.snapshotId ?? null, auctions: result.auctions,
        items: begun.items?.length || 0, absent, observedAt: result.observedAt };
    } else if (result.status === "not_modified") {
      withGuildDatabase((db) => recordMarketCheckInDatabase(db, { marketKey: market.marketKey, sourceType: provider.sourceType,
        sourceId: `${provider.name}:${scope}:checked:${at}`, scope, outcome: "not_modified", now: at }));
    } else if (result.status === "failed") {
      outcome.error = result.error;
    }
    const failed = result.status === "failed";
    const changed = outcome.status === "recorded";
    withGuildDatabase((db) => db.prepare(`INSERT INTO market_provider_endpoints (provider, market_key, endpoint, last_modified, last_checked_at, last_changed_at,
        last_success_at, last_failure_at, last_status, last_error, consecutive_failures) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, market_key, endpoint) DO UPDATE SET last_modified = excluded.last_modified, last_checked_at = excluded.last_checked_at,
        last_changed_at = COALESCE(excluded.last_changed_at, last_changed_at), last_success_at = COALESCE(excluded.last_success_at, last_success_at),
        last_failure_at = COALESCE(excluded.last_failure_at, last_failure_at), last_status = excluded.last_status, last_error = excluded.last_error,
        consecutive_failures = excluded.consecutive_failures`)
      .run(provider.name, market.marketKey, result.endpoint, failed ? previous?.last_modified || "" : result.lastModified || previous?.last_modified || "", at,
        changed ? at : null, failed ? null : at, failed ? at : null, outcome.status, failed ? String(result.error).slice(0, 120) : "",
        failed ? (previous?.consecutive_failures || 0) + 1 : 0));
    return outcome;
  }

  async function refreshOne() {
    if (!enabled() || readMarketArchiveHold() || !archiveGateAllows("blizzard")) return { status: "paused" };
    const endWriter = beginMarketArchiveWriter();
    try {
    const next = nextMarket();
    if (!next) return { status: "idle" };
    const { row, priority } = next;
    const at = nowSeconds(now);
    const market = { marketKey: row.market_key, kind: "api_house", region: row.region, rulesetId: row.ruleset_id, houseId: row.house_id, faction: row.faction, name: row.name };
    const runId = withGuildDatabase((db) => Number(db.prepare(`INSERT INTO market_provider_runs (provider, market_key, started_at, status) VALUES (?, ?, ?, 'running')`)
      .run(provider.name, row.market_key, at).lastInsertRowid));
    // Throttled by the storage controller: each house is polled 1/throttle
    // times less often (archivePollingStretch).
    const interval = Math.round(provider.config.refreshSeconds * (priority > 0 ? 1 : IDLE_MULTIPLIER) * archivePollingStretch());
    const previous = endpointState(row.market_key);
    try {
      const lastModified = Object.fromEntries([...previous.entries()].map(([endpoint, state]) => [endpoint, state.last_modified]));
      const fetched = await provider.fetchMarket(market, { lastModified });
      const outcomes = [];
      for (const result of Object.values(fetched.endpoints)) {
        if (!enabled() || !archiveGateAllows("blizzard")) {
          finishRun(runId, { status: "paused" });
          return { status: "paused", marketKey: row.market_key, endpoints: outcomes };
        }
        outcomes.push(await storeEndpoint(market, result, previous.get(result.endpoint)));
      }
      const failures = outcomes.filter((outcome) => outcome.status === "failed");
      const anyChanged = outcomes.some((outcome) => outcome.status === "recorded");
      const status = failures.length === outcomes.length ? "failed" : anyChanged ? "recorded" : "unchanged";
      const detail = JSON.stringify({ endpoints: outcomes });
      const auctions = outcomes.reduce((sum, outcome) => sum + (outcome.auctions || 0), 0);
      if (status === "failed") {
        const failuresInRow = (row.consecutive_failures || 0) + 1;
        const permanent = Object.values(fetched.endpoints).every((result) => result.transient === false);
        const wait = permanent ? Math.max(backoffSeconds(failuresInRow), 3600) : backoffSeconds(failuresInRow);
        const error = failures.map((outcome) => `${outcome.endpoint}: ${outcome.error}`).join("; ").slice(0, 120);
        withGuildDatabase((db) => db.prepare(`UPDATE market_provider_state SET last_attempt_at = ?, last_failure_at = ?, consecutive_failures = ?,
          last_error = ?, next_due_at = ? WHERE provider = ? AND market_key = ?`).run(at, at, failuresInRow, error, at + wait, provider.name, row.market_key));
        finishRun(runId, { status: "failed", httpStatus: failures[0]?.httpStatus, error, detail });
        stats.failed += 1;
        log.warn?.(`[market] ${row.market_key}: refresh failed (${error}), retry in ${Math.round(wait / 60)} min`);
        return { status: "failed", marketKey: row.market_key, error, endpoints: outcomes };
      }
      // One endpoint failing while the other worked: the house is refreshed
      // on schedule and the failing endpoint shows its own error.
      const partialError = failures.map((outcome) => `${outcome.endpoint}: ${outcome.error}`).join("; ").slice(0, 120);
      withGuildDatabase((db) => db.prepare(`UPDATE market_provider_state SET last_attempt_at = ?, last_success_at = ?, consecutive_failures = 0,
        last_error = ?, next_due_at = ? WHERE provider = ? AND market_key = ?`).run(at, at, partialError, at + interval, provider.name, row.market_key));
      finishRun(runId, { status: failures.length ? `${status}_partial` : status, auctions, snapshotId: outcomes.find((outcome) => outcome.snapshotId)?.snapshotId, error: partialError, detail });
      if (status === "unchanged") stats.unchanged += 1; else stats.refreshed += 1;
      log.info?.(`[market] ${row.market_key}: ${outcomes.map((outcome) => `${outcome.endpoint} ${outcome.status}${outcome.items ? ` (${outcome.items} items)` : ""}`).join(", ")}`);
      return { status, marketKey: row.market_key, endpoints: outcomes };
    } catch (error) {
      if (error.code === "rate_limited") {
        // Our own limit: try again next tick, not a failure.
        withGuildDatabase((db) => db.prepare("DELETE FROM market_provider_runs WHERE id = ?").run(runId));
        stats.skipped += 1;
        return { status: "rate_limited" };
      }
      const failures = (row.consecutive_failures || 0) + 1;
      const wait = error.transient === false ? Math.max(backoffSeconds(failures), 3600) : backoffSeconds(failures);
      withGuildDatabase((db) => db.prepare(`UPDATE market_provider_state SET last_attempt_at = ?, last_failure_at = ?, consecutive_failures = ?,
        last_error = ?, next_due_at = ? WHERE provider = ? AND market_key = ?`)
        .run(at, at, failures, String(error.code || error.message).slice(0, 120), at + wait, provider.name, row.market_key));
      finishRun(runId, { status: "failed", httpStatus: error.status, error: String(error.code || error.message).slice(0, 120) });
      stats.failed += 1;
      log.warn?.(`[market] ${row.market_key}: refresh failed (${error.code || error.message}), retry in ${Math.round(wait / 60)} min`);
      return { status: "failed", marketKey: row.market_key, error: error.code || error.message };
    }
    } finally { endWriter(); }
  }

  async function tick() {
    if (running || !provider.configured()) return { status: "skipped" };
    if (!enabled() || !archiveGateAllows("blizzard")) return { status: "paused" };
    running = true;
    stats.ticks += 1;
    try {
      if (nowSeconds(now) - lastDiscovery > DISCOVER_SECONDS) await discover();
      const result = await refreshOne();
      return result;
    } finally {
      running = false;
    }
  }

  return { tick, discover, refreshOne, stats: () => ({ ...stats, requestsLastHour: provider.requestsUsed?.() ?? null }) };
}

// Runs maintenance when the last run is older than MAINTENANCE_SECONDS, as
// many short transactions with requests served in between (the plan and
// its order are in marketRepository.js, marketMaintenanceTasks). One
// transaction for all of it held the event loop for many seconds on a
// production-sized database, longer than the platform's health check
// waits, so the service was restarted mid-run and the work, rolled back,
// started again after every restart.
//
// Every step is idempotent and the run is recorded as done only when every
// step has finished: an interrupted run is run again from the start.
// The storage budget measurement, in a worker thread with its own read-only
// connection (dbstat reads every page).
export function measureMarketStorage({ databaseFile = guildDatabaseFile() } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./marketStorageWorker.js", import.meta.url), { workerData: { databaseFile } });
    worker.once("message", (message) => (message.ok ? resolve(message.storage) : reject(new Error(message.error))));
    worker.once("error", reject);
    worker.once("exit", (code) => { if (code !== 0) reject(new Error(`market storage worker exited with ${code}`)); });
  });
}

// Gated tables (series, raw log) are pruned here only with
// ARCHIVE_RETENTION=on, and only rows every required archive replica holds
// (docs/DATA_RETENTION.md, "Archive-gated retention").
export async function maintainMarketsIfDue({ now = Math.floor(Date.now() / 1000), batchRows = MAINTENANCE_BATCH_ROWS,
  yieldFn = yieldToRequests, clock = () => Date.now(), force = false, measure = measureMarketStorage, retention = archiveRetentionEnabled() } = {}) {
  if (readMarketArchiveHold()) return null;
  const endWriter = beginMarketArchiveWriter();
  try {
  const last = withGuildDatabase((db) => lastMarketMaintenanceInDatabase(db, "rollup")) || 0;
  if (!force && now - last < MAINTENANCE_SECONDS) return null;
  const began = clock();
  let transactions = 0;
  let longest = { step: null, ms: 0 };
  const tasks = marketMaintenanceTasks(now, { batchRows, itemPage: ITEM_PAGE, measure: false, retention });
  let next = tasks.next();
  while (!next.done) {
    const { name, run } = next.value;
    const started = clock();
    const result = withGuildTransaction(run);
    const ms = clock() - started;
    if (ms > longest.ms) longest = { step: name, ms: Math.round(ms) };
    transactions += 1;
    await yieldFn();
    next = tasks.next(result);
  }
  // A failed measurement never fails maintenance: the budget is a report.
  let storage = null;
  try {
    storage = await measure();
    withGuildTransaction((db) => recordMarketStorageInDatabase(db, now, storage));
  } catch (error) {
    storage = { status: "unknown", error: String(error.message || error).slice(0, 200) };
  }
  return { ...next.value, storage, transactions, longestTransaction: longest, ms: Math.round(clock() - began) };
  } finally { endWriter(); }
}

// Indexes new game data for Auction House search, yielding to requests
// between batches. Returns how many items were (re)indexed.
export async function syncMarketCatalog({ batches = CATALOG_BATCHES_PER_RUN, now = () => Math.floor(Date.now() / 1000) } = {}) {
  let items = 0;
  for (let batch = 0; batch < batches; batch += 1) {
    const result = withGuildTransaction((db) => syncMarketCatalogInDatabase(db, { now: now() }));
    items += result.items;
    if (result.caughtUp) break;
    await yieldToRequests();
  }
  return items;
}

// Names and classes for listed items nobody has described: Blizzard's
// auction API sends only item ids, so each unknown id is looked up once in
// Blizzard's item API (through the website's game data provider, which
// stores the answer in the item catalog), then the Auction House's item
// index is refreshed for it. A batch at a time; ids that are not found are
// asked again after a week.
export function marketItemDataEnv(env = process.env) {
  const region = String(env.BLIZZARD_REGION || "us").trim().toLowerCase() || "us";
  const configured = String(env.BLIZZARD_STATIC_NAMESPACES || `static-classic1x-${region},static-classic-${region}`).split(",").map((value) => value.trim()).filter(Boolean);
  const forever = String(env.MARKET_ITEM_NAMESPACE || `static-forever-${region}`).trim();
  return { ...env, BLIZZARD_STATIC_NAMESPACES: [...new Set([forever, ...configured])].join(",") };
}

export async function resolveMarketItemNames({ itemProvider, batches = 10, batchSize = 0, now = () => Math.floor(Date.now() / 1000) } = {}) {
  const status = itemProvider?.status?.();
  if (!status?.configured) return { looked: 0, named: 0 };
  // One batch is what the provider asks Blizzard for at once.
  batchSize = batchSize || status.maxEntities || 24;
  let looked = 0;
  let named = 0;
  for (let batch = 0; batch < batches; batch += 1) {
    let unnamed = [];
    const ids = withGuildTransaction((db) => {
      const due = itemsToLookUpInDatabase(db, { limit: batchSize, now: now() });
      unnamed = [...due];
      // Then items named but without Blizzard's tooltip text yet.
      if (due.length < batchSize) due.push(...itemsMissingTooltipsInDatabase(db, { limit: batchSize - due.length, now: now() }).filter((id) => !due.includes(id)));
      markItemsLookedUpInDatabase(db, due, now());
      return due;
    });
    if (!ids.length) break;
    const result = await itemProvider.hydrateReferences({ items: ids });
    looked += ids.length;
    named += result?.hydrated || 0;
    // Not answered (Blizzard unavailable) is not "unknown item": asked again
    // in an hour instead of a week.
    const errored = new Set((result?.erroredItems || []).map(Number));
    const retry = unnamed.filter((itemId) => errored.has(itemId));
    withGuildTransaction((db) => {
      ensureItemMetaInDatabase(db, ids.map((itemId) => ({ itemId })), now(), { refresh: true });
      markItemsLookedUpInDatabase(db, retry, now() - ITEM_LOOKUP_RETRY_SECONDS + ITEM_LOOKUP_ERROR_SECONDS);
    });
    await yieldToRequests();
  }
  return { looked, named };
}

export function startMarketRefresher({ provider, itemProvider = null, intervalMs = TICK_MS, log = console, enabled = () => true, marketAllowed = () => true } = {}) {
  let maintaining = false;
  const maintain = () => {
    if (maintaining) return;
    maintaining = true;
    maintainMarketsIfDue()
      .then((result) => {
        if (!result) return;
        const { storage, ...rest } = result;
        log.info?.(JSON.stringify({ event: "market_maintenance", ...rest, storage: storage && { bytes: storage.bytes, status: storage.status } }));
        // Budget alerts: live Auction House storage (every market_* table
        // and index) against 2 GiB (warning) and 3 GiB (critical).
        if (storage?.status === "warning") log.warn?.(JSON.stringify({ event: "market_storage_budget", status: "warning", bytes: storage.bytes, budget: storage.budget }));
        if (storage?.status === "critical") log.error?.(JSON.stringify({ event: "market_storage_budget", status: "critical", bytes: storage.bytes, budget: storage.budget }));
      })
      .catch((error) => log.error?.("[market] maintenance failed", error))
      .finally(() => { maintaining = false; });
  };
  let syncing = false;
  const catalog = () => {
    if (syncing) return;
    syncing = true;
    syncMarketCatalog()
      .then((items) => { if (items) log.info?.(`[market] indexed ${items} catalog items for search`); })
      .catch((error) => log.error?.("[market] catalog sync failed", error))
      .finally(() => { syncing = false; });
  };
  let naming = false;
  const names = () => {
    if (naming) return;
    naming = true;
    resolveMarketItemNames({ itemProvider })
      .then(({ looked, named }) => { if (looked) log.info?.(`[market] looked up ${looked} listed items, ${named} found in Blizzard's item data`); })
      .catch((error) => log.error?.("[market] item lookup failed", error))
      .finally(() => { naming = false; });
  };
  const first = setTimeout(maintain, 60_000);
  const maintenance = setInterval(maintain, MAINTENANCE_CHECK_MS);
  const firstCatalog = setTimeout(catalog, 15_000);
  const catalogTimer = setInterval(catalog, CATALOG_SYNC_MS);
  const namesTimer = setInterval(names, NAMES_MS);
  // Copies of icons in object storage, a few at a time, only when configured.
  let copying = false;
  const icons = () => {
    if (copying || !iconStorageConfig()) return;
    copying = true;
    storeIcons().catch((error) => log.error?.("[icons] copying icons failed", error)).finally(() => { copying = false; });
  };
  const iconsTimer = setInterval(icons, CATALOG_SYNC_MS);
  for (const timer of [first, maintenance, firstCatalog, catalogTimer, namesTimer, iconsTimer]) timer.unref?.();
  const stopMaintenance = () => { clearTimeout(first); clearInterval(maintenance); clearTimeout(firstCatalog); clearInterval(catalogTimer); clearInterval(namesTimer); clearInterval(iconsTimer); };
  if (!provider?.configured()) {
    log.info?.("[market] No auction data provider configured; markets fill from in-game scans only.");
    return { stop: stopMaintenance, refresher: null };
  }
  const refresher = createMarketRefresher({ provider, log, enabled, marketAllowed });
  const timer = setInterval(() => { refresher.tick().catch((error) => log.error?.("[market] refresh tick failed", error)); }, intervalMs);
  timer.unref?.();
  return { stop: () => { clearInterval(timer); stopMaintenance(); }, refresher };
}
