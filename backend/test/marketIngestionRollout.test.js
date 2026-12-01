import assert from "node:assert/strict";
import test from "node:test";

import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { setMarketArchiveHold } from "../src/Market/marketArchiveHold.js";
import { readMarketCollectionStatus } from "../src/Market/marketCollectionStatus.js";
import {
  ingestionDecision,
  marketInRollout,
  normalizeIngestionControls,
  rolloutBucket,
  validateIngestionControlsInput,
} from "../src/Market/marketIngestionPolicy.js";
import { readMarketIngestionControls, recordMarketSnapshotInDatabase, writeMarketIngestionControls } from "../src/Market/marketRepository.js";
import { createMarketRefresher } from "../src/Market/marketRefresh.js";
import { CURRENT_PRICE_SOURCE_PREFERENCE, selectObservation } from "../src/Market/marketModel.js";
import { memberIds, withHttpApp } from "../testSupport/httpHarness.js";
import { connect, post, syncCharacter } from "../testSupport/lootHarness.js";

// Auction House ingestion is restored behind administrator switches, per
// source and per market, combined with the archive hold and the storage
// controller's gate. Production defaults stay off.

const NOW = Math.floor(Date.now() / 1000);
// Migration 29 installs the storage controller; before its first tick the
// gate is open and says so (Archive/ingestionGate.js).
const OPEN_GATE = { blizzard: true, addon: true, throttle: 1, state: "normal", reason: "controller_not_started" };
const ALLIANCE = "game:us:live-realm:alliance";
const NEUTRAL = "game:us:live-realm:neutral";
const API_HOUSE = "api:us:house-501";

const controls = (fields = {}) => normalizeIngestionControls({ blizzard: true, addon: true, ...fields }, { exists: true });

test("rollout: allowlisted markets always, a stable percentage of the rest", () => {
  const rollout = { markets: [ALLIANCE], percent: 0 };
  assert.equal(marketInRollout(rollout, ALLIANCE), true, "allowlisted");
  assert.equal(marketInRollout(rollout, NEUTRAL), false, "0% admits nothing else");
  assert.equal(marketInRollout({ markets: [], percent: 100 }, NEUTRAL), true, "100% admits every market");
  const bucket = rolloutBucket(NEUTRAL);
  assert.ok(Number.isInteger(bucket) && bucket >= 0 && bucket < 100);
  assert.equal(rolloutBucket(NEUTRAL), bucket, "the same market always lands in the same bucket");
  assert.equal(marketInRollout({ markets: [], percent: bucket + 1 }, NEUTRAL), true);
  assert.equal(marketInRollout({ markets: [], percent: bucket }, NEUTRAL), false);
  // Raising the percentage only ever adds markets.
  const keys = Array.from({ length: 200 }, (_, index) => `game:us:realm-${index}:horde`);
  let previous = new Set();
  for (const percent of [0, 5, 25, 50, 100]) {
    const admitted = new Set(keys.filter((key) => marketInRollout({ markets: [], percent }, key)));
    for (const key of previous) assert.ok(admitted.has(key), `${key} stays in at ${percent}%`);
    previous = admitted;
  }
  assert.equal(previous.size, 200);
});

