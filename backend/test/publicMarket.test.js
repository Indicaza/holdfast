import assert from "node:assert/strict";
import test from "node:test";

import { withGuildDatabase } from "../src/Data/database.js";
import { recordMarketSnapshotInDatabase } from "../src/Market/marketRepository.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

const base = "/api/game-data/v1/auction-house";
const live = { marketKey: "game:us:normal:alliance", kind: "client_house", region: "us", realm: "Normal", faction: "alliance", name: "Normal Alliance" };
const stale = { ...live, marketKey: "game:us:rp-pvp:alliance", realm: "RP-PvP", name: "RP-PvP Alliance" };
const linked = { marketKey: "api:us:house-113", kind: "api_house", region: "us", houseId: 113, faction: "alliance", name: "US Alliance" };
const query = (market) => `market=${market.marketKey}`;

function record(db, market, now, observedAt, price, items = [[2589, "Linen Cloth"]]) {
  recordMarketSnapshotInDatabase(db, { market, sourceType: market.kind === "api_house" ? "official_api" : "addon_scan",
    sourceId: `PRIVATE_DEVICE-${observedAt}`, contributor: "PRIVATE_PLAYER", coverage: "items", now, observedAt,
    items: items.map(([itemId, name]) => ({ itemId, itemKey: `i:${itemId}`, name, minUnitBuyout: price, typicalUnitBuyout: price,
      quantity: 12, listings: 3, ladder: [[price, 12, 3]], pricePoints: [[price, 12, 3]] })) });
}

test("public auction reads are read-only, cacheable and isolated from other realms and linked houses", (t) => withHttpApp(async ({ request }) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const now = Math.floor(Date.now() / 1000);
  const paths = [
    "/markets",
    `/search?${query(live)}&q=Linen`,
    `/suggest?${query(live)}&q=Linen`,
    `/items/2589?${query(live)}`,
    `/items/2589/history?${query(live)}&range=7d`,
  ];
  withGuildDatabase((db) => {
    record(db, live, now, now - 600, 110);
    record(db, stale, now, now - 2 * 86400, 220);
    record(db, linked, now, now - 600, 330);
    db.prepare("UPDATE market_markets SET linked_market_key = ? WHERE market_key = ?").run(linked.marketKey, live.marketKey);
    record(db, linked, now, now - 500, 440, [[4306, "Silk Cloth"]]);
    db.prepare(`INSERT INTO market_provider_endpoints (provider,market_key,endpoint,last_error,consecutive_failures)
      VALUES ('blizzard',?,'PRIVATE_ENDPOINT','PRIVATE_ERROR',2)`).run(linked.marketKey);
    db.prepare(`INSERT INTO public_game_items (item_id, game_build, locale, name, captured_at)
      VALUES (9999,'70338','en_US','Pending Index','2026-01-01')`).run();
    db.exec("PRAGMA query_only = ON");
  });
  try {
    const [markets, search, suggest, detail, history] = await Promise.all(paths.map((path) => request(base + path)));
    for (const response of [markets, search, suggest, detail, history]) {
      assert.equal(response.status, 200);
      assert.match(response.headers.get("cache-control"), /^public/);
      assert.doesNotMatch(response.text, /PRIVATE_|"favorite"|"evidence"|"seller|"linkedMarketKey"|"watched"/);
    }
    assert.equal(markets.json.markets.find((row) => row.marketKey === stale.marketKey).stale, true);
    assert.equal(markets.json.markets.find((row) => row.marketKey === stale.marketKey).realm, stale.realm);
    assert.equal(markets.json.markets.find((row) => row.marketKey === linked.marketKey).provider.failing, true);
    assert.ok(markets.json.markets.every((row) => row.collection?.state));
    assert.equal(search.json.results[0].item.name, "Linen Cloth");
    assert.equal(search.json.results[0].minUnitBuyout, 110);
    assert.equal(suggest.json.suggestions[0].minUnitBuyout, 110);
    assert.equal(detail.json.variants[0].minUnitBuyout, 110);
    assert.deepEqual(detail.json.ladder.levels, [{ unitPrice: 110, quantity: 12, auctions: 3 }]);
    assert.equal(history.json.resolution, "day");
    assert.deepEqual(history.json.series.map((entry) => entry.marketKey), [live.marketKey]);
    assert.deepEqual(history.json.series[0].points.map((entry) => entry.min), [110]);
    assert.deepEqual((await request(base + paths[3], { persona: "owner" })).json, detail.json);
    assert.equal((await request(`${base}/items/2589?${query(stale)}`)).json.variants[0].minUnitBuyout, 220);
    const silk = await request(`${base}/search?${query(live)}&q=4306`);
    assert.equal(silk.json.results[0].listing, "unknown");
    assert.equal(silk.json.results[0].minUnitBuyout, null);
    assert.deepEqual((await request(`${base}/items/4306/history?${query(live)}`)).json.series, []);
    assert.deepEqual((await request(`${base}/search?${query(live)}&q=Pending%20Index`)).json.results, []);
    assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM market_item_interest").get().n), 0);
  } finally {
    withGuildDatabase((db) => db.exec("PRAGMA query_only = OFF"));
  }

  for (const resource of ["favorites", "lists", "searches"]) {
    assert.equal((await request(`/api/market/${resource}?${query(live)}`)).status, 401);
    assert.equal((await request(`/api/market/${resource}?${query(live)}`, { persona: "owner" })).status, 200);
    assert.equal((await request(`${base}/${resource}?${query(live)}`)).status, 404);
  }
  assert.equal((await request(`${base}/markets`, { method: "POST", body: {} })).status, 404);
}));

