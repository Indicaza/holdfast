# Data retention model

Guildweaver keeps **information**, not redundant representations of it. Every table belongs to one class below, and its retention follows from that class. A blanket expiry is never applied across classes.

| Class | Meaning | Default rule |
|---|---|---|
| **Canonical state** | Latest authoritative state the app reads | Keep while the entity exists |
| **Immutable observations** | Unique events or measurements (loot, a gather, a sale price at a time) | Keep; compact or archive, never drop because they are old |
| **Historical aggregates** | Derived trends (hourly/daily/weekly prices, drop rates) | Keep at decreasing resolution |
| **Rebuildable projections** | Read models, summaries, search indexes | Keep current; rebuild instead of back up |
| **Transport/debugging** | Raw envelopes, retries, provider runs | Short, explicit windows |
| **Cold archive** | Old evidence worth keeping, rarely read | Compressed object storage (not built yet) |

## Domains (as of November 2026)

Sizes below come from the local development copy (64.5 MiB, schema v17, 25 characters) and the market benchmark (`market-maintenance` PR). **Production sizes are not measured yet.** Run the audit (`PRODUCTION_SNAPSHOT.md`) or the observatory to fill them in.

| Domain / table | Class | Current retention | Measured evidence | Recommendation |
|---|---|---|---|---|
| `character_sections` (profession_books etc.) | Canonical state (rebuildable) | Latest per character and section | Was 25.3 MiB of 64.5 as plain JSON | **Done (#284):** payloads over 32 KiB stored gzip; existing rows compacted in the background. 25.8 → 2.6 MiB |
| `telemetry_recipes` | Projection of the above | Latest per character | Was 7,616 rows for 1,959 recipes | **Done (#284):** `telemetry_recipe_definitions` + `telemetry_character_recipes`, `telemetry_recipes` is a view. 11.57 → 4.27 MiB |
| `guildweaver_telemetry_latest_state` | Canonical (raw) | Latest per stream | gzip in place: 24.6 MiB logical → 1.7 MiB stored | Keep |
| `guildweaver_telemetry_records` | Transport | Bounded raw retention | gzip: 17.1 → 1.4 MiB | Keep a short window; confirm the bound on production |
| `economic_observations` (+outputs) | Immutable observations | Kept | 21,222 rows; indexes 9.9 MiB > data 8.0 MiB | Keep every event. Query plans (41 test files) use every index, so none removed. Archive old years compressed later |
| `game_loot_*`, `dungeon_*`, `farming_*` | Immutable observations | Kept | small locally | Keep; aggregate drop rates; archive, never delete |
| `dungeon_loot_entries`, `dungeon_loot_changes`, `dungeon_loot_snapshots` | Projection, its change log, and immutable observations (journal lists) | Kept; entries are marked removed, never deleted | small (one row per dungeon, source, item, provenance) | Keep: the history is the point (`DUNGEON_LOOT.md`) |
| `combat_encounters` (Combat Lab) | Bounded observations (personal) | **2,000 per character**: oldest non-boss encounters pruned first, bosses kept longest; 500 new per character per UTC day; deleted with the character | none yet; summaries ~2–6 KB, stored gzip over 1 KiB (≈3 KB → ≈6 MB per character worst case) | Keep the cap. Raw `combat_encounter_batch` records: newest 50 processed per device plus newest 200 still waiting for their character (oldest dropped, logged `combat_pending_batches_dropped`), within the global raw bound. Uploads pause with 423 `combat_ingestion_paused` while the storage controller is paused for `disk_low`, `runway_short` or `wal_large` |
| `combat_sim_jobs` (Combat Lab) | Bounded work queue (personal) | At most 5 open and 100 new per member per 24 h; unclaimed jobs expire after 10 min; **finished jobs deleted 14 days after they finish** (on every access and a once-a-minute sweep, 500 rows per pass); deleted with the member or character | request ≤ 64 KB (typically ~3 KB), stored result normalised to a few KB (≤ 15 abilities, 50 warnings, 100 caveats) → under ~10 MB per member worst case, well under 1 MB typical | Keep the bounds. Completed results are reused for the same member for 7 days (migration 36, `docs/combat-lab/MCP.md`) |
| `loot_roll_events` | Immutable observations (personal) | Kept | one row per roll a player saw | Keep while the account exists |
| `character_wishlist_*` | Canonical state (personal) | Kept while the character exists; 200 items per character | tiny | Keep |
| `api_access_tokens` | Canonical state (personal credentials) | Kept while the account exists (deleted with it); at most 10 active per member; revoked and expired rows kept for the owner's history; only a SHA-256 of each token is stored | negligible | Keep; prune revoked rows older than a year once there are any (migration 35, `docs/combat-lab/MCP.md`) |
| `public_game_*`, `game_data_catalog` | Shared definitions | Kept, versioned by build | 1.8 MiB | Keep; the target for de-duplicating character data |
| `market_observations` | Immutable observations (raw evidence) | **API 26 h, in-game scans 3 days** (unless a summary uses it) | 204 B/row incl. indexes | **Done (#284):** link evidence reads the hourly series. Benchmark 120.1 → 49.7 MiB |
| `market_series_hourly` | Historical aggregate | **8 days** (longest hourly range: 7 days) | 146 B/row; one row per item per hour | **Done (#284).** Next candidate: integer market/item ids (text keys in every row and index) |
| `market_series_daily` | Historical aggregate | 400 days | 187 B/row; ~23 MB/day at production volume | Keep (trend evidence); integer ids |
| `market_series_weekly` | Historical aggregate | 10 years | 152 B/row | Keep |
| `market_summaries`, `market_price_ladders`, `market_item_meta` | Rebuildable projection | Current | 418 B per summary | Keep; exclude from cold archives |
| `market_snapshot_checks`, `market_provider_runs` | Transport | 14 / 30 days | small | Keep |
| `/data/deploy-backups/*` | Safety copies | Was: 5 full copies, one per **start** | 3.5–4 min each on production | Now: only before migrations, two managed copies (startup-lifecycle PR); legacy copies need an operator decision |

## Safety rules for pruning and compaction

1. A source row is deleted only after everything derived from it exists. Market pruning keeps any snapshot a summary still uses, and roll-ups run before prunes of their sources.
2. Every maintenance step is idempotent and bounded (short transactions), and is recorded as done only at the end (`market_maintenance`).
3. New retention rules ship with a dry-run count (rows and bytes) taken from a production snapshot, and the PR states the expected savings.
4. Nothing runs `VACUUM` automatically. Deleted pages are reused by later writes. Shrinking the file is a planned operator task that needs free disk equal to the database and a maintenance window.
5. Immutable observations are never pruned for age. They move to a cold archive (compressed, object storage, with checksums) only once that archive exists and is verified.

## Archive-gated retention and the storage controller

Since `feat/storage-controller` (migration 29), Auction House history is pruned from production only once it is safe in the archive (`docs/ARCHIVE_PROTOCOL.md`, "Storage controller"). Production protects its disk by **pausing Auction House ingestion**, never by deleting history no quorum of replicas holds.

### What may be deleted, and when

The gated tables are `market_raw_observations` (dataset `ah-raw`) and `market_series_hourly`, `_daily`, `_weekly`, `_monthly`. A row is deleted only when **all** of these hold, checked inside the `DELETE` statement itself:

1. every required replica holds the row's exact current revision (`(archive_mask & requiredMask) = requiredMask`, the ledger's predicate); a later change resets the mask in the same transaction, so a revision bumped between archival and pruning is never deleted;
2. the replica quorum is ready (`ARCHIVE_REQUIRED_REPLICAS`, default 2, required replicas registered); otherwise nothing gated is deleted at all;
3. the row is older than its retention target, and the coarser row that holds it exists as before (an hour's day; a day's final week and month; a week's final month).

Every statement deletes at most one batch (500 rows in the controller, 2000 in maintenance), chosen by primary key, in its own short transaction with the event loop free in between. `SQLITE_BUSY` backs off (60 s doubling to an hour). `market_summaries` (current prices) is never pruned. Bookkeeping tables (snapshots, checks, runs, ladders, interest) keep their retention above, unchanged.

All gated deletes are built in `backend/src/Archive/storageControllerRetention.js`. `backend/test/storageControllerGuard.test.js` fails if a `DELETE` or `DROP` of a gated table appears anywhere else, and `storageControllerPrune.test.js` runs every maintenance path under a temporary trigger that aborts any delete of an unprotected row. Paths audited and gated: `seriesPruneSteps` (hourly, daily, weekly, the monthly 24-month prune), the six-hourly market maintenance, `pruneMarketDataInDatabase`/`runMarketMaintenanceInDatabase` (tests, the offline rebuild `tools/storage/rebuild.mjs`), and the controller's own prune (which adds the raw log). Migration 24's rebuild of the series tables only runs on pre-ledger databases (version < 24). No foreign key or trigger cascades into a gated table.

### Retention targets

| Dataset | Default target | Environment | Notes |
|---|---|---|---|
| current prices | kept | — | never pruned |
| raw log | 48 h (`received_at`) | `ARCHIVE_RETENTION_RAW_HOURS` | |
| hourly | 48 h; watched items 7 days | `ARCHIVE_RETENTION_HOURLY_HOURS`, `_WATCHED_HOURLY_HOURS` | the protocol's "hourly 7 d" is the watched window |
| daily | 30 days; watched 90 days | `ARCHIVE_RETENTION_DAILY_DAYS`, `_WATCHED_DAILY_DAYS` | after its week and month are final |
| weekly | 52 weeks | `ARCHIVE_RETENTION_WEEKLY_WEEKS` | after its month is final |
| monthly | 24 months | `ARCHIVE_RETENTION_MONTHLY_MONTHS` | kept until protected, then pruned |

`app_meta` key `archive_retention_targets` (JSON with the same names, `rawHours`, `hourlyHours`, …) overrides the environment. Floors: raw 1 h, hourly 24 h, daily 30 d, weekly 52 w, monthly 1. A watched window is never shorter than the normal one. The defaults equal `RETENTION` in `marketSeries.js`, which the charts read (a test keeps them equal).

### Automatic pruning is off until approved

`ARCHIVE_RETENTION=on` is required for any **automatic** prune of gated tables (the controller's runner and the six-hourly maintenance). It is off by default. **While it is off, and while no replica quorum exists, Auction House history only grows**: measured on the seeded benchmark (`node backend/scripts/archiveRetentionBenchmark.mjs`), an hourly row costs about 90 B and a raw row about 28 B per item; at production's ~124,000 item/market rows polled hourly that is roughly 270 MB/day of hourly history plus about 80 MB/day of raw log. The controller pauses ingestion before that exhausts the disk.

### The storage controller

Every 60 s (first run 45 s after start) a worker thread samples: filesystem free and capacity (statfs of the data directory), database and WAL size, reusable pages (`freelist_count × page_size`), Auction House ingestion (raw bytes in the last hour plus journal rows/hour), the archive backlog (unsealed rows, unreplicated batch bytes) and replica availability (`archive_replicas.last_seen_at`, or the scheduler's heartbeats where `archive_replica_state` exists).

*Effective free* = filesystem free + reusable pages − `ARCHIVE_RESERVE_BYTES` (default 2 GiB, kept for the rest of Guildweaver). SQLite deletes free pages, not file size, so effective free, not disk utilisation, is what counts. Nothing runs `VACUUM`.

| Signal | Throttle enter / exit | Pause enter / exit |
|---|---|---|
| effective free | < 3 GiB / > 4 GiB | < 1 GiB / > 2 GiB |
| runway (effective free ÷ ingestion rate) | < 72 h / > 120 h | < 24 h / > 48 h |
| WAL file | > 1 GiB / < 512 MiB | > 3 GiB / < 1.5 GiB |
| Auction House size (`market_*` and `archive_*` tables and indexes, measured every 6 hours) | > 2.5 GiB / < 2.25 GiB | > 3 GiB / < 2.75 GiB |
| archive backlog | > 1 GiB / < 768 MiB | > 2 GiB / < 1.5 GiB, **only while required replicas are away** |

A worse signal moves the state up at once. A state is relaxed one level at a time, only after every signal has been past its exit threshold continuously for the cooldown (`ARCHIVE_CONTROLLER_COOLDOWN_SECONDS`, default 30 min) and the state has been held that long. While restricted, the runway uses the ingestion rate seen while normal. The size cap holds however much disk is free: pre-migration backups, the nightly snapshot and the live database share the 15 GiB disk, so each byte can be on it up to four times. With no size measured in the last 24 hours, ingestion pauses (`market_size_unknown`). The cap is checked every 6 hours, so size can pass it by what is collected in between; it stops new collection and never deletes anything. Missing metrics never relax the state, and after 15 minutes without a usable sample ingestion pauses (`metrics_unavailable`). If the controller itself stops, the gate closes once its last decision is 15 minutes old (`controller_stale`) and follows the next decision. Above 256 MiB of WAL a `PASSIVE` checkpoint is requested from the worker (never `TRUNCATE` or `RESTART`), at most every 5 minutes. Other thresholds: `ARCHIVE_CONTROLLER_CONFIG` (JSON).

| State | Blizzard polling | Addon scans |
|---|---|---|
| `normal` | as scheduled | admitted |
| `throttled` | each house polled 1/throttle less often (throttle 0.5: half as often, at most 8× slower) | a stable share `throttle` of uploads admitted (by `Idempotency-Key`); the rest get `503 auction_ingestion_paused` with `Retry-After` |
| `paused` | none | all refused before anything is stored |

The decision is persisted in `archive_storage_controller` (migration 29), so a restart resumes where it was (a paused website comes back paused, mid-cooldown). `readArchiveIngestionGate()` reads it. **Effective ingestion = administrator controls (including any kill switch) AND no archive hold AND the gate.** The gate only restricts and never overrides an administrator's pause. `ARCHIVE_STORAGE_CONTROLLER=off` stops the runner and opens the gate.

**Observations missed while ingestion is paused or throttled cannot be guaranteed recoverable.** Blizzard's API only serves the current auction house: hours not polled are gone. Paused addon scans stay in the bridge's bounded local queue and may be pruned there before they are retried.

### Diagnostics

`GET /api/admin/guildweaver/archive/storage` (Sync Console) and `GET /api/admin/storage/archive` (storage observatory), site.admin only: state, reason, since, cooldown, the storage gate and the last composed (effective) gate, administrator controls, thresholds, the last metrics and signals, protection and backlog, protected/unprotected rows per gated table (counted in the worker every 30 min), retention targets and whether automatic retention is on, the last prune (rows per table, transactions, largest transaction), back-off, the last checkpoint and the last error. State changes are logged as `{"event":"archive_storage_controller",…}`, prunes as `archive_storage_prune`.

### Operator steps

- **Paused for disk** (`disk_low`, `runway_short`): check `/api/admin/storage/overview` and `growth`. Space comes back by pruning protected rows (needs replicas and `ARCHIVE_RETENTION=on`) or by removing non-AH files (legacy deploy backups). Do not `VACUUM` a nearly full disk. The controller resumes by itself once effective free stays above the exit threshold for the cooldown.
- **Paused for the backlog with replicas away** (`archive_backlog_replicas_away`): bring a replica back online (`gw archive status` on the edge machine). Ingestion resumes once the backlog drains below the exit threshold.
- **WAL large** (`wal_large`): a long reader is starving checkpoints; the controller requests passive checkpoints. Find and end the long reader (e.g. a stuck export).
- **Force ingestion off**: use the administrator controls (or kill switch); the controller never turns it back on.
- **Emergency override** of the controller: `ARCHIVE_STORAGE_CONTROLLER=off` (gate open) and redeploy. Only with verified headroom.

### Dress rehearsal (local only)

`node backend/scripts/archiveEndToEnd.mjs --bridge <guildweaver-bridge checkout> [--days 3] [--items 20] [--keep]` (Node 22+) starts the real app on a fresh temporary data directory, seeds Auction House history, registers two required research replicas (`--replicas 1`: one, as production), runs the real sealing loop and then real bridge replication passes for each replica into separate archive roots, and prints PASS/FAIL for: batches sealed, each pass, `verifyStore` of each local archive, one receipt per sealed batch per replica, every hourly row held by every replica at its current revision, and that each hourly row it then prunes has its exact contents in every local archive. It never touches a real database and exits non-zero on any failure. It is not run in CI; run it before the live verification below. The integration and failure-injection suites are `backend/test/archiveLifecycle*.test.js` (holdfast) and `test/archiveLifecycle.test.js` (bridge).

### Activation runbook (ARCHIVE_RETENTION=on)

Needs explicit human approval. Do not enable before every step passes.

Production needs **one** archive PC (`ARCHIVE_REQUIRED_REPLICAS=1`, set in `render.yaml`; the code's default is 2). Deleted detail then exists only on that PC and in any older backups, so copy its archive folder to a second drive regularly. If `render.yaml` is not synced to Render, set it in the dashboard. Sync Console → Research replicas must say "of 1 needed".

Sealing waits while 256 MiB of sealed payloads are on the server (each is kept for a day after it is replicated), so a PC that is off or slow cannot fill the disk. The rows stay pending, and the first archive of existing history can take several days.

1. The archive PC is registered and online (`/api/admin/guildweaver/archive/replicas`: `protection.quorumReady: true`, `quorum: 1`).
2. The backlog is drained: `backlog.unsealedTotal` and `unreplicatedBatches` near zero, `backfillOpen: 0`.
3. On the archive PC `gw archive verify` passes for every dataset.
4. `/api/admin/guildweaver/archive/storage`: `rows` shows protected counts close to the rows past their targets; `lastError` empty.
5. Dry run on a fresh backup: restore it locally, run `pruneProtectedMarketDataInDatabase` (or `tools/storage/rebuild.mjs`) and compare row counts with the status page; confirm summaries and current prices are identical.
6. Set `ARCHIVE_RETENTION=on` and redeploy. Watch `archive_storage_prune` logs for an hour: `maxRowsInTransaction ≤ 500`, no `busy` storms, request latency unchanged.
7. Rollback: unset `ARCHIVE_RETENTION` and redeploy. Pruned rows are restored from the replicas, never from production.
