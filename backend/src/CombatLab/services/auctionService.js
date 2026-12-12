// Auction House reads for one market (one auction house: region, realm and
// faction). Prices are asking prices players saw listed at a time, never
// sales and never a promise that the item is still there: every row carries
// when it was seen, how stale that is and a confidence.

import { readItemHistory } from "../../Items/itemService.js";
import { clientMarketKey } from "../../Market/marketModel.js";
import { searchMarket } from "../../Market/marketRepository.js";
import { SCOPES, ServiceError, confidenceFor, invalidInput, pageLimit, requireScope, useDatabase } from "./context.js";
import { cursorScope, finiteOrNull, integerOrNull, isoFromSeconds, nextCursor, offsetFromCursor, selectFields, textOrNull } from "./paging.js";

const MARKET_KEY = /^(game|api):[a-z0-9:._-]{1,150}$/;
const SEARCH_PAGE = 50;
export const HISTORY_RANGES = Object.freeze(["24h", "7d", "30d", "90d", "1y"]);
const MAX_HISTORY_POINTS = 60;
export const AUCTION_FIELDS = Object.freeze(["listing", "minUnitBuyout", "typicalUnitBuyout", "quantity", "listings", "observedAt", "ageSeconds", "stale",
  "confidence", "source", "qualityId", "itemLevel", "requiredLevel", "data"]);

export const AVAILABILITY_NOTE = "Asking prices seen on this auction house at observedAt. Listings sell, expire or are cancelled at any time: "
  + "a price here is evidence, not availability. Prices are in copper per unit.";

function marketView(row) {
  return { marketKey: row.market_key, kind: row.kind, region: row.region || null, realm: row.realm || null, faction: row.faction || null,
    data: { name: textOrNull(row.name, 120) || row.market_key } };
}

// The market a caller named: a market key, or region + realm + faction (an
// in-game auction house). Unknown markets are not found, with the markets
// the website knows listed so the caller can pick one.
export function resolveMarket(ctx, { marketKey, region, realm, faction } = {}) {
  const key = marketKey ? String(marketKey).trim().toLowerCase() : clientMarketKey({ region, realm, faction });
  if (!key || !MARKET_KEY.test(key)) {
    throw invalidInput("name a market: marketKey (e.g. \"game:us:normal:alliance\"), or region + realm + faction");
  }
  return useDatabase(ctx, (db) => {
    const row = db.prepare("SELECT market_key, kind, region, realm, faction, name FROM market_markets WHERE market_key = ?").get(key);
    if (row) return row;
    const known = db.prepare("SELECT market_key FROM market_markets ORDER BY last_checked_at DESC, market_key LIMIT 20").all().map((entry) => entry.market_key);
    throw new ServiceError("not_found", `no auction house data for ${key}`, { status: 404, details: { knownMarkets: known } });
  });
}

function auctionRow(result) {
  const item = result.item || {};
  const itemId = integerOrNull(item.itemId);
  return {
    itemId,
    itemKey: result.itemKey || (itemId ? `i:${itemId}` : null),
    listing: result.listing || "unknown",
    minUnitBuyout: integerOrNull(result.minUnitBuyout),
    typicalUnitBuyout: integerOrNull(result.typicalUnitBuyout),
    quantity: integerOrNull(result.quantity),
    listings: integerOrNull(result.listings),
    observedAt: isoFromSeconds(result.observedAt),
    ageSeconds: integerOrNull(result.ageSeconds),
    stale: typeof result.stale === "boolean" ? result.stale : null,
    confidence: result.confidence || null,
    source: result.source || null,
    qualityId: integerOrNull(item.qualityId),
    itemLevel: integerOrNull(item.itemLevel),
    requiredLevel: integerOrNull(item.requiredLevel),
    data: { name: textOrNull(item.name, 120) || "", variantName: textOrNull(result.variantName, 120) },
  };
}

