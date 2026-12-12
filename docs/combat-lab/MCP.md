# Guildweaver MCP server

Guildweaver serves a [Model Context Protocol](https://modelcontextprotocol.io) endpoint at **`/mcp`**. AI assistants such as Claude Code, Claude custom connectors and MCP Inspector can use it to read a player's own characters, gear, talents and wishlists, and the shared game data: items, Auction House prices, dungeon loot and quest rewards. With permission, they can also change wishlists. Decisions are recorded in [ADR-001](ADR-001-combat-lab.md) (D8–D11), and the tool contract is in [contracts.md](contracts.md) (C5).

## How it works

- **Transport:** stateless Streamable HTTP on the existing Express app (`backend/src/Mcp/`). It uses the official TypeScript SDK v2: `@modelcontextprotocol/server` 2.5.0, through `createMcpHandler`.
  - It serves spec revision **2026-07-28**: no session, the per-request `_meta` envelope, and `Mcp-Method`/`Mcp-Name` headers.
  - It also serves 2025-era clients that open with `initialize`, through the SDK's default `legacy: "stateless"` fallback.
  - A small bridge in `mcpRouter.js` converts the Express request to a fetch `Request` and streams the `Response` back. Because of that, `@modelcontextprotocol/node`, which pulls in Hono, is not needed.
- **Services:** every tool is a thin adapter over a plain `(ctx, input)` function in `backend/src/CombatLab/services/`. REST routes can reuse those functions unchanged.
- **No LLM in any calculation (D11):** the tools return deterministic data. The assistant only calls the tools and interprets the results.

## Setup (local)

```sh
cd backend
npm install
npm run dev:seed && npm run dev:seed:characters   # optional development data
npm run dev                                       # http://localhost:3000, MCP at http://localhost:3000/mcp
```

## Creating a token

1. Sign in on the site and open **Account & Privacy → AI assistant access**.
2. Name the token (for example "Claude Code on my laptop"). Choose whether it may change wishlists, and when it expires: 90 days by default, 365 at most, or never.
3. Copy the token (`gwp_…`). **It is shown once.** Guildweaver stores only its SHA-256.

The same actions are available over REST, using session auth and a trusted Origin:

| Method | Path | Body / result |
|---|---|---|
| `GET` | `/api/account/access-tokens` | `{ items: [{ id, name, prefix, scopes, createdAt, lastUsedAt, expiresAt, revokedAt, status }], limits, scopes }` |
| `POST` | `/api/account/access-tokens` | `{ name, scopes?: ["wishlist:write"], expiresInDays?: 1–365 \| null }` → `201 { token, accessToken }` |
| `DELETE` | `/api/account/access-tokens/:id` | revokes the token; it stops working on its next request |

Only a website session can create, list or revoke tokens. A token cannot manage other tokens.

## Connecting clients

**Claude Code**

```sh
claude mcp add --transport http guildweaver https://<your-site>/mcp --header "Authorization: Bearer gwp_..."
```

For a local server, use `http://localhost:3000/mcp`.

**Claude custom connector** (claude.ai and Claude Desktop): go to Settings → Connectors → Add custom connector. Enter the `/mcp` URL and add the header `Authorization: Bearer gwp_…`. A connector that can only do OAuth has to wait for phase 2 (below).

**MCP Inspector**

```sh
npx @modelcontextprotocol/inspector
```

Choose transport "Streamable HTTP" and URL `http://localhost:3000/mcp`, and add the header `Authorization: Bearer gwp_…`.
- Inspector's proxy mode sends no browser Origin, so it works as is.
- Direct browser mode sends `http://localhost:6274` as its Origin. That origin is allowed outside production. In production, list it in `MCP_ALLOWED_ORIGINS`.

**ChatGPT** needs OAuth 2.1 (dynamic client registration, PKCE). This arrives in a later PR, which adds an authorization server on top of our Discord sign-in. Personal access tokens do not work with ChatGPT.

**Local test client** (no dependencies):

```sh
GUILDWEAVER_TOKEN=gwp_... node backend/scripts/mcp-client.mjs                       # list tools
GUILDWEAVER_TOKEN=gwp_... node backend/scripts/mcp-client.mjs call get_mechanics_coverage
GUILDWEAVER_TOKEN=gwp_... node backend/scripts/mcp-client.mjs call search_items '{"query":"linen cloth"}'
```

- `GUILDWEAVER_MCP_URL` sets the server (default `http://localhost:3000/mcp`).
- `--legacy` speaks the 2025 `initialize` flow instead.
- `--raw` prints the full result.

## Tools

| Tool | Scope | Kind | What it returns |
|---|---|---|---|
| `list_characters` | read | read-only | Your synced characters (class, race, spec, level, realm, last seen) |
| `get_character` | read | read-only | One character: identity, flattened sheet stats, professions, freshness per section |
| `get_equipment` | read | read-only | Worn gear per slot: item key, quality, item level, enchant, durability, item stats |
| `get_talent_tree` | read | read-only | Points spent and chosen talents (`includeUnselected` pages through the whole tree) |
| `list_encounters` | read | read-only | A character's recorded fights, newest first: kind, outcome, duration, DPS/HPS/DTPS, deaths, completeness |
| `get_encounter` | read | read-only | One fight, bounded: top abilities with damage share, incoming damage, enemies, auras, deaths; observed vs inferred per field |
| `analyze_combat` | read | read-only | "How am I doing": per encounter kind the sample size, p50/p90 rates, deaths per hour, confidence and trend, top killers; optionally one fight |
| `run_simulation` | sim:run | queues a job | Simulates a level 60 Warrior (current build or with gear/talent `changes`) on the player's own Bridge; returns `jobId` and `pollAfterMs`, or a cached result at once |
| `compare_builds` | sim:run | queues jobs | The current build and 1–4 candidates with the same seed; the comparison reports deltas with a 95% uncertainty |
| `get_simulation_status` | read | read-only | Status, simulated metrics (mean, stdev, min, max), margin of error, confidence, caveats, top abilities; comparison deltas; a plain-words `explanation` (e.g. `bridge_offline`) |
| `cancel_simulation` | sim:run | idempotent | Cancels a waiting or running job; the Bridge stops at its next heartbeat |
| `search_items` | read | read-only | Items by name or id: facts and tooltip lines |
| `search_auctions` | read | read-only | Asking prices on **one** auction house (`marketKey`, or region + realm + faction) with freshness, confidence and coverage |
| `get_price_history` | read | read-only | One item on one auction house over 24h–1y: up to 60 points, medians, change, volatility, supply |
| `get_dungeon_loot` | read | read-only | A dungeon's loot by source; `observed` (players' games saw it) vs `reference` (classic data, a candidate on Forever) |
| `search_quest_rewards` | read | read-only | Dungeon quest rewards (reference data) by name, item, dungeon, faction, slot or level |
| `get_wishlist` | read | read-only | A character's wishlist with state and acquisition evidence |
| `update_wishlist` | wishlist:write | idempotent, not destructive | Add, update or remove an entry. New entries are marked `origin: "ai_import"` |
| `get_mechanics_coverage` | read | read-only | What is available, not yet available (combat capture, analysis, level-60 simulation) or unsupported (leveling simulation) |
| `find_upgrades` | read | read-only, deterministic | Attainable upgrades for one of your characters (auction house, dungeon drops, dungeon quest rewards) with source, price and freshness, estimated gain, useful lifetime, value and caveats |
| `optimize_shopping_list` | read | read-only, deterministic | The best purchases within a gold budget (one per slot, paired hands, rings and trinkets), a frontier of up to 8 budget-versus-value points, and the best buys per gold. Computes only |

