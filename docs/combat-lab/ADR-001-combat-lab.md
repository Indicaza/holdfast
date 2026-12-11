# ADR-001: Combat Lab architecture

Status: proposed · 2026-12-11 · covers holdfast, guildweaver (addon), guildweaver-bridge

Combat Lab turns everyday play into combat knowledge. It records what a player actually did, simulates what they could do, and recommends upgrades they can actually get. This record fixes what we build on, the contracts between the three repositories, and the order of the work. The contracts themselves are in [contracts.md](contracts.md).

## 1. What we verified

| Fact | Evidence |
|---|---|
| WoW Forever is product `wowf`, client **1.60.1** (build 71139 live), TOC Interface **16001**. The level cap is 60. | `/Applications/World of Warcraft/.build.info`, `Guildweaver.toc` |
| Addons **cannot** read the combat log on Forever. Midnight-era restrictions apply: `COMBAT_LOG_EVENT_UNFILTERED` registration is blocked, `CombatLogGetCurrentEventInfo` is unavailable, and unit health is a secret value. | Blizzard "Addon Disarmament" post; wowforeverguides developer guide checked against build 71139. Not tested in game by us. |
| The client still writes **native combat log files** (`Logs/WoWCombatLog-MMDDYY_HHMMSS.txt`) with `COMBAT_LOG_VERSION 22`, `ADVANCED_LOG_ENABLED`, `BUILD_VERSION 1.60.1`, plus `COMBATANT_INFO`, `SWING_DAMAGE_LANDED` and the advanced unit block (health, power, AP, SP, position). | wowsims/forever `docs/evidence/EV-0139`, `EV-0158`, `EV-0227`, `EV-0232`, which analyse hundreds of real Forever logs |
| Combat logging is **off by default**. This machine's `_forever_/Logs` has no combat log, and `auto_combatlog = false`. | Local inspection |
| `COMBATANT_INFO` lists the gear, talents and auras of **every** player in range, not only ours. | Same evidence docs |

What this means: capture has to come from the **log file read by the Bridge**. The addon can only switch logging on (`LoggingCombat`, the `advancedCombatLogging` CVar) and supply identity and context. It never reads combat events.

## 2. What we reuse

| Need | Existing piece |
|---|---|
| Upload transport, auth, dedupe | `POST /api/bridge/telemetry`, device bearer tokens, `Idempotency-Key`, `guildweaver_telemetry_records` uniqueness, bridge backpressure |
| Event domains | `Telemetry/handlers` `recordEvent` pattern (`gathering_loot`, `dungeon_run`) |
| Character, gear, talents, stats | Character read model (`character_sections`), `readCharacterArmoryFromReadModel` |
| Items | `Items/itemService.js` (written with MCP in mind), `Atlas/data/item-definitions.json` (stats, armor, weapon damage, required level, class mask) |
| Prices | `Market/marketRepository.js` (`readPrices`, `readItemSeries`), `marketModel.js` `freshness`/`confidence` |
| Dungeons, bosses, creatures | `dungeon_runs`, `Atlas/atlasRepository.js`, loot observations |
| Quest rewards, wishlist | `Atlas/data/quest-catalog.json`, `Loot/wishlistRepository.js` |
| Local identity | Addon SavedVariables `meta.installationId`, `characterIds`, `characters[*]` (realm, class, level, GUID-free) |
| Dungeon correlation | Addon `dungeon_run` (runId, instanceId, server-epoch start/end, boss checkpoints) |

## 3. Decisions

**D1. Capture.** The Bridge tails `Logs/WoWCombatLog*.txt` with zero new dependencies. It keeps a byte offset per file (resumable), handles a file that is truncated or replaced, skips files for other game flavors, and bounds its in-memory queue. The parser is ours: no maintained MIT parser handles the v22 format, and WoWAnalyzer is AGPL and browser-only. It works line by line, is driven by the header, and tolerates unknown events.

**D2. Segmentation** happens on the Bridge. `ENCOUNTER_START`/`END` give boss encounters. Otherwise an encounter is the stretch from the player's first hostile action to 6 s with no hostile action. Kinds: `boss`, `dungeon_trash`, `solo`, `pvp`, `unknown`. Tags: `single_target`, `multi_target`, `tanking`, `farming`, `healing`. Encounter keys are stable and come from (characterId, UTC start ms, first event digest), so re-reading a file sends no duplicates.

**D3. Storage.**
- **Local:** gzip NDJSON encounter files under `<data root>/combat/`, bounded by a byte cap (default 512 MiB) and an age cap (default 90 days), oldest first. Each encounter keeps a player-centric event stream for later profiling.
- **Server:** compact summaries only, about 2–6 KB each before gzip, capped at **2,000 encounters per character** (bosses are kept longest) and **500 synced encounters per character per day**. Raw logs never leave the machine.
- **Log files:** WoW's own log files are the user's. We never delete them by default. `combat.pruneProcessedLogs` (off by default) removes fully read, closed logs older than N days.

**D4. Privacy.** The player's own character is the only one identified by name. Other players appear only as counts of classes, levels and roles. Their names, GUIDs and gear are dropped on the Bridge before anything is stored or sent. Pets and guardians are credited to their owner. Creatures are identified by npcId, and their GUID spawn IDs are dropped.

**D5. Simulation engine: wowsims/forever** (MIT, active daily, prebuilt `wowsimcli` binaries for darwin, windows and linux on amd64 and arm64, RaidSimRequest/Result protobuf-JSON, seeded, multi-threaded, all Warrior specs including Protection with TMI).
- **Limit:** it simulates **level 60 only** (`CharacterLevel = 60`). For levels 10–59, mythicsim-forever-engine (MIT, Rust, has a coverage gate) is the candidate second engine. It has no binaries and needs its own addon's character sheet, so it is deferred.
- **Leveling characters** get deterministic stat-based estimates, clearly labelled as estimates rather than simulations.
- **Pinning:** we pin an exact `wowsimcli` release and its SHA-256, send `apiVersion`, and never call `wowsimcli update`.
- **Attribution:** wowsims asks for a user-visible link back. Combat Lab shows "Simulation by wowsims".

