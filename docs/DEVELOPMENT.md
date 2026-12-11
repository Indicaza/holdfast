# Development

## Requirements

- Node.js 24
- npm
- Git
- Optional: a Discord application and bot for real authentication/integration work

The frontend runs on Vite and proxies `/api` to the backend at `http://localhost:3000`.

## Clone and install

```bash
git clone https://github.com/Indicaza/holdfast.git
cd holdfast
```

Backend:

```bash
cd backend
cp .env.example .env
npm ci
```

Windows PowerShell:

```powershell
cd backend
Copy-Item .env.example .env
npm ci
```

Frontend in another terminal:

```bash
cd frontend
npm ci
npm run dev
```

## Public contributor sandbox

You do not need Holdfast Discord credentials to work on most of the website.

In `backend/.env`, set:

```text
SESSION_SECRET=local-development-only-change-me
HOLDFAST_DEV_AUTH=true
```

Then prepare the local fixture identities and sample quest:

```bash
cd backend
npm run dev:seed
npm run dev
```

Open the frontend URL shown by Vite, normally `http://localhost:5173`, then choose a local persona by visiting one of these URLs:

```text
http://localhost:5173/api/dev/login/member
http://localhost:5173/api/dev/login/officer
http://localhost:5173/api/dev/login/commander
```

The routes set the normal signed Holdfast session cookie and return you to the website. From that point forward the application uses the normal database, authority, permissions, and session paths.

The personas are:

- **Player** — a Discord user with no guild (`/api/dev/login/player`); useful for the solo Guildweaver dashboard, first-run setup and device pairing. It starts with no characters.
- **Member** — Private; useful for ordinary member UX and permission-denied states.
- **Officer** — Lieutenant; useful for quest/reward/member-management flows.
- **Commander** — Commander; useful for full administrative UI.

`npm run dev:seed` is conservative:

- it only creates or updates fixture members with `dev-*` IDs
- it adds sample quests only when the local quest database is empty
- it does not replace existing quests by default
- `npm run dev:seed -- --reset-quests` deliberately replaces local quest data with the sample fixture

The development auth surface is defense-in-depth guarded:

- it requires `HOLDFAST_DEV_AUTH=true`
- it is never enabled when `NODE_ENV=production`
- production configuration validation rejects `HOLDFAST_DEV_AUTH=true`
- login fails until the expected seeded rank exists in SQLite

Do not add development identities, bypasses, or fixtures to production-specific code paths.

### Character data

`npm run dev:seed` also seeds a fake roster for the Intelligence and armory views (`npm run dev:seed:characters` runs just that part). The people and character names are invented, but the game data is real so the UI renders like production telemetry:

- `backend/scripts/devData/kits.js` — equipment kits by class and level, using real Classic item IDs
- `backend/seed/devData/items.json` — recorded item names, stats, tooltips, and icon FileDataIDs
- `backend/seed/devData/talentTrees/*.json` — `talent_tree_definition` envelopes. Real Guildweaver captures (currently Warrior) take precedence; `synthetic-*.json` trees for the other classes are generated from Classic Era talent data by `scripts/devData/buildSyntheticTalentTrees.mjs` and marked `"synthetic": true`. This game build's real trees differ from Classic Era, so replace a synthetic file once that class is captured.
- `backend/seed/devData/icons.json` — FileDataID → icon name, used by a development-only icon fallback when Blizzard API credentials are not configured

Snapshots go through the same pairing, sync, and telemetry repositories as the Guildweaver bridge. Seeding is idempotent within a day.

It also seeds about 21,000 synthetic gathering observations for **GuildOS → Farming** (`npm run dev:seed:farming` runs just that part): Peacebloom, Silverleaf, Briarthorn, Mageroyal, Earthroot, a 14-gather Kingsblood sample and a Copper Vein, with Frilled Lichen rates that vary by Herbalism skill, Bountiful Harvest rank, zone and build. Item ids and icons are real; the rates are invented. Re-running adds nothing.

It also seeds **Combat Lab** data for the Commander persona's level 60 Warrior, Casey (`npm run dev:seed:combat` runs just that part): 18 combat encounters over the last 52 days through the same `combat_encounter_batch` ingest as the Bridge, and a few auction prices on Casey's faction house so "What should I buy" has something to plan with (for Casey and the level 48 Caseyheals). Spell, creature and item IDs are real; the numbers are invented. Sign in at `/api/dev/login/commander`, choose Casey in the sidebar and open `/dashboard/combat`. Simulations queue but expire after 10 minutes unless a paired Bridge with the engine installed picks them up.