test("effective ingestion is the administrator's switches AND the archive hold AND the storage gate", () => {
  const state = (fields = {}) => ({ controls: controls(), hold: null, gate: OPEN_GATE, ...fields });
  assert.deepEqual(ingestionDecision(state(), "addon", { marketKey: ALLIANCE }), { allowed: true, state: "collecting", reason: "enabled", throttle: 1 });
  const paused = (fields, source = "addon", options = { marketKey: ALLIANCE }) => ingestionDecision(state(fields), source, options);
  assert.deepEqual(pick(paused({ controls: controls({ killSwitch: true }) })), { allowed: false, state: "paused_by_admin", reason: "kill_switch" });
  assert.deepEqual(pick(paused({ controls: controls({ addon: false }) })), { allowed: false, state: "paused_by_admin", reason: "source_disabled" });
  assert.equal(paused({ controls: controls({ addon: false }) }, "blizzard", {}).allowed, true, "sources are independent");
  assert.deepEqual(pick(paused({ hold: { id: "h" } })), { allowed: false, state: "paused_by_archive_hold", reason: "archive_hold" });
  assert.deepEqual(pick(paused({ gate: { ...OPEN_GATE, addon: false, state: "paused", reason: "low_disk" } })),
    { allowed: false, state: "paused_by_storage", reason: "low_disk" });
  assert.deepEqual(pick(paused({ gate: null })), { allowed: false, state: "paused_by_storage", reason: "gate_unavailable" }, "no gate answer is closed");
  assert.deepEqual(pick(paused({ controls: controls({ rollout: { addon: { markets: [], percent: 0 } } }) })),
    { allowed: false, state: "not_in_rollout", reason: "not_in_rollout" });
  // The gate can only restrict: an open gate never enables what an administrator paused.
  assert.equal(paused({ controls: controls({ addon: false }), gate: { ...OPEN_GATE, addon: true } }).allowed, false);
  // Throttled: a stable share of uploads is admitted, the rest answered as paused.
  const throttled = { ...OPEN_GATE, throttle: 0.5, state: "throttled", reason: "high_growth" };
  const answers = Array.from({ length: 200 }, (_, index) => ingestionDecision(state({ gate: throttled }), "addon", { marketKey: ALLIANCE, admissionKey: `key-${index}` }));
  const admitted = answers.filter((answer) => answer.allowed).length;
  assert.ok(admitted > 60 && admitted < 140, `about half admitted (${admitted})`);
  assert.ok(answers.filter((answer) => !answer.allowed).every((answer) => answer.state === "paused_by_storage" && answer.reason === "storage_throttled"));
  assert.equal(ingestionDecision(state({ gate: throttled }), "addon", { marketKey: ALLIANCE, admissionKey: "key-7" }).allowed,
    answers[7].allowed, "the same upload gets the same answer on retry");
});

function pick({ allowed, state, reason }) {
  return { allowed, state, reason };
}

test("controls: legacy two-field writes keep working; new fields are validated strictly", () => {
  const none = normalizeIngestionControls(null, { exists: false, initial: false });
  assert.equal(none.blizzard, false);
  assert.equal(none.addon, false);
  assert.equal(none.killSwitch, false);
  const legacy = normalizeIngestionControls({ blizzard: true, addon: false, updatedBy: "x" }, { exists: true });
  assert.deepEqual(legacy.rollout.blizzard, { markets: [], percent: 100 }, "a switch saved before rollouts covered every market");
  assert.deepEqual(legacy.rollout.addon, { markets: [], percent: 0 }, "one saved off starts with no market");
  const enabled = validateIngestionControlsInput({ blizzard: true, addon: false }, normalizeIngestionControls({ blizzard: false, addon: false }, { exists: true }));
  assert.deepEqual(enabled.rollout.blizzard, { markets: [], percent: 0 }, "turning it on alone never starts every house");
  assert.deepEqual(normalizeIngestionControls({ blizzard: true, addon: true, rollout: "garbage" }, { exists: true }).rollout.addon,
    { markets: [], percent: 0 }, "an unreadable rollout admits nothing");

  const current = legacy;
  assert.equal(validateIngestionControlsInput({ blizzard: true }, current), null, "both sources are required");
  assert.equal(validateIngestionControlsInput({ blizzard: true, addon: "true" }, current), null);
  assert.equal(validateIngestionControlsInput({ blizzard: true, addon: true, extra: 1 }, current), null, "unknown fields refused");
  assert.equal(validateIngestionControlsInput({ blizzard: true, addon: true, killSwitch: 1 }, current), null);
  assert.equal(validateIngestionControlsInput({ blizzard: true, addon: true, rollout: { addon: { percent: 101 } } }, current), null);
  assert.equal(validateIngestionControlsInput({ blizzard: true, addon: true, rollout: { addon: { percent: 2.5 } } }, current), null);
  assert.equal(validateIngestionControlsInput({ blizzard: true, addon: true, rollout: { addon: { markets: ["not a key"] } } }, current), null);
  assert.equal(validateIngestionControlsInput({ blizzard: true, addon: true, rollout: { addon: { markets: [API_HOUSE] } } }, current), null,
    "an API house is not an in-game market");
  assert.equal(validateIngestionControlsInput({ blizzard: true, addon: true, rollout: { blizzard: { markets: [ALLIANCE] } } }, current), null,
    "an in-game market is not an API house");
  assert.equal(validateIngestionControlsInput({ blizzard: true, addon: true, rollout: { addon: { markets: Array.from({ length: 201 }, (_, i) => `game:us:r${i}:horde`) } } }, current), null);
  const next = validateIngestionControlsInput({ blizzard: false, addon: true, killSwitch: true, rollout: { addon: { markets: [NEUTRAL, ALLIANCE, ALLIANCE], percent: 10 } } }, current);
  assert.deepEqual(next, { blizzard: false, addon: true, killSwitch: true,
    rollout: { blizzard: { markets: [], percent: 100 }, addon: { markets: [ALLIANCE, NEUTRAL], percent: 10 } } }, "omitted parts keep their saved values");
  assert.equal(validateIngestionControlsInput({ blizzard: false, addon: false }, next).killSwitch, true, "pausing both keeps the kill switch");
});

