import { Router } from "express";

import { choiceInput, pick, publicRead, textInput } from "../PublicApi/publicApi.js";
import { blizzardAuctionConfig } from "./blizzardAuctionProvider.js";
import { marketCollectionStatus, sourceCollectionStatus } from "./marketCollectionStatus.js";
import { readMarketIngestionState } from "./marketIngestionState.js";
import { itemIdFromKey, LADDER_LEVELS, PRICE_POINTS } from "./marketModel.js";
import { readItemMarket, readItemSeries, readMarkets, searchMarket, SEARCH_SORTS, suggestItems } from "./marketRepository.js";

const MAX_PAGE = 100;
const RANGES = ["24h", "7d", "30d", "90d", "1y"];
const market = textInput(/^[a-z0-9:_-]{1,160}$/);
const optionalText = (max) => (value = "") => value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
const integer = (min, max, fallback) => (value) => {
  if (value === undefined) return fallback;
  return /^\d{1,16}$/.test(value) && Number(value) >= min && Number(value) <= max ? Number(value) : undefined;
};
const rarity = (value = "") => /^(?:none|[0-7](?:,[0-7]){0,7})?$/.test(value) ? value : undefined;

const marketFields = ["marketKey", "kind", "region", "rulesetId", "houseId", "realm", "faction", "name", "items", "lastSnapshotAt",
  "lastCheckedAt", "lastChangedAt", "ageSeconds", "stale"];
const itemFields = ["itemId", "name", "nameKnown", "qualityId", "iconFileDataId", "itemClass", "itemSubclass", "itemLevel",
  "requiredLevel", "stackCount", "sellPrice", "bindType", "tooltipSource", "slotName", "equipLocation"];
const priceFields = ["itemKey", "variant", "variantName", "label", "listing", "minUnitBuyout", "minQuantity", "typicalUnitBuyout", "quantity",
  "listings", "source", "complete", "observedAt", "unchangedSince", "ageSeconds", "stale", "confidence", "change24hPct",
  "referencePrice", "referenceDays", "pct", "listingNote"];
const coverageFields = ["fullAt", "complete", "ageSeconds", "note"];
const pointFields = ["t", "label", "firstAt", "lastAt", "samples", "days", "min", "minLow", "minHigh", "typical", "typicalLow",
  "typicalHigh", "typicalMedian", "quantity", "quantityLow", "quantityHigh", "listings"];

function publicItem(item) {
  const fields = pick(item, itemFields);
  if (!Array.isArray(item.tooltipLines)) return fields;
  return { ...fields, tooltipLines: item.tooltipLines.slice(0, 40).map((line) =>
    typeof line === "string" ? line : pick(line, ["text", "left", "right", "color", "leftColor", "rightColor", "type", "blank", "offset", "sellPrice"])) };
}

function publicPrice(row) {
  const fields = pick(row, priceFields);
  if (!Array.isArray(row.pricePoints)) return fields;
  return { ...fields, pricePoints: row.pricePoints.filter((point) => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]))
    .slice(0, PRICE_POINTS).map(([price, quantity, auctions]) => [price, quantity, Number.isFinite(auctions) ? auctions : null]) };
}

function publicSearchRow(row) {
  return { ...publicPrice(row), item: publicItem(row.item) };
}

function publicLadder(ladder) {
  if (!ladder) return null;
  return { ...pick(ladder, ["source", "observedAt", "ageSeconds", "complete", "truncated", "totalQuantity"]),
    levels: ladder.levels.slice(0, LADDER_LEVELS).map((level) => pick(level, ["unitPrice", "quantity", "auctions"])) };
}

function publicCollectionStatus(status) {
  return status ? { ...pick(status, ["state", "lastObservedAt", "staleSince"]),
    ...(["kill_switch", "rollout_empty"].includes(status.reason) ? { reason: status.reason } : {}) } : null;
}

function publicMarkets() {
  const state = readMarketIngestionState();
  const now = Math.floor(Date.now() / 1000);
  const configured = blizzardAuctionConfig().configured;
  const markets = readMarkets({ now, publicOnly: true }).markets.map((row) => ({
    ...pick(row, marketFields), provider: row.provider ? pick(row.provider, ["failing"]) : null,
    collection: publicCollectionStatus(marketCollectionStatus(row, { state, now, configured })),
  }));
  if (markets.length) return { markets };
  const sources = ["addon", "blizzard"].map((source) => {
    const status = sourceCollectionStatus(source, { state, now, lastObservedAt: null, configured: source === "addon" || configured });
    return { label: status.label, ...publicCollectionStatus(status) };
  });
  return { markets, sources };
}

