# Storage observatory

Read-only reports about production disk and database usage, for site administrators and for tools acting for them (the admin interface, Claude Code, monitoring). Every response is JSON with `version`, `section` and `generatedAt`. Fields are only ever added within a version.

```
GET /api/admin/storage                 → { version, sections: [...] }
GET /api/admin/storage/overview        disk, database file/WAL/SHM, page and free-page counts, schema version, files in the data directory, bytes by domain
GET /api/admin/storage/tables          per table: domain, data bytes, index bytes, index count, approximate rows
GET /api/admin/storage/backups         pre-migration snapshots (name, kind, size, versions) and off-site backup health
GET /api/admin/storage/ingestion       telemetry, character, economy and market rows in the last 24 h / 7 d; telemetry by domain (records, stored bytes)
GET /api/admin/storage/growth          bytes per day overall and by domain over 1, 7 and 30 days
GET /api/admin/storage/archive         storage controller: state, gate, thresholds, metrics, protected rows, last prune (DATA_RETENTION.md)
GET /api/admin/storage/maintenance     market maintenance runs (prune counts, roll-ups)
GET /api/admin/storage/health          disk use, growth baseline and rates, days until full, alert codes
```

**Access.** `site.admin` only (session cookie). 30 requests per minute. Only the section name is accepted: no SQL, paths, filters or write methods. Each request is logged as `{"event":"storage_report","section":…,"status":…,"actor":<12-char hash>}`.

**Content.** Sizes, counts and timestamps only: no stored values, member or Discord identifiers, credentials or absolute paths.

**Cost.** `overview` and `backups` read a few file sizes and pragmas, cached for a minute. `tables`, `ingestion` and `maintenance` come from a collection that runs 5 minutes after start and then every 6 hours in a **worker thread** with its own read-only connection. That collection reads every database page (`dbstat`), so it never runs on the request thread. Before the first collection these sections answer `202 {"status":"collecting"}` and start one. Each collection appends a sample to `observatory/samples.jsonl` in the data directory (at most 1,000), which is where `growth` comes from.

**Domains** (`src/Production/storageDomains.js`): `auction_house`, `telemetry_transport`, `character_state`, `economy_loot`, `combat`, `dungeons`, `game_definitions`, `devices`, `guild_operations`, `system`. A test fails if a new table maps to none.

For deeper questions (largest values, duplicates), analyse a local snapshot instead: see `PRODUCTION_SNAPSHOT.md`.

## Example

```sh
curl -s --cookie "holdfast_session=…" https://holdfast-tddi.onrender.com/api/admin/storage/overview | jq '.database, .domains'
```

## MCP adapter (planned, not built)

Deferred until these endpoints have run on production. The adapter will be a thin, read-only MCP server whose tools map one-to-one onto the sections: `storage_overview` → `overview`, `database_table_sizes` → `tables`, `ingestion_rates` → `ingestion`, `backup_health` → `backups`, `maintenance_status` → `maintenance`, `growth_report` → `growth`, `retention_report` → a future `retention` section. It calls these HTTP endpoints and never opens the database itself, so there's one implementation of the analysis.

Authentication will be a dedicated, revocable read-only token scoped to `/api/admin/storage/*`. That needs a small server change, since today only admin session cookies are accepted. The adapter runs locally (stdio) for Claude Code, or behind authentication for remote clients, and is never exposed without it. It has no SQL, write or file tools.

## Alerts

`evaluateStorageHealth` (in `storageObservatory.js`) turns the disk figures and growth samples into alert codes:

| Code | When | Status |
|---|---|---|
| `disk_70`, `disk_85` | share of the disk in use | warning |
| `disk_95` | 95% or more | critical |
| `rapid_growth` | last 24 h grew more than 3× the baseline rate and more than 100 MiB/day | warning |
| `full_within_14_days` | free space ÷ the last 24 h growth rate (the baseline rate until there is one) < 14 days | critical |

Growth alerts need a baseline of **at least 4 samples spanning 48 hours** within the last 7 days. Samples come from the 6-hourly statistics collection, so a new or restarted service reports `growth.baseline: "insufficient_data"` and raises no growth alerts until then. Disk-share alerts apply at once.

`/api/health/ready` includes only `storage: { status, alerts }`, with no sizes. The hourly **Production monitor** (`CHECK_STORAGE=true`) fails on any alert, which opens or updates the existing incident issue, and the issue points to `/api/admin/storage/health` for the numbers. The evaluation reads cached disk figures and the samples file, so it's cheap enough for readiness.


## Auction House storage incident containment

Site administrators manage both Auction House sources from /admin/guildweaver, under Ingestion controls. Production begins with both sources paused until explicitly enabled in the console. Changes are stored in the existing app_meta table and persist with the database; no environment variables, schema migration or deployment are needed. The old MARKET_BLIZZARD_ENABLED and MARKET_ADDON_INGEST_ENABLED environment switches are no longer consulted. Blizzard API credentials are still required for API polling.

The client scan endpoint returns HTTP 503 with auction_ingestion_paused and Retry-After before raw telemetry persistence. Other telemetry stays available. The API refresher checks the setting before discovery, before a refresh, and before each endpoint's storage begins. An already-started snapshot may finish its bounded chunks to keep market state consistent. Existing market reads and retention remain available.

Use the storage health card in the console to monitor disk headroom and projection. Check storage overview, growth, ingestion and backup reports before attributing growth to any source. Verify a recoverable backup before reclaiming space. Do not run full VACUUM on a nearly full disk. Re-enable only the source with verified storage headroom and market scope. Paused addon scans are unacknowledged; the normal bounded local queue may prune older events.
