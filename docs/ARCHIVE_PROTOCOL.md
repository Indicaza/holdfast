# Archive protocol gw-archive/2 and lifecycle contracts

Status: **shared contract** for the archive lifecycle sprint (Phase 0). Feature
worktrees implement against this document and `backend/src/Archive/protocol.js`;
they do not redefine it. A change to either goes through a dedicated contract
PR in both holdfast and guildweaver-bridge.

## Goal

Production (Render, 15 GB disk at `/data`) keeps a bounded window of recent,
actionable Auction House data. Two independent edge computers (registered
*replicas*) keep the complete history as immutable, checksummed, compressed
JSON batches. Production deletes evidence only once **every required replica
has verified the exact revision** being deleted. When replicas are away,
production protects itself by pausing AH ingestion, never by deleting
unprotected history.

## What exists today (main @ 6e1f3b4) and is reused

| Piece | Where | Reused as |
|---|---|---|
| Device pairing, bearer tokens, revocation | `Character/guildweaverDeviceRepository.js`, `requireGuildweaverDevice` | Replica authentication (unchanged) |
| Per-device archive grant (`app_meta archive_device:<id>`), **requires site.admin** | `Character/archiveRepository.js` | Kept for gw-archive/1. v2 replica permission is separate and does **not** require site.admin |
| Archive hold + writer drain | `Market/marketArchiveHold.js` | Kept; v1 held transfers still work. v2 needs no hold |
| Queued worker exports, admission, rate limits | `archiveQueue.js`, `archiveWorker.js`, `app.js` bridge admission | v2 batch reads run through the same admission class (`/archive/*`) |
| Keyset-cursor held pages (v1 batches) | `readArchiveBatchInDatabase` | Unchanged; v1 archives are imported by *attestation* (below) |
| Bridge v1 commands `status pull verify pull-all verify-all` | bridge `src/archive.js`, `archiveTransport.js` | Kept; v2 adds `sync enable disable` and extends `status verify` |
| Storage observatory (statfs, free pages, growth) | `Production/storageObservatory.js` | Metrics source for the storage controller |
| Market retention steps | `Market/marketSeries.js seriesPruneSteps`, `marketRepository.js marketPruneSteps` | Gated by archival protection (storage controller) |

Findings that shape the design:

1. `market_observations` is **latest-per-key** since migration 24 (upsert on
   `(market, item, source, complete, scope)`); raw observations are overwritten
   today and cannot be archived after the fact. The ledger therefore adds an
   append-only, compressed raw log (`ah-raw`) written at ingest.
2. Series rows are **mutated in place** by upserts and roll-ups (late
   observations change closes; weeks and months become `final`). Archival
   must track revisions, not time ranges.
3. Current retention deletes hourly rows after 48 h, daily after 30 d, weekly
   after 52 w and **monthly after 24 months with no coarser row**, none of it
   conditional on any archive. These paths must be gated.

## Datasets

Partition = `(dataset, source, market)`; `partitionId = dataset/source/market`.
A partition holds exactly one source. Sources: `official_api` (Blizzard API),
`addon_scan` (in-game).

| Dataset | Production table | Mutable | Prune-gated | Record key | Payload `data` |
|---|---|---|---|---|---|
| `ah-raw` | `market_raw_observations` (new, ledger) | no (revision always 1) | yes | `raw:<rawId>` | one accepted snapshot part: `RAW_FIELDS` (`rawId snapshotId marketKey sourceType sourceId coverage scopeKey contributorKey observedAt receivedAt part parts itemCount items[]`); `items` exactly as accepted by ingestion |
| `ah-hourly` | `market_series_hourly` | yes | yes | `agg:<item_key>\|<hour>` | row minus `archive_*` columns |
| `ah-daily` | `market_series_daily` | yes | yes | `agg:<item_key>\|<day>` | same |
| `ah-weekly` | `market_series_weekly` | yes | yes | `agg:<item_key>\|<week>` | same |
| `ah-monthly` | `market_series_monthly` | yes | yes | `agg:<item_key>\|<month>` | same |
| `ah-current` | `market_summaries` | yes | **no** (production always retains current prices) | `cur:<item_key>` | same; sealed as `snapshot` batches at most daily |