function publicCategory(category) {
  return { ...pick(category, ["key", "label", "name", "items"]), subcategories: category.subcategories.map(publicCategory) };
}

function publicSearch({ market: marketKey, sub: subcategory, dir: direction, listed, ...query }) {
  if (query.minLevel !== "" && query.maxLevel !== "" && query.minLevel > query.maxLevel) {
    [query.minLevel, query.maxLevel] = [query.maxLevel, query.minLevel];
  }
  const result = searchMarket({ ...query, marketKey, subcategory, direction, listedOnly: listed === "1", publicOnly: true });
  if (!result) return null;
  return {
    ...pick(result, ["mode", "query", "total", "page", "pageSize", "sort", "direction", "detailColumn"]),
    market: pick(result.market, marketFields),
    coverage: pick(result.coverage, coverageFields),
    categories: result.categories.map(publicCategory),
    filters: { listedOnly: result.filters.listedOnly, category: result.filters.category
      ? pick(result.filters.category, ["key", "subcategory", "slot", "keys", "labels"]) : null },
    pageLimit: MAX_PAGE,
    results: result.results.map(publicSearchRow),
    unlisted: { total: result.unlisted.total, items: result.unlisted.items.map(publicSearchRow) },
  };
}

function readVariant(read, { itemId, market: marketKey, key: itemKey, range }) {
  if (itemKey && itemIdFromKey(itemKey) !== itemId) return null;
  return read({ itemId, marketKey, itemKey, range, publicOnly: true });
}

export function createPublicMarketRouter() {
  const router = Router();
  router.get("/markets", publicRead("auction_markets", { read: publicMarkets }));
  router.get("/search", publicRead("auction_search", {
    query: { market, q: optionalText(100), category: optionalText(80), sub: optionalText(80), slot: optionalText(80), rarity,
      minLevel: integer(0, 9999, ""), maxLevel: integer(0, 9999, ""),
      sort: choiceInput(SEARCH_SORTS, ""), dir: choiceInput(["asc", "desc"], "asc"), listed: choiceInput(["0", "1"], "0"),
      page: integer(1, MAX_PAGE, 1), pageSize: integer(10, 50, 50) },
    read: publicSearch,
  }));
  router.get("/suggest", publicRead("auction_suggestions", {
    query: { market, q: optionalText(60) },
    read: ({ market: marketKey, q }) => {
      const result = suggestItems({ q, marketKey, publicOnly: true });
      return result ? { marketKey, suggestions: result.suggestions.map((row) => pick(row, ["itemId", "name", "qualityId", "iconFileDataId",
        "listed", "priced", "minUnitBuyout", "quantity", "variants"])) } : null;
    },
  }));

  const params = { itemId: integer(1, Number.MAX_SAFE_INTEGER) };
  const query = { market, key: (value = "") => value === "" || (value.length <= 120 && /^i:\d+(?::s-?\d+)?(?::b\d+(?:\.\d+){0,15})?$/.test(value)) ? value : undefined };
  router.get("/items/:itemId", publicRead("auction_item", {
    params, query,
    read: (input) => {
      const item = readVariant(readItemMarket, input);
      return item ? { ...pick(item, ["marketKey", "itemKey", "listing", "listingObservedAt", "listingAgeSeconds", "basis"]),
        coverage: pick(item.coverage, coverageFields), item: publicItem(item.item), variants: item.variants.map(publicPrice), ladder: publicLadder(item.ladder) } : null;
    },
  }));
  router.get("/items/:itemId/history", publicRead("auction_history", {
    params, query: { ...query, range: choiceInput(RANGES, "7d") },
    read: (input) => {
      const result = readVariant(readItemSeries, input);
      return result ? { ...pick(result, ["itemId", "itemKey", "marketKey", "range", "resolution", "resolutionSeconds", "from", "to", "basis"]),
        series: result.series.map((entry) => ({ ...pick(entry, ["marketKey", "source", "gapSeconds", "firstAt", "lastAt"]),
          points: entry.points.map((point) => pick(point, pointFields)) })) } : null;
    },
  }));
  return router;
}