test("production defaults: both sources, the kill switch and every rollout start closed", () => withHttpApp(async ({ request }) => {
  const initial = readMarketIngestionControls();
  assert.equal(initial.blizzard, false);
  assert.equal(initial.addon, false);
  assert.equal(initial.killSwitch, false);
  assert.deepEqual(initial.rollout, { blizzard: { markets: [], percent: 0 }, addon: { markets: [], percent: 0 } }, "no market is in scope until an administrator adds it");
  const answer = await request("/api/admin/guildweaver/ingestion", { persona: "owner" });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.json.collection.sources.addon_scan.state, "paused_by_admin");
  assert.equal(answer.json.collection.sources.official_api.state, "paused_by_admin");
  assert.deepEqual(answer.json.effective.gate, OPEN_GATE, "the storage controller's gate is reported as read");
}));

function scan(scanId, { faction = "alliance", observedAt = NOW - 60, realm = "Live Realm" } = {}) {
  return { streamKey: `auction_scan:character-rook:${scanId}`, kind: "event", revision: 1,
    envelope: { schemaVersion: 1, eventType: "auction_scan", capturedAt: observedAt, realm, region: "US", installationId: "install-rollout", characterId: "character-rook", payloadSchemaVersion: 1,
      payload: { schemaVersion: 1, scanId, observedAt, market: { faction }, query: { kind: "commodity", chunk: 1, chunks: 1 }, coverage: "items",
        items: [{ itemId: 2589, quantity: 20, listings: 2, complete: true, prices: [[30, 20, 2]] }] } } };
}

const rawScans = () => withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM guildweaver_telemetry_records WHERE event_type = 'auction_scan'").get().n);