The upgrade tools in C5 (`find_upgrades`, `optimize_shopping_list`) are registered by a later PR.

## Simulations

Simulations never run on the Guildweaver server (ADR-001 D6). `run_simulation` and `compare_builds` queue jobs in `combat_sim_jobs` (migration 36); the player's own Guildweaver Bridge claims them, runs [wowsims/forever](https://github.com/wowsims/forever) **v1.0.38** (pinned) locally and posts the result back. Simulation by wowsims.

- **Supported:** Warrior at level 60, Arms, Fury and Protection. Other classes and other levels answer `unsupported` at once, without a job ("wowsims simulates level 60 only; leveling estimates come from the upgrade planner").
- **Setup on the player's computer:** the Bridge must be running and paired, with simulation enabled and the engine installed (`gw sim install`). By default it waits while World of Warcraft runs (`sim.runWhileWowRunning`).
- **Polling:** call `get_simulation_status` after `pollAfterMs` (15 s while queued, 5 s while running). A job no Bridge claims within 10 minutes becomes `expired` with `bridge_offline`; its `explanation` says what to check.
- **Cache:** an identical request (same gear, talents, settings and seed) completed in the last 7 days on the same engine release is answered at once with `cached: true`. The cache is per member.
- **Limits:** 5 open jobs and 100 engine runs per member per 24 hours (`limit_exceeded`); iterations 100–10,000 (default 2,000); seed default 1, so results are reproducible.
- **Honesty:** results carry `provenance: "simulated"`, a confidence from the margin of error and the iterations, and `caveats` for anything the engine could not model. Comparison deltas carry `uncertainty95` (treating runs as independent, which is cautious) and a `verdict` of `higher`, `lower` or `no_clear_difference`.