// Items on one auction house: by name (or id), or the market's listings
// when no query is given. `listedOnly` drops matches with nothing listed.
export function searchAuctions(ctx, { marketKey, region, realm, faction, query, listedOnly = false, sort, limit, cursor, fields } = {}) {
  requireScope(ctx, SCOPES.read);
  const market = resolveMarket(ctx, { marketKey, region, realm, faction });
  const q = String(query ?? "").trim().slice(0, 100);
  const filters = { market: market.market_key, q, listedOnly: Boolean(listedOnly), sort: ["price", "quantity", "age", "name"].includes(sort) ? sort : "" };
  const scope = cursorScope("search_auctions", filters);
  const offset = offsetFromCursor(cursor, scope);
  const size = pageLimit(limit);
  const read = (page) => searchMarket({ marketKey: market.market_key, q, listedOnly: filters.listedOnly, sort: filters.sort, page, pageSize: SEARCH_PAGE });
  const first = read(Math.floor(offset / SEARCH_PAGE) + 1);
  if (!first) throw new ServiceError("not_found", "market not found", { status: 404 });
  let rows = first.results.slice(offset % SEARCH_PAGE);
  if (rows.length < size && offset % SEARCH_PAGE && first.results.length === SEARCH_PAGE) {
    rows = [...rows, ...(read(Math.floor(offset / SEARCH_PAGE) + 2)?.results || [])];
  }
  const items = rows.slice(0, size).map(auctionRow);
  const total = Number(first.total) || 0;
  return {
    market: marketView(market),
    mode: first.mode,
    items: selectFields(items, fields, ["itemId", "itemKey"]),
    total,
    nextCursor: nextCursor(offset, items.length, total, scope),
    coverage: { complete: Boolean(first.coverage?.complete), lastCompleteAt: isoFromSeconds(first.coverage?.fullAt), note: textOrNull(first.coverage?.note, 200) },
    priceUnit: "copper",
    availabilityNote: AVAILABILITY_NOTE,
    provenance: "observed",
  };
}

function itemKeyOf({ itemKey, itemId }) {
  if (itemKey) return String(itemKey).trim();
  const id = integerOrNull(itemId);
  if (!id || id < 1) throw invalidInput("itemKey or itemId is required");
  return `i:${id}`;
}

// Evenly spaced points, always keeping the newest.
function downsample(points, max) {
  if (points.length <= max) return points;
  const step = (points.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, index) => points[Math.round(index * step)]);
}

export function getPriceHistory(ctx, { marketKey, region, realm, faction, itemKey, itemId, range = "7d" } = {}) {
  requireScope(ctx, SCOPES.read);
  if (!HISTORY_RANGES.includes(range)) throw invalidInput(`range must be one of ${HISTORY_RANGES.join(", ")}`);
  const market = resolveMarket(ctx, { marketKey, region, realm, faction });
  const key = itemKeyOf({ itemKey, itemId });
  const history = readItemHistory({ key, marketKey: market.market_key, range });
  if (!history) throw invalidInput("itemKey is not a valid item key (\"i:2589\", or \"i:15210:s-1081\" for a random-suffix version)");
  // The longest series (one market and source) is the one shown.
  const series = Array.isArray(history.series) ? history.series[0] : null;
  const all = Array.isArray(series?.points) ? series.points : [];
  const points = downsample(all, MAX_HISTORY_POINTS).map((point) => ({
    at: isoFromSeconds(point.t),
    minUnitBuyout: integerOrNull(point.min),
    typicalUnitBuyout: integerOrNull(point.typical),
    quantity: integerOrNull(point.quantity),
    listings: integerOrNull(point.listings),
  }));
  const metrics = history.metrics || {};
  const samples = all.length;
  return {
    market: marketView(market),
    itemKey: history.itemKey || key,
    range: history.range || range,
    resolution: history.resolution || null,
    source: series?.source || null,
    points,
    observedPoints: samples,
    downsampled: all.length > points.length,
    metrics: {
      median7d: integerOrNull(metrics.median7d?.value),
      median30d: integerOrNull(metrics.median30d?.value),
      change24hPct: finiteOrNull(metrics.change24h?.pct),
      volatility30d: metrics.volatility30d?.level || null,
      supplyChangePct: finiteOrNull(metrics.supply?.changePct),
    },
    confidence: confidenceFor(samples),
    priceUnit: "copper",
    basis: textOrNull(history.basis, 300),
    availabilityNote: AVAILABILITY_NOTE,
    provenance: "observed",
  };
}
