# Combat Lab contracts (v1)

These contracts are shared by holdfast, guildweaver-bridge and the guildweaver addon. Change one only in a coordinated PR. Field names are camelCase.

The rules that apply to every contract:
- All times are ISO-8601 UTC strings.
- All durations are integer milliseconds.
- Money is integer copper.
- `provenance` is one of `observed | inferred | simulated | estimated | reference`.

---

## C1. `combat_encounter_batch`: Bridge to holdfast

The Bridge sends this through the existing transport, `POST /api/bridge/telemetry` (headers, idempotency and backpressure stay unchanged).

```jsonc
{
  "streamKey": "combat:<characterId>:<batchId>",
  "kind": "event",
  "revision": 1,
  "envelope": {
    "schemaVersion": 1,
    "eventType": "combat_encounter_batch",
    "payloadSchemaVersion": 1,
    "capturedAt": 1765432100,          // epoch seconds, as other envelopes
    "characterId": "<from SavedVariables meta>",
    "installationId": "<from SavedVariables meta>",
    "realm": "...", "region": "us", "locale": "enUS",
    "gameBuild": { "version": "1.60.1", "build": "71139" },
    "addon": { "name": "guildweaver-bridge", "version": "0.10.0" },
    "payload": { /* CombatEncounterBatch */ }
  }
}
```

### CombatEncounterBatch

```jsonc
{
  "batchId": "cb-<16 hex>",            // sha256(characterId + sorted encounterKeys) prefix, so a resend gets the same id
  "log": { "combatLogVersion": 22, "advanced": true, "buildVersion": "1.60.1", "projectId": 0 },
  "encounters": [ /* EncounterSummary, at most 25 per batch */ ]
}
```

### EncounterSummary

All arrays have a maximum length and are sorted by importance. The Bridge drops anything past the limit and adds the number dropped to `completeness.truncated`.

```jsonc
{
  "encounterKey": "ce-<24 hex>",       // sha256(characterId|startedAtMs|digest of first 8 player events)
  "startedAt": "2026-12-05T20:46:28.123Z",
  "endedAt": "...", "durationMs": 41250,
  "kind": "boss|dungeon_trash|solo|pvp|unknown",
  "tags": ["single_target","multi_target","tanking","healing","farming"],
  "outcome": "kill|wipe|death|victory|incomplete|unknown",
  "encounter": { "encounterId": 1234, "name": "Boss", "difficultyId": 1, "groupSize": 5 } | null,
  "zone": { "instanceId": 389, "uiMapId": 213, "name": "Ragefire Chasm" } | null,
  "dungeonRunId": "dungeon-…" | null,  // the addon's run whose window (server epoch ±120 s) contains startedAt, read from SavedVariables dungeon.history/active; a hint holdfast re-checks
  "player": {
    "level": 42,                       // COMBATANT_INFO / advanced block, when known
    "classId": 1, "specId": null,
    "role": "tank|healer|damage|unknown",       // inferred; provenance inferred
    "gear": [ { "slotId": 16, "itemId": 12345, "enchantId": 0 } ],   // own character only, from COMBATANT_INFO
    "talentsDigest": "sha1-prefix"     // talent identity, used to match snapshots
  },
  "party": { "size": 5, "roles": { "tank": 1, "healer": 1, "damage": 3 }, "classIds": [1,2,5,8,9] },  // no names, no GUIDs
  "targets": { "max": 4, "weightedAvg": 2.3 },
  "totals": {
    "damageDone": 0, "healingDone": 0, "overhealing": 0, "absorbsDone": 0,
    "damageTaken": 0,
    "mitigated": { "absorbed": 0, "blocked": 0, "resisted": 0 },
    "avoided": { "dodge": 0, "parry": 0, "miss": 0, "block": 0, "immune": 0 },   // counts of incoming swings and spells
    "deaths": 0, "interrupts": 0, "dispels": 0
  },
  "rates": { "dps": 0, "hps": 0, "dtps": 0 },   // per active second; rounded to an integer
  "abilities": [                         // own abilities including pet, max 40
    { "spellId": 0, "name": "Melee", "casts": 0, "hits": 0, "crits": 0, "misses": 0,
      "damage": 0, "healing": 0, "pet": false }
  ],
  "incoming": [                          // max 20, spellId 0 = melee swing
    { "spellId": 0, "name": "Melee", "npcId": 1234, "hits": 0, "damage": 0, "max": 0, "avoided": 0, "crushing": 0 }
  ],
  "enemies": [                           // max 12
    { "npcId": 1234, "name": "Kobold Miner", "count": 3, "level": 12, "maxHp": 400, "killed": 3,
      "damageTaken": 0, "casts": [ { "spellId": 0, "count": 0, "interrupted": 0 } ] }
  ],
  "auras": [                             // max 30; uptime over durationMs
    { "spellId": 0, "name": "", "kind": "buff|debuff", "on": "self|target", "uptimePct": 0, "applications": 0 }
  ],
  "resources": [ { "powerType": 1, "gained": 0, "spent": 0, "wasted": 0 } ],
  "sequence": {                          // own casts, for behaviour profiles
    "opener": [ 0 ],                     // first 8 spellIds
    "bigrams": [ [0, 0, 0] ],            // [fromSpellId, toSpellId, count]; top 40
    "gapMs": { "p50": 0, "p90": 0 }      // time between own casts
  },
  "deathEvents": [ { "atMs": 0, "killingSpellId": 0, "killerNpcId": 0, "overkill": 0 } ],  // own deaths only
  "completeness": {
    "missingStart": false, "missingEnd": false, "advanced": true, "playerIdentified": true,
    "linesParsed": 0, "linesUnparsed": 0, "truncated": 0
  },
  "provenance": "observed"
}
```