Units: prices are integer copper; times are Unix seconds (`observedAt`,
`first_at`, `last_at`, `hour` = floor(seconds/3600)) or ISO dates (`day`,
`week` = Monday, `month` = first day). `receivedAt` is production's clock.
Provenance: `sourceType`, `sourceId` (API endpoint / scan id), `contributorKey`
(hashed device/contributor as stored), `snapshotId`, `coverage`, `scopeKey`.
An observed listing is **never** a sale; no dataset claims one.

## Ledger model (holdfast, migration 27, `feat/archive-ledger`)

Every prune-gated row carries three ledger columns (added with `ALTER TABLE
ADD COLUMN`, no table rewrite):

- `archive_rev INTEGER NOT NULL DEFAULT 1` — revision of the record's data:
  the journal sequence of its last data change (1 for pre-ledger rows). Using
  the global sequence, not a per-row counter, keeps revisions unique even when
  a pruned period is re-created by a late observation.
- `archive_seq INTEGER` — journal sequence of the last unsealed change; `NULL`
  once sealed into a batch. Partial index `WHERE archive_seq IS NOT NULL`, so
  the index holds only the backlog.
- `archive_mask INTEGER NOT NULL DEFAULT 0` — bit *n* set ⇔ the replica in
  slot *n* holds **this exact revision** (verified + durable).

`AFTER INSERT` and `AFTER UPDATE OF <data columns>` triggers (same transaction
as the write) take the next journal sequence *s* and set `archive_rev = s`,
`archive_seq = s`, `archive_mask = 0`. The journal sequence is a single-row
counter incremented inside the writing transaction. SQLite serializes
writers, so sequence numbers become visible in commit order: a reader that has
sealed through *s* can never later see a commit with a sequence ≤ *s*. This is
why the cursor is a journal sequence, **never an offset and never a
timestamp**. Raw rows are immutable: `rawId` is `AUTOINCREMENT` (never reused)
and their revision is always 1.

Pre-ledger rows (no `archive_seq`, `archive_rev = 1`, `archive_mask = 0`) are
sealed by a bounded **backfill** walk in primary-key order. Changes made while
the walk runs are journaled by the triggers anyway, so the walk cannot miss a
revision; a row whose `archive_seq` is set is left to the delta path.

Pruning deletes are not data changes and must not bump revisions.

**Sealing** (bounded: ≤ `LIMITS.maxRecordsPerBatch` records, ≤ 4 MiB
uncompressed, a bounded number of batches per run, in its own short write
transaction): per partition, take rows with `archive_seq` set in sequence
order, build records with `recordFromRow`, `encodeBatch` the body, store the
gzip bytes, and set `archive_seq = NULL` for exactly the rows sealed (only if
`archive_seq` is unchanged, i.e. no newer change slipped in). Batch body:

```
{ protocol: "gw-archive/2", schemaVersion, dataset, kind: "delta"|"backfill"|"snapshot",
  partition: { market, source }, sequence, prevBatchId, seqFrom, seqTo,
  createdAt, recordCount, records: [{ key, revision, recordSha256, data }] }
```

`batchId = "b2_" + sha256(canonicalJson(body))[0:40]`; `sha256` is of the same
canonical bytes. Batches are immutable: stored bytes never change under an id.
Sequences start at 1 per partition and chain by `prevBatchId`; `seqFrom >
previous.seqTo`.

Tables (ledger owns): `archive_journal` (counter), `archive_batches`
(header + gzip payload, payload dropped after full replication + grace;
header kept), `archive_receipts (replica_id, batch_id) PK`,
`archive_attestations`, `archive_replicas` (permission + slot), and
`market_raw_observations` (append-only, `items` gzip-compressed).

Implementation notes (`feat/archive-ledger`; clarifications, not contract
changes):

- **Dormant until first seal.** After migration 27 the triggers do no work
  until the ledger is activated, except on a row a replica's bit already
  names (a legacy attestation), whose change takes a fresh revision and
  clears the bits. No backlog is indexed while nothing seals (an all-pending
  partial index costs ~60–75 B per series row) and ingestion pays nothing. The first sealing
  run *activates* the ledger (`archive_journal.active_from` = journal seq,
  `raw_watermark` = highest raw id) and opens a backfill walk per dataset and
  market. "Pre-ledger rows" therefore means rows whose current revision
  predates activation; the walk seals them at their current revision (1 for
  rows older than migration 27). Raw rows logged while dormant are walked the
  same way (`raw_id ≤ raw_watermark`). The sealing loop only runs while at
  least one replica is registered (`ARCHIVE_SEALER=off` disables it).