test("a paused upload is answered 423 auction_ingestion_paused: nothing stored, and the bridge holds it without re-reading the save", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, { id: "discord-rollout-ash", username: "ash" });
  const route = "/api/admin/guildweaver/ingestion";
  const paused = async (body, reason, state = "paused_by_admin") => {
    const answer = await post(request, ash.token, body);
    // The bridge treats a 4xx other than 401/408/429 as "held until the
    // content changes" (retried only on its 15-minute reconcile pass) and
    // settles the file, so a paused website never makes it parse
    // SavedVariables every poll the way a 503 deferral did.
    assert.equal(answer.status, 423, answer.text);
    assert.equal(answer.json.error, "auction_ingestion_paused");
    assert.equal(answer.json.outcome, "paused");
    assert.equal(answer.json.source, "addon_scan");
    assert.equal(answer.json.state, state);
    assert.equal(answer.json.reason, reason);
    assert.equal(answer.headers.get("cache-control"), "no-store");
    assert.ok(Number(answer.headers.get("retry-after")) > 0);
    assert.doesNotMatch(answer.text, /\bsales?\b|\bsold\b/i, "a paused listing is never called a sale");
    return answer;
  };
  const before = rawScans();
  await paused(scan("default-off"), "source_disabled");
  assert.equal(rawScans(), before, "nothing persisted while paused");

  // Addon on, but only the neutral house is rolled out.
  let saved = await request(route, { persona: "owner", method: "PUT", body: { blizzard: false, addon: true, rollout: { addon: { markets: [NEUTRAL], percent: 0 } } } });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(saved.json.controls.rollout.addon, { markets: [NEUTRAL], percent: 0 });
  await paused(scan("alliance-out"), "not_in_rollout", "not_in_rollout");
  const accepted = await post(request, ash.token, scan("neutral-in", { faction: "neutral" }));
  assert.equal(accepted.status, 201, accepted.text);
  assert.equal(accepted.json.status, "created");
  assert.equal(rawScans(), before + 1);

  // Rollback: one switch, effective on the very next request, no restart.
  saved = await request(route, { persona: "owner", method: "PUT", body: { blizzard: false, addon: true, killSwitch: true } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.controls.killSwitch, true);
  assert.deepEqual(saved.json.controls.rollout.addon, { markets: [NEUTRAL], percent: 0 }, "the rollout is kept for when the switch is lifted");
  await paused(scan("neutral-killed", { faction: "neutral" }), "kill_switch");
  assert.equal(rawScans(), before + 1);
  const status = (await request(route, { persona: "owner" })).json.collection.sources.addon_scan;
  assert.equal(status.state, "paused_by_admin");
  assert.equal(status.reason, "kill_switch");
  assert.ok(status.pausedUploads.count >= 3, "paused uploads are counted for the console");

  // Lifting it restores exactly the saved rollout.
  await request(route, { persona: "owner", method: "PUT", body: { blizzard: false, addon: true, killSwitch: false } });
  assert.equal((await post(request, ash.token, scan("neutral-again", { faction: "neutral" }))).status, 201);

  // A malformed scan is still refused as invalid when ingestion is on for it.
  await request(route, { persona: "owner", method: "PUT", body: { blizzard: false, addon: true, rollout: { addon: { markets: [], percent: 100 } } } });
  const broken = scan("broken");
  broken.envelope.payload.items = [];
  assert.equal((await post(request, ash.token, broken)).status, 400);
}));

test("the archive hold pauses addon uploads even if the controls were left on", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, { id: "discord-rollout-hold", username: "hold" });
  writeMarketIngestionControls({ blizzard: false, addon: false }, memberIds.owner);
  assert.equal(setMarketArchiveHold(true, memberIds.owner).status, "ok");
  assert.equal(writeMarketIngestionControls({ blizzard: false, addon: true }, memberIds.owner), null, "enabling during a hold is refused");
  // A hold placed directly while a stored row still says on (older data):
  withGuildDatabase((db) => db.prepare("UPDATE app_meta SET value = ? WHERE key = 'market_ingestion_controls'")
    .run(JSON.stringify({ blizzard: false, addon: true, rollout: { addon: { markets: [], percent: 100 } } })));
  const answer = await post(request, ash.token, scan("held"));
  assert.equal(answer.status, 423, answer.text);
  assert.equal(answer.json.state, "paused_by_archive_hold");
  assert.equal(readMarketCollectionStatus().sources.addon_scan.state, "paused_by_archive_hold");
}));