**Character mapping.** The Bridge maps the log's player GUID and `Name-Realm` to a SavedVariables character: the owner of the `characterId` whose name and realm match. An encounter whose player cannot be matched is kept locally and not sent.

**Sync filter.** The Bridge sends encounters of kind `boss`, `dungeon_trash` and `pvp`, plus `solo` encounters that last at least 8 s. Shorter solo fights are folded into a per-session local rollup and not sent. The cap is 500 per character per day.

### Holdfast handling

- `recordEvent` upserts each summary into `combat_encounters`, keyed by `(character_id, encounter_key)`.
- A summary that arrives again only replaces the stored row when its `completeness.linesParsed` is greater.
- Unknown `payloadSchemaVersion` values are stored raw and ignored, without error.

---

## C2. Combat services (holdfast, `backend/src/CombatLab/services`)

```
ctx = { db?, actor: { memberId, scopes: string[], via: "session"|"pat"|"oauth" } }
```

| Function | Input | Output |
|---|---|---|
| `listEncounters(ctx, {characterId, kind?, since?, limit≤100, cursor?})` | | `{ items: EncounterRow[], nextCursor }` |
| `getEncounter(ctx, {characterId, encounterKey})` | | the full EncounterSummary plus `dungeonRunId` |
| `combatOverview(ctx, {characterId, days=30})` | | rates by kind with p50 and p90, sample sizes, confidence, top deaths, trend |
| `listMembersCharacters(ctx)` | | the actor's own characters |

- Ownership: a character is visible only when `characters.member_id = actor.memberId`. Otherwise the service throws `NotFound`, never `Forbidden`.
- Confidence: `"low" | "medium" | "high"`, from the sample count (fewer than 5, 5–29, 30 or more) and the completeness ratio.

---

## C3. Simulation: `gw.sim.request/1` and `gw.sim.result/1`

```jsonc
// gw.sim.request/1 (holdfast builds it, Bridge adapts it)
{
  "schema": "gw.sim.request/1",
  "jobId": "sim-<ulid>",
  "engine": { "id": "wowsims-forever" },
  "character": {
    "classId": 1, "class": "WARRIOR", "raceId": 1, "level": 60,
    "spec": "arms|fury|protection|null",          // null → the adapter infers it from talents
    "equipment": [ { "slotId": 16, "itemId": 12345, "enchantId": 0, "randomSuffixId": 0 } ],
    "talents": { "trees": [ { "index": 0, "ranks": [ { "row": 0, "col": 1, "rank": 5, "spellId": 0 } ] } ] },
    "source": { "snapshotAt": "...", "gameBuild": "1.60.1.71139" }
  },
  "variant": { "label": "current|candidate", "changes": [ /* for comparisons */ ] },
  "rotation": { "preset": "default" },             // or { "engineApl": {...} } passed straight through to the engine
  "encounter": {
    "preset": "single_target|cleave|aoe|tanking_boss|custom",
    "durationMs": 180000, "durationVariationMs": 5000, "executePct": 20,
    "targets": [ { "level": 63, "count": 1, "mobType": "humanoid", "swingSpeedMs": 2000, "minBaseDamage": 0 } ]
  },
  "buffs": { "preset": "solo|party|raid" },
  "metrics": ["dps","threat","dtps","tmi"],
  "options": { "iterations": 2000, "seed": 1, "timeoutMs": 60000 }
}

// gw.sim.result/1 (the Bridge returns it)
{
  "schema": "gw.sim.result/1",
  "jobId": "...",
  "status": "completed|failed|unsupported|cancelled|timeout",
  "engine": { "id": "wowsims-forever", "version": "v1.0.38", "apiVersion": 0 },
  "metrics": { "dps": { "mean": 0, "stdev": 0, "min": 0, "max": 0 }, "threat": {…}, "dtps": {…}, "tmi": {…} },
  "abilities": [ { "spellId": 0, "name": "", "damageShare": 0.0, "casts": 0 } ],  // top 15
  "iterations": 2000, "seed": 1, "errorPct": 0.0, "runtimeMs": 0,
  "warnings": [ "..." ],
  "unsupported": [ { "kind": "item|enchant|talent|level|spec|rotation|encounter", "id": "…", "reason": "…" } ],
  "error": null | { "code": "...", "message": "..." },
  "provenance": "simulated"
}
```