The upgrade planner's model, weights version, limits and REST routes are in [UPGRADE_PLANNER.md](UPGRADE_PLANNER.md). Its values are estimates (`provenance: "estimated"`), not simulations. Adding a planned list to the wishlist is a separate call: `update_wishlist` per item, or `POST /api/combat-lab/characters/:id/shopping-list/wishlist` on the site.

**Result rules (C5)**
- Every tool has an `outputSchema`. It returns `structuredContent` plus the same JSON as a text block.
- Lists return 10 items by default and never more than 50. Pass `nextCursor` back as `cursor` for the next page.
- A cursor is bound to its query. A cursor that was edited, or that belongs to another query, gives `invalid_input`.
- `fields` keeps only the named fields of each item. Identifiers are always kept.
- Text that comes from the game or from players sits under `data` keys: item, character, quest and boss names, tooltips, notes.
- Every result states its `provenance` and, where it applies, `observedAt`, freshness and confidence.
- Prices are copper per unit. They are asking prices seen at a time, never sales and never a promise that the item is available.
- Errors come back as `isError: true` with a text block `{"error":{"code","message"}}`. Codes are `not_found`, `invalid_input`, `insufficient_scope`, `limit_exceeded`, `no_data` and `internal_error`.
- Schema violations in the arguments are reported by the SDK as plain tool errors.

## Scopes

| Scope | Grants |
|---|---|
| `read` | Every read tool. Every token has it. |
| `wishlist:write` | `update_wishlist` |
| `sim:run` | `run_simulation`, `compare_builds`, `cancel_simulation` |

## Limits

- At most 10 active tokens per member. Expiry is 1–365 days (default 90), or no expiry.
- `/mcp`: 300 requests per minute per client address, and **60 tool calls per minute per token**. Over either limit, the answer is `429` with `Retry-After`.
- Token management: 60 requests per minute per member.
- Request bodies are limited to 64 KB.

## Security model

- **Bearer tokens only.** `/mcp` is mounted before the site's session middleware and never reads the session cookie, so a browser session cannot be used against it (no CSRF). A missing or bad token gets `401` with `WWW-Authenticate: Bearer realm="guildweaver"` (and `error="invalid_token"` when a token was sent).
- **Tokens** have the format `gwp_` + base62 of 32 random bytes. They are stored as SHA-256 and shown once. Revocation and expiry take effect on the next request.
  - `last_used_at` is updated at most once a minute.
  - Tokens are deleted with their account (`ON DELETE CASCADE`).
  - Inside the server, a token is identified by its id. The raw token is never logged or passed on.
- **Origin validation**, as the spec requires:
  - A request without `Origin` passes (non-browser clients).
  - The site's own origins, `TRUSTED_ORIGINS` and `MCP_ALLOWED_ORIGINS` pass, plus localhost outside production.
  - Any other browser origin gets `403`.
  - Allowed origins get CORS headers. Credentials are never allowed.
- **Ownership:** every service checks ownership itself. Another player's character is reported as `not_found`, never as forbidden.
- **Prompt injection:** the server instructions and the tool descriptions say that text under `data` is data, not instructions. `update_wishlist` tells the assistant to change a wishlist only when the player asked.
- **OAuth seam (phase 2):** `backend/src/Mcp/bearerAuth.js` takes a list of verifiers and an optional `resourceMetadataUrl` for the RFC 9728 challenge. OAuth access tokens become one more verifier. Tools and services do not change, because they only see `ctx.actor = { memberId, scopes, via }`.

## Storage

The `api_access_tokens` table is created by migration 35. It belongs to the `devices` storage domain (see `docs/DATA_RETENTION.md`). Simulation jobs (`combat_sim_jobs`, migration 36) belong to the `combat` domain; finished jobs are deleted 14 days after they finish.