test("Blizzard polling honours the per-market rollout; markets out of it are never fetched", () => withHttpApp(async () => {
  writeMarketIngestionControls({ blizzard: true, addon: false, rollout: { blizzard: { markets: ["api:us:house-2"], percent: 0 } } }, memberIds.owner);
  withGuildTransaction((db) => {
    for (const house of [1, 2]) {
      db.prepare("INSERT INTO market_markets (market_key, kind, region, house_id, name, created_at) VALUES (?, 'api_house', 'us', ?, ?, '2026-01-01')").run(`api:us:house-${house}`, house, `House ${house}`);
      db.prepare("INSERT INTO market_provider_state (provider, market_key, next_due_at) VALUES ('test', ?, 0)").run(`api:us:house-${house}`);
    }
  });
  const fetched = [];
  const provider = { name: "test", sourceType: "official_api", configured: () => true, config: { regions: [], refreshSeconds: 3600 },
    discoverMarkets: async () => [], fetchMarket: async (market) => { fetched.push(market.marketKey); return { endpoints: {} }; } };
  const refresher = createMarketRefresher({ provider, enabled: () => readMarketIngestionControls().blizzard,
    marketAllowed: (marketKey) => marketInRollout(readMarketIngestionControls().rollout.blizzard, marketKey) });
  await refresher.refreshOne();
  assert.deepEqual(fetched, ["api:us:house-2"], "only the rolled-out house");
  assert.equal((await refresher.refreshOne()).status, "idle", "house 1 is due but out of the rollout");
  assert.deepEqual(fetched, ["api:us:house-2"]);
}));

test("collection status per source: collecting, paused, or stale since a time", () => withHttpApp(async ({ request }) => {
  writeMarketIngestionControls({ blizzard: false, addon: true, rollout: { addon: { markets: [ALLIANCE], percent: 0 } } }, memberIds.owner);
  const market = { marketKey: ALLIANCE, kind: "client_house", region: "us", realm: "Live Realm", faction: "alliance", name: "Live Realm Alliance" };
  const item = { itemKey: "i:2589", itemId: 2589, minUnitBuyout: 30, typicalUnitBuyout: 30, maxUnitBuyout: 30, minUnitBid: null, quantity: 20, listings: 2, bidOnlyListings: 0 };
  withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, { market, sourceType: "addon_scan", sourceId: "scan:old", coverage: "items",
    observedAt: NOW - 3 * 86400, now: NOW - 3 * 86400, items: [item] }));
  let status = readMarketCollectionStatus({ now: NOW });
  const addon = status.sources.addon_scan;
  assert.equal(addon.state, "stale", "on, but nothing new for three days");
  assert.equal(addon.lastObservedAt, NOW - 3 * 86400);
  assert.equal(addon.staleSince, NOW - 3 * 86400 + 86400);
  assert.deepEqual(addon.rollout, { markets: 1, percent: 0 });
  assert.equal(status.sources.official_api.state, "paused_by_admin");

  withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, { market, sourceType: "addon_scan", sourceId: "scan:new", coverage: "items",
    observedAt: NOW - 300, now: NOW, items: [{ ...item, minUnitBuyout: 31 }] }));
  status = readMarketCollectionStatus({ now: NOW });
  assert.equal(status.sources.addon_scan.state, "collecting");
  assert.equal(status.sources.addon_scan.staleSince, null);

  // The Auction House page shows the same, per market, without who changed what.
  const markets = (await request("/api/market/markets", { persona: "member" })).json;
  const row = markets.markets.find((entry) => entry.marketKey === ALLIANCE);
  assert.equal(row.collection.source, "addon_scan");
  assert.equal(row.collection.state, "collecting");
  assert.equal(markets.collection.sources.addon_scan.state, "collecting");
  assert.ok(!JSON.stringify(markets).includes(memberIds.owner), "no administrator identity on public pages");

  writeMarketIngestionControls({ blizzard: false, addon: true, killSwitch: true }, memberIds.owner);
  assert.equal(readMarketCollectionStatus({ now: NOW }).sources.addon_scan.state, "paused_by_admin");
  const diagnostics = await request("/api/market/admin/diagnostics", { persona: "owner" });
  assert.equal(diagnostics.status, 200, diagnostics.text);
  assert.equal(diagnostics.json.collection.sources.addon_scan.reason, "kill_switch");
}));