test("market inputs and history windows are bounded, with empty and unknown markets handled separately", () => withHttpApp(async ({ request }) => {
  const emptyMarket = (await request(`${base}/markets`)).json;
  assert.deepEqual(emptyMarket.markets, []);
  assert.deepEqual(emptyMarket.sources.map((source) => source.label), ["In-game scans", "Blizzard API"]);
  const market = query(live);
  for (const path of [
    "/search", `/search?${market}&page=101`, `/search?${market}&pageSize=51`,
    `/search?${market}&page=1&page=2`, `/search?${market}&sort=invalid`, `/search?${market}&character=private`,
    `/suggest?${market}&q=${"a".repeat(61)}`, `/items/0?${market}`, `/items/2589/history?${market}&range=all`,
  ]) {
    const response = await request(base + path);
    assert.equal(response.status, 400, path);
    assert.equal(response.headers.get("cache-control"), "no-store", path);
  }
  for (const path of [`/search?${market}`, `/suggest?${market}&q=linen`, `/items/2589?${market}`, `/items/2589/history?${market}`]) {
    assert.equal((await request(base + path)).status, 404, path);
  }
  const now = Math.floor(Date.now() / 1000);
  withGuildDatabase((db) => {
    record(db, live, now, now - 30 * 3600, 80);
    record(db, live, now, now - 1800, 100);
    const copy = db.prepare(`INSERT INTO market_series_hourly (market_key,item_key,source_type,hour,first_at,last_at,samples,min_low,min_close,
      typical_close,quantity_low,quantity_high,quantity_close,listings_close)
      SELECT market_key,item_key,source_type,hour+100,first_at,last_at,samples,min_low,min_close,typical_close,quantity_low,quantity_high,
        quantity_close,listings_close FROM market_series_hourly WHERE market_key = ?`);
    copy.run(live.marketKey);
  });
  const history = await request(`${base}/items/2589/history?${market}&range=24h`);
  assert.equal(history.status, 200);
  assert.deepEqual(history.json.series[0].points.map((row) => row.min), [100]);
  assert.equal((await request(`${base}/items/2589/history?${market}&key=i:4306`)).status, 404);
  assert.equal((await request(`${base}/search?${market}&page=100&pageSize=50`)).json.results.length, 0);
}));