- **Roll-ups.** Weekly/monthly roll-ups use `INSERT OR REPLACE`. A BEFORE
  INSERT trigger stashes the ledger columns of an identical existing row and
  the AFTER INSERT trigger restores them, so an unchanged rewrite keeps its
  revision and replicas. UPDATE triggers fire only when a data column really
  changed (`WHEN OLD.x IS NOT NEW.x …`).
- **Raw parts.** One raw row per accepted snapshot part (`mode` recorded),
  late observations included. A part whose items exceed 384 KiB of JSON is
  stored as several rows with the same `snapshotId`/`part`/`parts`, so a raw
  record stays under `LIMITS.maxRecordBytes`; the API refresher's 200-item
  chunks are one row each. The "none listed" items production derives for a
  full view (`raw: false`) and `unchanged` snapshots are not raw evidence.
- **Backfill/snapshot batches** take a fresh journal sequence
  (`seqFrom = seqTo`), and a backfill page is sealed only while its partition
  has no pending delta, so `seqFrom > previous.seqTo` always holds.
- **Attested receipts.** When a replica's bit is set on every record of a
  stored series batch at exactly that batch's revisions (a legacy
  attestation), the ledger writes a receipt with `kind = 'attested'`
  (`receiptId = "at_" + sha256({protocol, replicaId, batchId,
  attestation})[0:40]`). It is checked after each attestation (stored
  batches of that partition whose item-key range overlaps the matched keys,
  bounded) and when a batch is sealed (replicas whose bit was on every sealed
  row). Such receipts count exactly like acks: obligations, partial
  replication, payload drop. A partial match or a record changed since the
  attestation leaves the batch outstanding. Payloads live in
  `archive_batch_payloads`, apart from headers.
- **Payloads** are dropped (header and receipts kept) once every required
  replica holds a receipt, the quorum is ready and
  `ARCHIVE_PAYLOAD_GRACE_SECONDS` (default 86400) has passed. A batch whose
  payload is gone is no longer offered as an obligation.

### Receipts

A receipt is written only for `(replica, batchId)` where the replica echoes the
batch's `sha256` and `recordCount`. Applying it sets the replica's bit on every
record in the batch **whose `archive_rev` still equals the record revision in
the batch**. A record changed since sealing gains nothing; its newer revision
arrives in a later batch. Receipts are idempotent: a repeated ack returns the
original receipt (`status: "duplicate"`) and changes nothing.

### Legacy (gw-archive/1) archives — attestation

A historical v1 transfer (held `pull-all`, possibly copied from another
machine as a ZIP) is **not** trusted by itself. The bridge first verifies it
independently (v1 checksums, cursor chain, `verified.json` receipt), then
submits `(key, dataSha256)` pairs (`LEGACY_DATASETS` maps v1 → v2 datasets;
`recordData(row)` makes the hash comparable). Production compares each with the
record's **current** data; only exact matches gain the replica's bit at their
current revision, under receipt id `attestationReceiptId(...)`. Everything
else — changed, unknown, or anything the archive cannot prove — remains an
outstanding obligation and is downloaded normally. Raw observations never
existed in v1 and are never attested.

## Replicas and permissions

`archive_replicas(replica_id, device_id, member_id, label, slot UNIQUE, required,
granted_by, granted_at, revoked_at, last_seen_at)`. A site administrator grants
or revokes the **research-device** permission per paired device in the admin
console; using it does not require site.admin, and site.admin alone does not
confer it. Revoking the device or the permission stops every v2 call at once
(checked per request and again before serving bytes). Slots are never reused.
`required = 1` replicas form the prune quorum; production refuses to prune any
gated dataset while fewer than `ARCHIVE_REQUIRED_REPLICAS` (default 2; production uses 1)
required replicas are registered.

## HTTP API (device bearer auth, under `/api/bridge/archive/v2`)