test("the loot inbox carries the add-on's capture switch: off by default, on only for rolled-out markets", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, { id: "discord-rollout-loot", username: "loot" });
  await syncCharacter(request, ash.token, "character-rook", "Rook");
  const snapshot = async () => (await request("/api/bridge/loot/snapshot", { headers: { Authorization: `Bearer ${ash.token}` } })).json;
  assert.deepEqual((await snapshot()).auctionCapture, { enabled: false }, "production default: off");

  writeMarketIngestionControls({ blizzard: false, addon: true, rollout: { addon: { markets: [ALLIANCE], percent: 0 } } }, memberIds.owner);
  const on = await snapshot();
  assert.equal(on.auctionCapture.enabled, true);
  assert.deepEqual(on.auctionCapture.markets, [ALLIANCE], "the character's own house; the neutral house is not rolled out");
  assert.ok(on.auctionCapture.expiresAt > NOW && on.auctionCapture.expiresAt <= NOW + 4 * 86400, "expires within days unless refreshed");
  assert.equal((await snapshot()).digest, on.digest, "stable between polls");

  writeMarketIngestionControls({ blizzard: false, addon: true, rollout: { addon: { markets: [], percent: 100 } } }, memberIds.owner);
  assert.deepEqual((await snapshot()).auctionCapture.markets, [ALLIANCE, NEUTRAL]);

  writeMarketIngestionControls({ blizzard: false, addon: true, killSwitch: true }, memberIds.owner);
  const killed = await snapshot();
  assert.deepEqual(killed.auctionCapture, { enabled: false });
  assert.notEqual(killed.digest, on.digest, "the bridge sees the change and rewrites the file");
}));

test("current prices prefer a fresh, comparable in-game scan; sources are never merged", () => withHttpApp(async () => {
  assert.deepEqual(CURRENT_PRICE_SOURCE_PREFERENCE, ["addon_scan", "official_api", "provider"]);
  const api = (fields = {}) => ({ sourceType: "official_api", complete: true, observedAt: NOW - 300, minUnitBuyout: 120, typicalUnitBuyout: 120, ...fields });
  const scanned = (fields = {}) => ({ sourceType: "addon_scan", complete: true, observedAt: NOW - 900, minUnitBuyout: 100, typicalUnitBuyout: 100, ...fields });
  assert.equal(selectObservation([api(), scanned()], { now: NOW }).chosen.sourceType, "addon_scan", "same period, complete: in-game wins");
  assert.equal(selectObservation([api(), scanned({ observedAt: NOW - 300 - 46 * 60 })], { now: NOW }).chosen.sourceType, "official_api", "an older scan never beats a newer snapshot");
  assert.equal(selectObservation([api(), scanned({ observedAt: NOW - 60, complete: false })], { now: NOW }).chosen.sourceType, "official_api", "a partial scan is not comparable to a complete snapshot");

  // Both sources observed for one house: two observations, each under its own source.
  const house = { marketKey: API_HOUSE, kind: "api_house", region: "us", houseId: 501, faction: "alliance", name: "House 501" };
  const client = { marketKey: ALLIANCE, kind: "client_house", region: "us", realm: "Live Realm", faction: "alliance", name: "Live Realm Alliance" };
  const item = { itemKey: "i:2589", itemId: 2589, minUnitBuyout: 30, typicalUnitBuyout: 30, maxUnitBuyout: 30, minUnitBid: null, quantity: 20, listings: 2, bidOnlyListings: 0 };
  withGuildTransaction((db) => {
    recordMarketSnapshotInDatabase(db, { market: house, sourceType: "official_api", sourceId: "api:1", coverage: "full", observedAt: NOW - 300, now: NOW, items: [{ ...item, minUnitBuyout: 40, typicalUnitBuyout: 40 }] });
    recordMarketSnapshotInDatabase(db, { market: client, sourceType: "addon_scan", sourceId: "scan:1", coverage: "items", observedAt: NOW - 600, now: NOW, items: [item] });
  });
  const rows = withGuildDatabase((db) => db.prepare("SELECT market_key, source_type FROM market_observations WHERE item_key = 'i:2589' ORDER BY source_type").all());
  assert.deepEqual(rows.map((row) => [row.market_key, row.source_type]), [[ALLIANCE, "addon_scan"], [API_HOUSE, "official_api"]]);
}));