To add a real capture, save its `talent_tree_definition` envelope into `seed/devData/talentTrees/` and delete the matching `synthetic-*.json`. Then re-run `node scripts/devData/recordGameData.mjs <community-listfile.csv>` (from [wowdev/wow-listfile](https://github.com/wowdev/wow-listfile/releases)) to refresh item and icon data, and `npm run dev:seed`. Re-running `buildSyntheticTalentTrees.mjs <community-listfile.csv>` regenerates synthetic trees only for classes without a capture.

## Real Discord development

`backend/.env.example` documents every supported backend variable.

Discord login, guild membership checks, rank/billet synchronization, and provisioning commands require valid Discord credentials. Contributors working on those boundaries should use their own disposable development application/server rather than production Holdfast credentials.

Never commit `.env`, tokens, session secrets, SQLite files, backups, or exported live Discord state.

## Guild features

Guildweaver currently runs as a solo, personal product: the guild directory, registration, guild pages (including Holdfast's) and notifications are hidden, and old guild URLs redirect to the front page or the dashboard. Their code and data are kept.

- `GUILDWEAVER_GUILD_FEATURES=true` in `backend/.env` turns the guild surfaces back on. The server tells the app through a meta tag it adds to `index.html`, so production needs no rebuild.
- `GUILDWEAVER_GUILD_FEATURES=holdfast` serves Holdfast at `/` for everyone, including recruitment, charter and ranks. Holdfast members also get the roster and quest board. Guild hosting, discovery, registration, their APIs and the guild intelligence workspace stay off. The Dockerfile sets this for production; an environment variable on the host overrides it.
- The Vite dev server serves its own `index.html`, so set `VITE_GUILD_FEATURES=true` (or `holdfast`) for the frontend as well when working on guild pages locally.

## Runtime data

Local mutable state defaults to `backend/data/` and is ignored by Git. `GUILD_DATA_DIR` can override the location.

Production data is not seed data and should never be copied into the repository for debugging.

If you already have valuable local data, back it up before intentionally using `--reset-quests` or experimenting with persistence code.

## Running the app

From the repository root, start the backend and frontend together:

```bash
npm run dev
```

The launcher (`scripts/dev.mjs`, Node built-ins only) will:

- run `npm ci` in `backend/` and `frontend/` when `node_modules` is missing or older than `package-lock.json`
- create `backend/.env` from `.env.example` with `SESSION_SECRET` and `HOLDFAST_DEV_AUTH=true` filled in for the sandbox — an existing `.env` is never modified
- run `npm run dev:seed` when it just created `.env`, or when passed `--seed` (`npm run dev -- --seed`)
- start both dev servers with `[backend]` / `[frontend]` prefixed output; Ctrl+C stops both

`npm run setup` performs the install, `.env`, and seed steps without starting servers.

To run the servers separately instead:

Backend:

```bash
cd backend
npm run dev
```

Frontend:

```bash
cd frontend
npm run dev
```

Open the Vite URL shown in the terminal, normally `http://localhost:5173`.

## Item tooltips

Every item the website shows hovers with the game's own tooltip: `GameTooltipHover` (`frontend/src/Intelligence/GameTooltip.jsx`) renders the lines a player's game captured for the item (or Blizzard's item text), never a tooltip made up from metadata; `ItemLabel` (`frontend/src/Player/ui.jsx`) and `AuctionItem` (`frontend/src/Market/AuctionParts.jsx`) wrap icon and name in it, and `GameTooltipCard` shows the same frame in the page (the item catalog). An item the website knows only by name still hovers, with a note that its full tooltip is yet to arrive. Hovering never asks the server anything: endpoints that list items describe them first with `describeItems` (`backend/src/Items/describeItems.js`), which fills in the name, quality, icon and tooltip lines from the item index in two queries per list. A new list of items in the UI should go through `ItemLabel` (or `GameTooltipHover`) and its endpoint through `describeItems`.

## Tests

Frontend:

```bash
cd frontend
npm run lint
npm test
npm run build
```

Backend:

```bash
cd backend
npm run lint
npm test
```

Useful focused backend gates include:

```bash
npm run test:db-safety
npm run test:auth
npm run test:discord
npm run test:safety-mutations
```

CI also builds the production image and runs browser journeys against disposable guild data.

## Architecture

Prefer feature ownership over global file-type folders.

A feature may own its React component, CSS, helpers, tests, API code, and subfeatures. Shared infrastructure belongs in a global/shared location only when multiple unrelated domains actually use it.

Avoid broad refactors in the same pull request as product behavior changes.

## Persistence changes

SQLite is authoritative for mutable Holdfast state.

When changing persistence:

1. add a forward migration
2. preserve existing data
3. keep released historical migrations unchanged
4. add migration/restart coverage
5. verify backup/restore assumptions remain valid

Read:

- `docs/BACKUP_AND_RECOVERY.md`
- `docs/RELEASE_GUARDRAILS.md`

## Discord provisioning

The managed Discord manifest lives at `backend/config/discord.manifest.json`.

Always preview changes before applying them:

```bash
cd backend
npm run discord:plan
```

Only apply a reviewed plan against the intended server.

## Pull request workflow

Keep changes small enough to review. Use the PR template, explain safety impact, and include UI evidence for visual changes.

The release gate is intentionally fail-closed. If a guardrail fails, fix the change or strengthen the guardrail; do not route around it.