**Unsupported rule.** If the level is not 60, the class is not supported, or an equipped item is not in the engine database, the adapter returns `status: "unsupported"` with no metrics. Smaller gaps, such as an unknown enchant, return `completed` with an `unsupported[]` entry. Holdfast shows these as caveats.

---

## C4. Simulation jobs: holdfast and Bridge

Jobs live in the `combat_sim_jobs` table (migration 36).

**States:** `queued` goes to `claimed`, then `running`, then one of `completed`, `failed`, `unsupported` or `timeout`. A queued or claimed job can also become `cancelled` or `expired`.

| Endpoint (device bearer) | Purpose |
|---|---|
| `GET /api/bridge/sim/jobs/next?engines=wowsims-forever@v1.0.38` | Claims the oldest queued job for the device's member with a 120 s lease. Returns 204 when there is none. |
| `POST /api/bridge/sim/jobs/:id/heartbeat` | Extends the lease. The response says `{cancelled: bool}`. |
| `POST /api/bridge/sim/jobs/:id/result` | Takes a `gw.sim.result/1` body. Idempotent. |

**Wire shapes.** Every request carries `Authorization: Bearer <device token>` and `X-Guildweaver-Release: forever-live` (without it: `409 {"error":"forever_live_bridge_required"}`). Overload answers `503` with `Retry-After` and `X-Guildweaver-Backpressure: 1`; the rate limit answers `429` with `Retry-After`.

| Call | Success | Errors |
|---|---|---|
| `GET …/next?engines=wowsims-forever@v1.0.38` (comma-separated `id@version`, up to 8) | `200 {"jobId":"sim-<26>","request":<gw.sim.request/1 with the same jobId>}`, or `204` with no body when nothing is queued for an offered engine release holdfast supports | `400 {"error":"engines_required"\|"invalid_engines"}`, `401 {"error":"invalid_device_token"}` |
| `POST …/:id/heartbeat`, body `{}` (≤ 4 KB) | `200 {"cancelled":false,"status":"running","leaseExpiresAt":"…"}`; `200 {"cancelled":true,"status":"cancelled"\|…,"leaseExpiresAt":null}` once the job is no longer open | `404 {"error":"job_not_found"}` when the job is another member's, or this device no longer holds it (lease lost): stop the run |
| `POST …/:id/result`, body `gw.sim.result/1` (≤ 256 KB) | `200 {"status":"completed"\|…,"duplicate":false}`; the same result again: `200 {…,"duplicate":true}` | `400 {"error":"invalid_result","message":"…"}` (validated strictly: unknown fields, wrong `jobId`/`engine.id`, a completed result without `metrics.dps`, a failed one without `error`, lists over 15 abilities / 50 warnings / 100 unsupported are refused); `404 job_not_found`; `409 {"error":"job_cancelled"\|"job_finished"}`; `413 {"error":"payload_too_large"}` |

A claim first releases any job the same device still holds (the Bridge runs one job at a time, so those were abandoned by a restart); that counts as the job's lease running out. The heartbeat moves a `claimed` job to `running`. The claim records the offered version as the job's `engine_version`; the result's `engine.version` replaces it.

**Limits:**
- At most 5 open jobs per member, and 100 per member per day.
- At most 64 KB of request JSON and 256 KB of result JSON.
- A job not claimed within 10 minutes becomes `expired` with `bridge_offline`.
- A job whose lease has passed returns to `queued` once, then becomes `failed`.
- The Bridge runs one job at a time, at below-normal priority, and skips work while WoW is running unless `sim.runWhileWowRunning` is set.

**Cache:** a request whose `requestHash` (sha256 of the canonical request, keys sorted, without `jobId` and without `character.source`, which only says when the data was captured) matches a `completed` job of the **same member** from the last 7 days, with the same engine and version, returns that result instead of running again. The cache is not shared between members: a request carries no identity, but a hit would still reveal that someone else simulated the same build.

---

## C5. MCP tools (holdfast `/mcp`)

| Tool | Scope | Hint |
|---|---|---|
| `list_characters`, `get_character`, `get_equipment`, `get_talent_tree` | read | readOnly |
| `list_encounters`, `get_encounter`, `analyze_combat` | read | readOnly |
| `search_items`, `search_auctions`, `get_price_history`, `get_dungeon_loot`, `search_quest_rewards` | read | readOnly |
| `get_wishlist` | read | readOnly |
| `update_wishlist` | wishlist:write | idempotent, not destructive |
| `run_simulation`, `compare_builds` | sim:run | returns `jobId` |
| `get_simulation_status`, `cancel_simulation` | sim:run / read | |
| `find_upgrades`, `optimize_shopping_list` | read | readOnly, deterministic |
| `get_mechanics_coverage` | read | readOnly |

Rules for every tool:
- Results default to 10 items and never exceed 50. Paged results use `cursor`, and `fields` selects which fields come back.
- Each tool has an `outputSchema`, and returns `structuredContent` plus a JSON text block.
- Any text that comes from the game or from players goes under a `data` key and is never written as prose.
- Errors come back as `isError: true` with `{code, message}`.