All JSON responses `Cache-Control: no-store`. Errors are `{ error, retryAfterSeconds? }`
with codes and statuses from `ERRORS`. Edge machines only poll; production
never connects to them.

| Route | Owner | Body → response |
|---|---|---|
| `POST /v2/heartbeat` | scheduler | `{ protocol, bridgeVersion, freeBytes, archiveBytes }` → `{ replicaId, serverTime, pollAfterSeconds, leaseSeconds }` |
| `POST /v2/leases` | scheduler | `{ max ≤ 4 }` → `{ leases: [{ leaseId, batchId, sha256, recordCount, bytes, dataset, partition, sequence, prevBatchId, expiresAt }], pollAfterSeconds }` |
| `GET /v2/batches/:batchId` | ledger | gzip bytes, `Content-Type: application/gzip`, headers `X-Archive-Batch-Id`, `X-Archive-Sha256`; served under a live lease, an existing receipt, or for gap repair (below) |
| `POST /v2/acks` | ledger (+ scheduler releases the lease) | `{ acks: [{ batchId, leaseId, sha256, recordCount }] ≤ 32 }` → `{ receipts: [{ batchId, receiptId, status: "recorded"\|"duplicate" }], rejected: [{ batchId, error }] }` |
| `POST /v2/attestations` | ledger | `{ legacyDataset, partition, holdId, records: [{ key, dataSha256 }] ≤ 2000 }` → `{ receiptId, matched, mismatched, unknown }` |
| `GET /v2/manifest?dataset&market&source&afterSequence` | ledger | `{ batches: [header…] ≤ 500, next }` (headers, never payloads). Each header carries `receipt: { kind: "ack"\|"attested", receiptId } \| null` for the asking replica; a replica records an `attested` batch as held by its legacy import instead of downloading it |
| `GET /v2/status` | ledger + scheduler | replica view: permission, outstanding batch count/bytes, last receipt, availability |