**D6. Where simulations run.** They run on the **player's machine, through the Bridge.** The production host (0.5 CPU, 512 MB) never simulates.
- The website and MCP enqueue bounded jobs in `combat_sim_jobs`. The Bridge claims jobs on its existing poll, runs the engine in a child process with a timeout, and posts the result back.
- Results are cached by `(request hash, engine id, engine version)`.
- If no Bridge is online the job expires with `bridge_offline`. We never fall back to a server run.

**D7. Engine adapter.** Holdfast builds an engine-neutral `gw.sim.request/1` from character data. The Bridge's adapter turns that into the engine's own request and turns the result into `gw.sim.result/1`.
- Anything the adapter cannot represent goes into `unsupported[]`.
- The result `status` is `unsupported` when any of those gaps affect the requested metric, so a misleading number is never returned silently.

**D8. Shared service layer.** `backend/src/CombatLab/services/` holds plain functions `(ctx, input) → result`, where `ctx = {db?, actor: {memberId, scopes, via}}`.
- Every function checks ownership itself.
- REST routes and MCP tools are thin adapters over these functions. Neither touches tables directly.

**D9. MCP.** Stateless Streamable HTTP at `/mcp` on the existing Express app, using the official TypeScript SDK v2 (`@modelcontextprotocol/server` + `@modelcontextprotocol/express`, spec `2026-07-28`). The SDK's legacy mode also serves older `initialize` clients.
- **Auth phase 1:** personal access tokens (`gwp_…`, stored hashed, with scopes `read`, `wishlist:write`, `sim:run`). These work for Claude custom connectors, Claude Code and MCP Inspector.
- **Auth phase 2:** an OAuth 2.1 authorization server on our Discord login (PKCE S256, RFC 9728 metadata, CIMD plus DCR). It is required for ChatGPT and is a separate PR.
- **Tool annotations:** read tools are marked `readOnlyHint`, and mutations need a write scope.
- **Long-running work:** sim jobs return a `jobId` plus `get_simulation_status` and `cancel_simulation`, which every client understands. The optional `tasks` extension can come later.
- **Untrusted text:** tool output wraps item text and player text as data.

**D10. Provenance everywhere.** Every value carries `provenance: observed | inferred | simulated | estimated | reference`. Every record carries `gameBuild`, `realm`, `observedAt`, and for simulations `engine{id,version}` and `mechanicsVersion`. Confidence comes from sample size, completeness and coverage. Numbers are rounded to what they can support.

**D11. No LLM in any calculation path.** Simulation, estimates, optimisation and segmentation are deterministic code. AI assistants only call tools and interpret the results.

## 4. Storage budget (production)

| Table | Bound | Estimate |
|---|---|---|
| `combat_encounters` | 2,000 per character | about 3 KB gzip → about 6 MB per character worst case |
| `combat_sim_jobs` | 5 open and 100 new per member per day; finished rows pruned after 14 days | under 1 MB per active member |
| `api_access_tokens` | 10 per member | negligible |

All three join the storage-domain map. Ingest honours the existing storage controller: it pauses with 423 when the disk is low.

## 5. Risks and unsupported

- The advanced-field layout of v22 is inferred from the retail format and the evidence documents. **No real Forever log has been parsed by us yet.** The parser is defensive and counts unparsed lines, and the first real log is the acceptance test.
- Whether Forever fires `ENCOUNTER_START`/`END` in 5-player dungeons is unverified (addon README). Segmentation falls back to boss npcIds from the Atlas.
- Combat log timestamps are local wall time with a UTC offset (v22 writes `-5` and similar). Correlating with dungeon runs (server epoch) uses that offset with a ±120 s window.
- wowsims mechanics coverage and its proto field names change nightly. We pin a release, and the adapter's tests run against fixture JSON from that release.
- Personalised profiles can describe *what* a player did, not *why*. Inferred priorities are labelled as inferred.
- The addon may be unable to call `LoggingCombat` on Forever, since it may be protected. In that case Combat Lab asks the player to type `/combatlog` once. Advanced logging is a saved client setting.

## 6. PR sequence

| # | Repo | PR | Priority | Depends on |
|---|---|---|---|---|
| 1 | holdfast | This ADR and contracts | P0 | — |
| 2 | addon | Turn on combat logging and advanced logging; remove the dead CLEU path | P0 | — |
| 3 | bridge | Combat log reader, parser, segmentation, local store, summary sync | P0 | 1 |
| 4 | holdfast | `combat_encounter_batch` ingest, `combat_encounters`, combat services and REST | P0 | 1 |
| 5 | holdfast | Service layer, MCP server, personal access tokens, read tools, local test client | P0 | 1, (4 for combat tools) |
| 6 | holdfast + bridge | Simulation jobs, wowsims adapter, Warrior level 60 vertical slice | P1 | 1, 3, 5 |
| 7 | holdfast | Upgrade planner: budget, objectives, attainable sources, Pareto results; MCP `find_upgrades` and `optimize_shopping_list` | P1 | 5 |
| 8 | holdfast | Combat Lab workspace section (history, "how am I doing", "what should I buy") | P1/P2 | 4, 7 |
| later | — | OAuth for ChatGPT, encounter profiles, behaviour profiles, build search, predicted-versus-observed tracking | P2/P3 | — |

Migration numbers are reserved so parallel branches do not collide: **34** combat encounters, **35** API access tokens, **36** simulation jobs.
