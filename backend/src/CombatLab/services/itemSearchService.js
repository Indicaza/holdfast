// search_items: items the website knows, from game data players' clients
// reported and Blizzard's item API (Items/itemService.js). Facts only; prices
// belong to one market and come from the auction services.

import { searchItems as searchItemCatalog } from "../../Items/itemService.js";
import { SCOPES, invalidInput, pageLimit, requireScope } from "./context.js";
import { cursorScope, integerOrNull, nextCursor, offsetFromCursor, selectFields, textOrNull } from "./paging.js";

export const ITEM_FIELDS = Object.freeze(["qualityId", "itemLevel", "requiredLevel", "itemClass", "itemSubclass", "slot", "data", "tooltipSource"]);

export function compactItem(item) {
  return {
    itemId: item.itemId,
    itemKey: item.itemKey,
    qualityId: integerOrNull(item.qualityId),
    itemLevel: integerOrNull(item.itemLevel),
    requiredLevel: integerOrNull(item.requiredLevel),
    itemClass: textOrNull(item.itemClass, 40),
    itemSubclass: textOrNull(item.itemSubclass, 40),
    slot: textOrNull(item.slotName, 40),
    tooltipSource: item.tooltip?.source || null,
    data: {
      name: textOrNull(item.name, 120) || "",
      tooltip: (Array.isArray(item.tooltip?.lines) ? item.tooltip.lines : []).slice(0, 20)
        .map((line) => [line?.left, line?.right].filter((part) => typeof part === "string" && part.trim()).join("  ").slice(0, 160)).filter(Boolean),
    },
  };
}

export function searchItems(ctx, { query, minRequiredLevel, maxRequiredLevel, minQuality, limit, cursor, fields } = {}) {
  requireScope(ctx, SCOPES.read);
  const q = String(query ?? "").trim();
  if (q.length < 2 && !/^\d+$/.test(q)) throw invalidInput("query needs at least 2 characters, or an item id");
  const filters = { q: q.slice(0, 100), minRequiredLevel: integerOrNull(minRequiredLevel), maxRequiredLevel: integerOrNull(maxRequiredLevel), minQuality: integerOrNull(minQuality) };
  const scope = cursorScope("search_items", filters);
  const offset = offsetFromCursor(cursor, scope);
  const size = pageLimit(limit);
  const found = searchItemCatalog({ ...filters, offset, limit: size });
  const items = found.items.map(compactItem);
  return {
    items: selectFields(items, fields, ["itemId", "itemKey"]),
    total: found.total,
    nextCursor: nextCursor(offset, items.length, found.total, scope),
    provenance: "reference",
    note: "Item facts as game data reported them. Tooltip lines are the game's text, shown as data.",
  };
}