`GET /v2/batches/:batchId` serves any stored batch to an authorized replica:
under a live lease, with an existing receipt, or with neither (sequence-gap
repair after reading the manifest; the bridge acks such a batch with
`leaseId: null`). The scheduler's lease check is informational
(`X-Archive-Access: lease|receipt|repair`). `GET /v2/status` carries
`outstandingBatches` and `outstandingBytes` (stored batches lacking this
replica's receipt). The manifest is contiguous from `afterSequence + 1`; each
header has `batchId sha256 recordCount bytes sequence prevBatchId seqFrom
seqTo kind dataset partition createdAt payloadAvailable`.

Administration (site.admin, session auth): `GET
/api/admin/guildweaver/archive/replicas` (replicas, paired devices,
protection, backlog), `PUT …/replicas/:deviceId { required?, label? }`
(grant, idempotent), `DELETE …/replicas/:deviceId` (revoke).

An ack whose lease expired is still accepted if the bytes match (`sha256`,
`recordCount`): the replica did verify and persist them; a lost or late ack
response must not cause a second download. An ack for an unknown batch or a
mismatched checksum is rejected and writes nothing.

## Scheduling (holdfast, migration 28, `feat/archive-scheduler`)

Tables (scheduler owns): `archive_leases(lease_id, replica_id, batch_id,
granted_at, expires_at, attempt)`, `archive_replica_state(replica_id,
last_heartbeat_at, consecutive_failures, backoff_until, free_bytes,
archive_bytes)`. Persisted, so a production restart loses nothing; expired
leases simply return their batches to the pool.

Availability: online ⇔ authenticated heartbeat or lease poll within
`LIMITS.offlineAfterSeconds`. Obligations: every sealed batch lacking that
replica's receipt (and not fully covered for it by attestation).

Priority, highest first:

1. Batches already received by some but not all required replicas whose
   completion makes rows prune-eligible (oldest first).
2. The oldest unarchived evidence (no required replica holds it).
3. Catch-up of a replica's outstanding obligations (oldest first).
4. Recent data.

Rules: at most `LIMITS.maxLeasesPerRequest` live leases per replica; a batch
is leased to a given replica at most once at a time; both replicas may hold
the same batch concurrently; when both are online their next batch is chosen
so they do not both start on the same newest batch (stagger) but neither
waits on the other; a slow or offline replica never blocks another; failures
back off exponentially with jitter (`min(2^n, 3600) s × (0.5–1.5)`); per-request
work is bounded (index-driven, `LIMIT`ed queries).

Implementation notes (`feat/archive-scheduler`; clarifications, not contract
changes):

- **Rows.** `archive_leases` keeps one row per (replica, batch) offered: live
  while `expires_at > now` and `reclaimed_at IS NULL`; an ack deletes it; an
  expired one is reclaimed (kept, so a re-offer counts `attempt`) lazily at
  the replica's next poll and by a bounded sweep on every lease request.
  `archive_replica_state` also holds `last_poll_at`, `last_contact_at` (any
  authorized v2 request, throttled), `bridge_version` and
  `scan_after_batch_no`, the cursor below which the replica holds every
  stored batch (receipts are never withdrawn, so it only moves forward).
- **Priority ranks** for replica *r*: 1 = *r*'s receipt completes the
  required mask; 2 = no required replica holds it and it was sealed more
  than an hour ago; 3 = held by some required replica (catch-up); 4 = recent
  unheld. Oldest batch first within a rank. Within a partition only the
  oldest obligation (after ones *r* already holds live) is offered, and
  further ones follow it in sequence order.
- **Stagger.** A batch another replica holds a live lease on is offered to
  *r* only while *r* has no live lease (an idle replica never waits). Fresh
  batches an online peer (not in backoff, not at its lease limit) also needs
  are shared out: *r* takes `ceil(n / (1 + peers))` of them, counting the
  ones it already holds.
- **Failure** = a lease reclaimed unacknowledged although the replica was in
  contact after it was granted. A replica that went away is not penalized.
  Backoff runs from the expiry, per replica; any accepted ack resets it.
- **Disk.** Leases are limited to `freeBytes − 64 MiB − live lease bytes`;
  recorded acks reduce the reported free space until the next heartbeat.
- `POST /v2/leases` without `max` means 4; `max` outside 1..4 is
  `invalid_request`. A replica in backoff gets `leases: []`,
  `pollAfterSeconds` = the remaining backoff, and `Retry-After`.
  `GET /v2/status` adds `availability` and `scheduler` objects.

## Storage controller (holdfast, migration 29, `feat/storage-controller`)

Inputs (sampled on a worker / timer, never on the request thread): filesystem
free bytes (statfs), database file size, freelist (reusable) pages ×
page size, WAL size, AH ingestion rate, archival backlog (unsealed rows,
unreplicated batch bytes), replica availability.

*Effective free* = filesystem free + reusable SQLite pages − reserve for
non-AH Guildweaver functionality (`ARCHIVE_RESERVE_BYTES`, default 2 GiB).
States: `normal → throttled → paused`, with separate enter/exit thresholds
(hysteresis) and a minimum dwell time (cooldown) before leaving a state.
State is persisted (`archive_storage_controller`); the decision is exposed as
`readArchiveIngestionGate()` in `backend/src/Archive/ingestionGate.js`:

```
{ blizzard: boolean, addon: boolean, throttle: number /* 0..1 */, state, reason }
```

Effective ingestion = administrator controls (`market_ingestion_controls`,
archive hold) **AND** the gate. The controller never turns ingestion on that
an administrator turned off. It never VACUUMs. It prunes only rows whose
`(archive_mask & requiredMask) = requiredMask` and whose retention period has
passed, in bounded transactions, preserving summaries and the coarser rows
current retention already requires. With both replicas away indefinitely,
backlog grows until the controller pauses AH ingestion; **observations missed
while paused are not recoverable**.

Initial retention targets (configurable, reconcile with `RETENTION`):
current prices retained; raw 48 h; hourly 7 d; daily 30 d; older history
pruned from production once eligible.

Implementation notes (`feat/storage-controller`; clarifications, not
contract changes; details in `docs/DATA_RETENTION.md`, "Archive-gated
retention"):

- **Retention reconciliation.** "Hourly 7 d" is the longest hourly window
  (watched items); normal items keep `RETENTION.hourlyHours` (48 h), so the
  storage budget and charts are unchanged. Daily 30 d (watched 90 d),
  weekly 52 w and monthly 24 months as `RETENTION`. Targets are minimum
  ages: a row also needs its coarser roll-up and protection.
- **Activation.** Automatic pruning of gated tables needs
  `ARCHIVE_RETENTION=on` (off by default); ingestion protection is always
  on. Explicit calls (offline rebuild, tests) are gated by protection only.
- **Gate.** The persisted gate is the storage decision alone; callers
  compose it with the administrator's controls (a truthy `killSwitch` is
  off) and the hold, so an administrator change applies at once. Throttle:
  polling intervals × 1/throttle (at most 8×); addon uploads admitted for a
  stable share `throttle` by idempotency key. An unreadable gate is closed.
- **Cooldown.** A state is relaxed one level only after every signal has
  been past its exit threshold *continuously* for `cooldownSeconds` and
  the state was held that long. Escalation is immediate.
- **Backlog.** Unreplicated batch bytes plus unsealed rows (150 B per
  series row, the measured raw-row size for raw). It pauses only while
  fewer than the quorum of required replicas are online (seen within
  `LIMITS.offlineAfterSeconds`); with them online it throttles at most.

## Bridge (guildweaver-bridge, `feat/edge-replication`)

`src/archive/protocol.js` is a byte-identical copy of the holdfast file. The
replication service is **off by default**; `gw archive enable` turns it on for
a research device. Local root: `archive.root` in config, else
`$GUILDWEAVER_DATA_ROOT/archive`, else `<app data>/archive`. Layout:

```
<root>/
  README.md                     human-readable dataset documentation
  replica.json                  website, replicaId, protocol, created
  legacy/<import-id>/           original v1 archives, untouched, + verification report
  v2/<dataset>/<source>/<market-slug>/<YYYY-MM>/<sequence>-<batchId>.json.gz
  v2/<dataset>/<source>/<market-slug>/manifest.jsonl   one header per verified batch
  state/sync.json               durable checkpoints (atomic replace)
  tmp/                          partial downloads; never counted
```

A batch is acknowledged only after: bounded download to `tmp/`, `decodeBatch`
verification (checksum, ids, record checksums, counts), continuity against the
partition's previous verified batch, `fsync` of file and directory, atomic
rename into place, and the manifest append is durable. Restart after persist
but before ack re-acks the persisted batch without downloading it.

## Ownership

| Worktree / branch | Repo | Owns (create/modify) | Must not modify |
|---|---|---|---|
| contracts `feat/archive-contracts` | both | `Archive/protocol.js`, this doc, fixtures, `Archive/migrations/index.js`, router/gate stubs | — |
| 1 `feat/archive-ledger` | holdfast | `Archive/ledger*.js`, `Archive/routes/ledgerRoutes.js`, `migrations/027_archiveLedger.js`, raw-log insert in `marketRepository.addMarketSnapshotItemsInDatabase`, admin replica grant routes in `guildweaverAdminRouter.js` | protocol.js, scheduler/controller files, prune steps |
| 2 `feat/archive-scheduler` | holdfast | `Archive/scheduler*.js`, `Archive/routes/schedulerRoutes.js`, `migrations/028_archiveScheduler.js` | ledger tables' schema |
| 3 `feat/edge-replication` | bridge | `src/archive/*` (except protocol.js), `src/archive.js`, `src/config.js` archive keys, `src/gw.js`/`cli/registry.js` archive help, background wiring | protocol.js |
| 4 `feat/storage-controller` | holdfast | `Archive/storageController*.js`, `Archive/ingestionGate.js`, `migrations/029_storageController.js`, gating in `marketSeries.seriesPruneSteps` and `marketRepository` prune/maintenance functions, `marketRefresh.js` gate checks | ledger/scheduler internals |
| 5 `test/archive-lifecycle` | both | `test/archiveLifecycle*.test.js`, `testSupport/archive*.js` | production code (reports defects to owners) |
| 6 `feat/restore-market-ingestion` | guildweaver + holdfast | addon `Systems/AuctionCapture.lua` and its specs; holdfast `migrations/030_marketRestore.js`, rollout flags in ingestion controls, AH freshness/status | prune and controller code; must ship with ingestion **off** |

Merge order: contracts → ledger → scheduler ∥ bridge → storage controller →
lifecycle tests → restore. Nothing is deployed, retention activated,
production data deleted or ingestion enabled without explicit human approval.
