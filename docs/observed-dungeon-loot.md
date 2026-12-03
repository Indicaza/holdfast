# Observed dungeon loot: attribution, counting, provenance

How loot players see in dungeons enriches the dungeon loot catalog ([DUNGEON_LOOT.md](DUNGEON_LOOT.md)) and the public Dungeon Atlas. The confidence `reported` now also covers a loot-window sighting whose corpse was not confirmed (see Attribution).

## Attribution

Only a loot window that tied an item to a corpse (`GetLootSourceInfo`, the corpse's GUID) makes the item that creature's drop, and so a boss's. Everything else seen in a dungeon is kept without a source: the catalog's `instance` source (shown as "Source not identified"), confidence `reported`, never under a boss. Code: `backend/src/Loot/lootAttribution.js`.

The `mob_loot` contract the server accepts (payload schema 1; every field below is optional except `capture.attribution`):

| Field | Values | Meaning |
| --- | --- | --- |
| `capture.attribution` | `loot_source_pairs` (the add-on's word since payload 1), `confirmed` | every output was tied to this corpse |
| | `uncertain`, `unattributed`, or any other lower-case word | outputs are not tied to this corpse |
| `attribution` (payload level) | the same words, or `{ confidence }` / `{ level }` / `{ basis }` | overrides `capture.attribution` for the window |
| `outputs[].attribution` | the same | overrides both, for that output |

A word the server does not know is accepted and counts as `uncertain`: a newer add-on can never make an item a boss's drop with a word this server has not learned, and an older server never rejects its windows. A malformed value (not a lower-case word) rejects the event as before.

What an unconfirmed output does: its name, quality and icon are learned; it is **not** added to the creature's public loot (`game_loot_outputs`), not counted in that boss's observed drop rate, and it makes the window `partial` (no denominator); in the catalog it becomes one `loot_window` sighting under the `instance` source.

### `dungeon_loot` (add-on, payload schema 1)

On WoW Forever creature GUIDs in dungeons are often hidden, so a loot slot cannot always be tied to its corpse; such items, and items read from loot messages in chat, arrive as `dungeon_loot` (stream `dungeon_loot:<characterId>:<observationId>`):

`{ schemaVersion: 1, observationId ("w:<time>.<seq>" windows, "c:<time>.<seq>" chat), evidence: "loot_window" | "chat_loot", attribution: "unattributed", attributionReason, source: { kind: "unknown" }, recipient?: "self" | "group_member", outputs: [{ itemId, name, qualityId, iconFileDataId, quantity, isQuestItem }], context: { instance, dungeonRun?, lootMethod }, capture: { visibility, yieldBasis, inspection: "partial", partialReason: "unattributed", slotCount, observedAt } }`

Each item (quest items aside) becomes one `loot_window` sighting under the dungeon's `instance` source, confidence `reported`, whatever the payload's attribution says: never a creature's or a boss's drop, never a kill or a drop in a rate, never the creature's public loot. Outside a party or raid instance nothing is recorded. Counting: an observation resent is counted once (per account, character and `observationId`); the same window contents, or the same loot message, reported by another guildmate in the same dungeon, difficulty, build and realm within about two minutes (`capture.observedAt`, in 120-second buckets with their neighbours) is the same sighting. `recipient` is accepted only as `self` or `group_member`: never a name. The run link (`context.dungeonRun`) is not stored for these yet.

Additive fields the server tolerates and ignores unless stated: `mob_loot.source.role` / `roleBasis`, `mob_loot.capture.observedAt`, `loot_roll.context.source.role` / `roleBasis`, `loot_roll.outcome: "not_won"` (already accepted).

`loot_roll`: a roll is always a sighting in the dungeon under no source (`instance`, confidence `reported`), whatever its outcome (`offered`, `won`, or `not_won`: someone else's win is still an item seen dropping). A roll is never tied to a corpse by the loot window's source pairs, so `context.source` with `basis: "loot_window_single_source"` (the looter's client saw the item on one corpse) is kept only on the player's private roll record (`loot_roll_events.source_npc_id`), never in the catalog. Rolls an older server filed under such a creature are read as the dungeon's; their rows are left as they are. `acquired` may carry any basis word (for example a winner read from chat); only `outcome: "won"` with `chat_loot_self` says the player received the item.

## Counting

- A loot-window sighting is one item on one corpse, keyed by the corpse's GUID on its realm and game build: several guildmates looting one corpse, in any client language, a window reopened after `/reload`, or an upload retried all count once (`dungeon_loot_sightings`, migration 32; holds hashes only, no player).
- A roll is one roll however many group members' add-ons report it: each client has its own roll key, so a roll of the same item in the same dungeon, difficulty and build by another character within 120 seconds is the same roll (whether or not either client named a source). Two real rolls of one item that close together are rare; merging them only undercounts. A newer revision of a roll (its outcome, for example after a `/reload`) replaces the old one's outcome and is never a second roll.
- One drop seen by one player's client as both a loot window (`mob_loot` or `dungeon_loot`, or a loot message) and the group roll that followed is one observation: both carry the client's run (`context.dungeonRun.runId`), and a run's sightings and rolls of one item pair one to one, whichever arrives first. A creature's confirmed drop still counts under the creature; only the dungeon-level duplicate is left out. Evidence without a run id is not paired. Two players' clients have different runs: their rolls are matched as one roll, their identical windows as one window (above), but one player's window is not matched against only another player's roll.
- A newer revision of a `dungeon_loot` observation counts only the items it did not hold before.
- `evidenceCount` is how many times an item was seen, never a rate. Drop rates exist only for atlas bosses and rares (`loot_opportunities`, [loot-sources.md](loot-sources.md)), from complete windows, with the 95% Wilson interval, the kill count, and `status: "preliminary"`; they are never public.

## Provenance

Observed loot enriches the curated tables and never replaces them. The Classic reference loot and ForeverDB's lists (`referenceLoot`, `foreverLoot`) are served unchanged; what players saw is the catalog's `sources`, each item with its evidence and confidence. A boss's catalog item that no reference table lists is a newly found relationship (shown as "new" in the journal). A reference item is `observed: true` when players saw it drop anywhere in that dungeon (a loot window or a roll, not a journal list); the journal shows it as seen from a boss only when the boss's own catalog source holds it.

Item facts: curated facts win field by field; a field they lack (Forever's own items no source grades) takes the quality and icon a player's client reported. Placeholder renders ("Retrieving item information") and the choice between captures are handled by the shared tooltip helpers (`Items/tooltipRows.js`: `awaitsItemData`, `tooltipRichness`); a `game_item_definition` must already say `complete: true` and `rendered: true` to be accepted.

The public atlas (`/api/game-data/v1/dungeons`) reads the catalog on every request: a new sighting is public at once, behind at most the minute of public HTTP caching (`max-age=60, stale-while-revalidate=120`). It leaves out who, when and rates.

## Recovering older observations

`backend/scripts/recoverObservedDungeonLoot.mjs` scans the stored `mob_loot` and `dungeon_loot` telemetry of a database for dungeon loot the catalog or the observed rates never received (for example boss kills from before migration 25, which had no backfill, or windows an older add-on did not label as a dungeon) and prints a report: counts, and each candidate item→source relationship with its evidence (corpses, observers, builds, first and last sighting) and confidence. It names no player, character, account or GUID.

```sh
# A dry run on a copy of the database: opened read-only, nothing is written.
cd backend
node scripts/recoverObservedDungeonLoot.mjs --db /path/to/copy-of-holdfast.sqlite
node scripts/recoverObservedDungeonLoot.mjs --db /path/to/copy-of-holdfast.sqlite --json > recovery.json

# Project the candidates (same functions as live ingestion; idempotent). --migrate first updates an older copy's schema.
node scripts/recoverObservedDungeonLoot.mjs --db /path/to/copy-of-holdfast.sqlite --apply --migrate
```

Use a restored backup or a downloaded copy, never the live server's file. `--apply` refuses to run when `NODE_ENV=production` or on Render.

On deploy the server runs the same recovery once by itself, before it takes requests (startup phase `observed_loot_backfill`, `backfillObservedDungeonLootInDatabase`): it only reads stored telemetry, projects what it finds through the live ingestion functions in one transaction, and records `observed_dungeon_loot_backfill_v1` in `app_meta` in that transaction, so a restart does not run it again. Running it again anyway counts nothing twice (every corpse, observation and roll keeps its sighting key). It covers the raw telemetry still retained.

Live ingestion and the recovery read an observation's dungeon the same way (`backend/src/Loot/dungeonIdentity.js`): what the add-on said; the atlas's name when the client hid the instance's name; the atlas's type for an instance id it knows as a dungeon when the add-on sent no type. An observation with no instance id, or an instance labelled as something other than a party or raid, is stored and never projected into a dungeon.
