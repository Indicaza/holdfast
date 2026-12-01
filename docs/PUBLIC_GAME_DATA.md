# Public item catalog and game facts

The first dataset journey is `/items` → item → observed sources → crafting uses. Anyone can browse it without Discord sign-in. Facts are scoped to an explicit client build and locale; the interface picks the newest observed scope when the URL has no scope. Item and recipe links retain that scope.

## Game facts and private information

Facts about the game world are public. Who observed them is not.

- **Shared game facts:** an item's class, equipment slot and required level describe the game, not a player. They need no minimum number of contributors, so one observation is enough. The catalog reads them from the Auction House item index instead of keeping its own copy. Use existing data this way where practical, so one system's facts improve another.
- **Incomplete or wrong:** treat observed facts as both possible. Prefer verified definitions when there are any, and use observed values only to fill gaps. Never guess a missing value: an item that cannot be placed is unclassified. Browsing by name or rarity lists those items last, and search finds them like any other item.
- **Always private:** player identities, individual activity, account information, private telemetry and raw payloads. Public responses name each field they return.
- **Limits:** this covers the class, slot and required level of items. It does not cover names or tooltips from the index, or any other data. Rules that protect players stay as they are, including the contributor minimums for [locations](#world-atlas).

## Read-only API

| Endpoint | Purpose |
| --- | --- |
| `/api/game-data/v1/icons/132889` | Public icon redirect, restricted to observed item FileDataIDs |
| `/api/game-data/v1/scopes` | Available build/locale pairs and item counts; at most 100 scopes |
| `/api/game-data/v1/items?build=70338&locale=en_US&q=linen` | Search names or an exact item ID, and filter and sort the results |
| `/api/game-data/v1/facets?build=70338&locale=en_US` | What that scope can be filtered by: categories and equipment slots with item counts, the highest required level, professions, and how many records are incomplete |
| `/api/game-data/v1/items/2589?build=70338&locale=en_US` | Base definition, sources, recipes, and approximate map cells |

`build` and `locale` are required on item endpoints. Canonical locales look like `en_US`; `und` means language unknown. Search is case-insensitive, treats SQL wildcard characters literally, and accepts up to 100 characters. Results sort by item ID unless `sort` is `name` or `quality` (rarest first). Without `q`, those two list unclassified items last; `after` is the ID of the last item seen in any sort, `nextAfter` is null at the end, and `total` counts every match. Default page size is 40, and `limit` accepts 1–100. The optional `quality` filter accepts an item quality ID from 0 to 8 and combines with search and pagination. Item pages cap observed sources, Classic reference sources, and each recipe relationship at 50, with truncation flags, and map cells at 100. A known Classic item without observations in the selected scope is available by ID with `item.referenceOnly`; its `referenceSources` are separate from observed sightings. Unknown items return 404. Unknown, repeated, or invalid inputs return 400 and errors are not cached. JSON responses use ETags and 60-second public cache headers. The API has a 120-request/minute/IP limiter (icons have their own, 600) and no public mutation routes.

More optional filters combine with search and paging:

| Filter | Meaning |
| --- | --- |
| `category` | A path of Auction House category keys, such as `armor/mail/chest`, or `unclassified`. Each listed item's `category` has its labels. |
| `slot` | An equipment slot key from `facets` |
| `minLevel`, `maxLevel` | Required level, 0–1000 |
| `profession` | A profession ID. Matches items its recipes in this scope make or use. |
| `records` | `all` (the default) or `resolved`, which lists items with a name and an icon. With `q`, `resolved` also finds named items without an icon, and an exact ID finds any record. |

An item whose class, slot or level is unknown never matches a filter on it. Category, slot and level come from the Auction House item index (`market_item_meta`), which covers every build and language together and may be a few minutes behind. Public item definitions and Blizzard's item data come first; an Auction House scan only fills a gap. See [Game facts and private information](#game-facts-and-private-information). The catalog never writes to the index or reads its names or tooltips.

This API is usable by a future read-only chat integration without exposing a player profile. Public pages are client-rendered; providing a JSON endpoint does not automatically register a ChatGPT tool or guarantee crawler indexing.

## Dungeon Atlas

| Endpoint | Purpose |
| --- | --- |
| `/api/game-data/v1/dungeons` | Every dungeon, raid and wing (`dungeons`, `atlasDungeons`, `atlasWings`; `degraded` names a missing layer) |
| `/api/game-data/v1/dungeons/{id}` | One dungeon: bosses, abilities, maps, loot, quests and published editorial content |
| `/api/game-data/v1/dungeons/{id}/quests?include=default\|all` | The dungeon's quest catalog |

`{id}` is an instance ID (`36`), a dungeon key (`deadmines`) or a wing key (`scarlet-monastery:library`). Responses have the shapes of [the atlas contract](dungeon-atlas-contract.md), so one interface draws both. Differences from the signed-in responses:

- Item facts come only from `public_game_items` and the checked-in reference loot. The Auction House item index is never used: reading it writes to it, and its tooltips can come from one player's client.
- `dungeon_runs` is not read, so `difficulties` is `{}` and it adds no boss names. `changes` is `[]`.
- Evidence has only `provenance`, `status`, `evidenceCount`, `firstBuild` and `lastBuild`: no times. Measured drop rates (`observedLoot`) are left out; the checked-in reference rates are included.
- `wishlisted`, editors' verification notes, publish times and drafts are left out. Readiness, plans, runs and wishlists have no public route.
- At most 200 sources and 200 items per source come from the observed catalog; `truncated` says when there were more. The checked-in atlas itself is not cut.

An undeclared, repeated or invalid input (including `character`) answers 400, an unknown dungeon 404, a failure 500 without details. Errors are `no-store`.

### World Atlas

`/map` uses the existing maps and zone art. Signed-out requests read the same curated game-fact projection as the public item catalog.

| Public endpoint | Contract |
| --- | --- |
| `/api/game-data/v1/world-atlas/map` | Sources, coarse cells, and zone totals. Optional `discipline`, comma-separated `source` keys (up to 50), `item` (ID or legacy item key), or `q` (up to 100 characters). |
| `/api/game-data/v1/world-atlas/sources/{key}` | A source summary and item counts, optionally limited to one `map` ID. |

The public atlas reads the newest 25,000 open-world observations, shared evenly by the disciplines a request covers: one discipline or source can use them all, and combat or dungeon loot never uses up a resource's share. `game_loot_observations_world_idx` keeps that read bounded. It returns at most 300 sources, 5,000 map cells, and 100 outputs per source, taking each discipline's busiest sources and each source's busiest cells first, so common ones do not crowd out rare ones. `truncated` says when a response cap left something out; observations older than the sample do not set it. Resources at fixed spots (herbs, ore veins and fishing pools) are published from one report. Creatures (skinning and loot) and open water are recorded where a player stood, so their sources, names, cells and item counts each need at least three distinct contributors in their respective aggregate. Locations are 2% cell centers, representing approximate positions at gather or loot time. Zone totals are sums of returned qualifying cells. Crowd-sourced gathering rates describe observed loot windows in this sample. Creature tables show sightings only because the data does not cover all eligible kills. Unsupported locations, sparse data and rows outside the sample may leave the map or a resource's details empty.

### Adding another public resource

1. Server: declare routes with `publicRead` (`backend/src/PublicApi/publicApi.js`), with a parser for every input. `read` gets only the parsed inputs, never the request, so an answer cannot depend on the session. Read public sources, and name each returned field with `pick`. Mount the router under `/api/game-data/v1`. `backend/src/Atlas/publicAtlas.js` is the example; lists that grow also need a cursor and limit, as `/items` has.
2. Browser: in the tool's data hooks, use the public URL when `usePublicData()` (`frontend/src/Api/publicData.js`) is true, and send nothing for personal data. Item icons switch on their own. Then mount the tool in `GuestSection` (`frontend/src/Player/PlayerDashboard.jsx`).
3. Tests: seed private data, then check that none of it is in the answer, reads write nothing, every session gets the same answer, and the private routes still answer 401 (`backend/test/publicAtlas.test.js`).

## Evidence contract

`mob_loot` payload v1 has one numeric NPC source, its exact source GUID, and positive item quantities assigned by the client's per-slot GUID/quantity pairs. The addon never assigns an entire area-loot window to the current target. Names are optional; NPC IDs remain searchable evidence when a source was never targeted. Skinning, container/object loot, coins/currencies, incomplete mappings, and empty windows do not become corpse drop observations.

The server hashes a corpse identity scoped by region, realm, build, and locale, then stores each item once with its **maximum observed quantity**. Duplicate bridge retries, corpse reopens, later partial views, and multiple party observers do not add quantity or another sighting. Additional items can extend a cumulative corpse report. GUID lifetime is client/server-defined; these are best-effort unique-corpse sightings, not an authoritative kill census.

Sources remain separated by activity, gathering discipline, numeric source identity, map, instance, and difficulty. The corpus has visibility, quest-eligibility, and submission biases. A source table's sightings are positive observations for that item, never a denominator of eligible kills. Empty/unseen loot is not a zero drop. The first release exposes no drop percentages. Loot-window units describe what was offered, not proof of acquisition. These are client-reported, unverified game facts.

## Public boundary

Public readers query dedicated fact tables, not private telemetry, character snapshots, or arbitrary catalog metadata. A separate `game_item_definition` stream scans a bare `item:<id>` reference with a rendered `SetHyperlink` tooltip. The ingest handler requires that reference, capture basis, and renderer; item-instance links are rejected. The projection whitelists static fields and strips identity hyperlinks, raw GUIDs, and creator lines. Existing rich bag/equipment `item_definition` tooltips are never exported.

Recipe projections include only IDs, game names, profession identity, output quantities, requirements, and reagent IDs/quantities. They omit known/craftable flags, owner identity, inventory availability, cooldowns, instance links, and observed-item tooltips. Seeing an item in a bag provides no source attribution.

Public responses omit player/member/guild/character/device/installation identities, raw corpse GUIDs, private observation keys, exact capture timestamps, individual sessions, inventories, and paths. Precise UI-map coordinates stay in private observations. Public map cells are 2% wide, report the cell center, and, except for herbs, ore veins and fishing pools, require at least three distinct contributing members in the same source/map/instance/difficulty/position-kind cell. Duplicate observers of a shared corpse count conservatively as one contributor. Positions mean **player at looting/cast**, not a measured NPC/node spawn position. Unsupported coordinates remain missing.

## Persistence and rollout

Migration 11 adds the fact tables and indexes without changing released migrations or private economic tables. New projections commit atomically with telemetry ingest. Facts survive bounded raw-history pruning. Startup performs an idempotent, transactionally marked backfill from durable gathering observations and canonical profession states in bounded batches. Existing gathering records have unknown locale (`und`); private item-instance definitions are deliberately excluded. A startup backup remains required before migrations; allow time for the first backfill on a large corpus.

Merge/deploy the website first, then distribute the addon; the bridge contract PR verifies compatibility and needs no runtime configuration change. Older addons continue to upload their existing event types. New item base descriptions fill on subsequent item sightings or inventory refreshes.

## Verification

Automated checks cover exact allocations, duplicate/reopen/reload suppression, shared-corpse aggregation, mixed sources, skinning exclusion, invalid coordinates, privacy whitelists, build/locale isolation, stale and sparse reports, rollback, migration/backfill, pagination, public browser search/deep links, recipe navigation, empty states, mobile layout, and bridge retries.

Live-client testing remains required after the game returns: loot an ordinary corpse; area-loot two NPC types with a shared stack; compare two party observers; reopen/reload; skin a previously looted corpse; loot a dungeon boss; observe an uncached item; use a map that cannot return player coordinates. Reload/logout to flush SavedVariables, run the bridge, and verify `/items`. The first release does not add an in-addon search UI, MCP server, chat app, or expiring player snapshots.

### World Atlas creature types

The map response includes a nullable `creatureType` field on creature loot sources. The Atlas groups published creatures by the AzerothCore reference creature type when both the NPC ID and published name match. New or unmatched creatures remain Unclassified. The reference covers creature templates with spawns in Kalimdor or the Eastern Kingdoms. It is a WotLK emulator snapshot and does not establish the creature's type on Forever.

The bundled extract comes from the [AzerothCore world database at the pinned revision](https://github.com/azerothcore/azerothcore-wotlk/tree/6ffb62abb867dabb258de6813ff5d06d6b011543/data/sql/base/db_world) under GPL-2.0. To reproduce it, pass that revision's `creature.sql` and `creature_template.sql` to `node backend/scripts/importWorldAtlasCreatureTypes.mjs creature.sql creature_template.sql`. The extract only annotates existing results after publication thresholds are applied.
