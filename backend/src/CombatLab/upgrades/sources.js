// Upgrade planner: where a candidate can come from, each with provenance
// and freshness. Read-only over existing data:
//   auction        current asking price on the character's auction house
//                  (observed; costToBuy at quantity 1; never "available")
//   auction_typical the 14-day median asking price when nothing fresh is
//                  listed (observed history)
//   dungeon        a boss, rare or trash drop in the reference loot (time,
//                  not gold; drop chance not guaranteed)
//   quest          a dungeon quest reward (reference quest catalog)
// Crafted items are not a source of their own: crafting costs are not
// computed here (a crafted item listed on the auction house is priced there).

import { readFileSync } from "node:fs";

import { foreverDbDataEnabled, loadAtlas, loadQuestCatalog } from "../../Atlas/atlasData.js";
import { referenceSourcesOf } from "../../Atlas/referenceLoot.js";
import { ageLabel, costToBuy } from "../../Market/marketModel.js";
import { readPricesInDatabase } from "../../Market/marketRepository.js";
import { itemFromDefinition } from "./itemModel.js";

const BASE_DEFINITIONS = new URL("../../Atlas/data/item-definitions.json", import.meta.url);
const FOREVERDB_DEFINITIONS = new URL("../../Atlas/data/foreverdb/item-definitions.json", import.meta.url);
const PRICE_CHUNK = 500;
const TYPICAL_MIN_DAYS = 3;

let poolCache = null;

function readJson(url) {
  try { return JSON.parse(readFileSync(url, "utf8")); } catch { return null; }
}

// Every equippable item definition in the planner's shape, read once. The
// ForeverDB-merged definitions (richer stats) when that data is enabled
// and present, the MIT base otherwise (docs/loot-sources.md).
export function loadItemPool() {
  if (poolCache) return poolCache;
  const forever = foreverDbDataEnabled() ? readJson(FOREVERDB_DEFINITIONS) : null;
  const file = forever || readJson(BASE_DEFINITIONS) || { items: [] };
  const items = [];
  const byId = new Map();
  for (const definition of file.items || []) {
    if (definition.category !== "equipment") continue;
    const item = itemFromDefinition(definition);
    if (!item) continue;
    items.push(item);
    byId.set(item.itemId, item);
  }
  poolCache = Object.freeze({ items, byId, dataset: forever ? "item-definitions+foreverdb" : "item-definitions", generatedAt: file.generatedAt || null });
  return poolCache;
}

// ---- Auction house ----------------------------------------------------------

function listedSource(price) {
  const unit = price.minUnitBuyout;
  const bought = costToBuy([{ unitPrice: unit, quantity: price.minQuantity || price.quantity }], 1);
  const age = Number.isFinite(price.ageSeconds) ? price.ageSeconds : null;
  return {
    kind: "auction",
    priceCopper: bought.quantity ? bought.cost : unit,
    ageSeconds: age,
    seenAgo: age === null ? null : `seen ${ageLabel(age)} ago`,
    stale: Boolean(price.stale),
    confidence: price.stale ? "low" : price.confidence || "low",
    provenance: "observed",
    where: null,
    caveats: price.stale ? ["stale_price", "listing_may_be_gone"] : ["listing_may_be_gone"],
  };
}

function typicalSource(price) {
  const age = Number.isFinite(price.ageSeconds) ? price.ageSeconds : null;
  return {
    kind: "auction_typical",
    priceCopper: Math.round(price.referencePrice),
    ageSeconds: age,
    seenAgo: age === null ? null : `last seen ${ageLabel(age)} ago`,
    stale: true,
    confidence: price.referenceDays >= 7 ? "medium" : "low",
    provenance: "observed",
    where: null,
    caveats: ["typical_price_not_listed_now"],
  };
}

// itemId → auction sources on one market. Fresh listings and, when nothing
// fresh is listed, the typical (median) price; random-suffix versions are
// priced one by one elsewhere and are not borrowed here.
export function auctionSourcesInDatabase(db, { marketKey, itemIds, now }) {
  const out = new Map();
  if (!marketKey || !itemIds.length) return out;
  for (let start = 0; start < itemIds.length; start += PRICE_CHUNK) {
    const prices = readPricesInDatabase(db, { marketKey, itemIds: itemIds.slice(start, start + PRICE_CHUNK), now });
    for (const [key, price] of prices) {
      if (typeof key !== "number" || price.variantsOnly) continue;
      const sources = [];
      const listed = price.quantity > 0 && price.minUnitBuyout > 0;
      if (listed) sources.push(listedSource(price));
      if ((!listed || price.stale) && price.referencePrice > 0 && (price.referenceDays ?? 0) >= TYPICAL_MIN_DAYS) sources.push(typicalSource(price));
      if (sources.length) out.set(key, sources);
    }
  }
  return out;
}

// ---- Dungeon drops -------------------------------------------------------------

function levelFlag({ levelMin, levelMax }, { level, end }) {
  if (Number.isFinite(levelMin) && end < levelMin) return "dungeon_above_level";
  if (Number.isFinite(levelMax) && level > levelMax + 5) return "dungeon_below_level";
  return null;
}

// The reference drops of an item (boss, rare or trash) in 5-to-20-player
// dungeons, best level fit first. Raid loot is not counted as attainable.
export function dropSources(itemId, { level, end }) {
  const atlas = loadAtlas().byId;
  const sources = referenceSourcesOf(itemId).filter((source) => ["boss", "rare", "trash"].includes(source.sourceType)
    && atlas.get(source.instanceId)?.kind !== "raid").map((source) => {
    const dungeon = atlas.get(source.instanceId) || {};
    const range = { min: Number.isFinite(dungeon.levelMin) ? dungeon.levelMin : null, max: Number.isFinite(dungeon.levelMax) ? dungeon.levelMax : null };
    const flag = levelFlag({ levelMin: range.min, levelMax: range.max }, { level, end });
    return {
      kind: "dungeon",
      priceCopper: null,
      ageSeconds: null,
      seenAgo: null,
      confidence: "low",
      provenance: "reference",
      where: [source.dungeonName, source.bossName].filter(Boolean).join(" — ") || null,
      levelRange: range.min === null && range.max === null ? null : range,
      caveats: ["drop_chance_not_guaranteed", "time_cost_not_gold", ...(flag ? [flag] : [])],
      fit: range.min === null ? 99 : Math.abs(range.min - level),
    };
  });
  return sources.sort((a, b) => a.fit - b.fit || String(a.where).localeCompare(String(b.where))).slice(0, 2).map(({ fit, ...source }) => source);
}

// ---- Quest rewards -------------------------------------------------------------

let questIndex = null;

function questRewardIndex() {
  if (questIndex) return questIndex;
  const names = new Map(loadAtlas().atlas.dungeons.map((dungeon) => [dungeon.instanceId, dungeon.name]));
  const raids = new Set(loadAtlas().atlas.dungeons.filter((dungeon) => dungeon.kind === "raid").map((dungeon) => dungeon.instanceId));
  const index = new Map();
  for (const dungeon of loadQuestCatalog().catalog.dungeons) {
    // Raid quests are not counted as attainable, like raid loot.
    if (raids.has(dungeon.instanceId)) continue;
    for (const quest of Array.isArray(dungeon.quests) ? dungeon.quests : []) {
      const rewards = Array.isArray(quest.rewards) ? quest.rewards : [];
      const choices = rewards.filter((reward) => reward.choice).length;
      for (const reward of rewards) {
        const id = Number(reward.itemId);
        if (!Number.isSafeInteger(id)) continue;
        if (!index.has(id)) index.set(id, []);
        index.get(id).push({
          questId: quest.questId, name: quest.name, minLevel: Number.isFinite(quest.minLevel) ? quest.minLevel : 1, level: Number.isFinite(quest.level) ? quest.level : null,
          faction: quest.faction || "both", races: Array.isArray(quest.races) ? quest.races : null, classes: Array.isArray(quest.classes) ? quest.classes : null,
          choice: Boolean(reward.choice), choices, dungeonName: names.get(dungeon.instanceId) || dungeon.name || null,
        });
      }
    }
  }
  questIndex = index;
  return index;
}

const token = (value) => String(value ?? "").toUpperCase().replace(/[^A-Z]/g, "");

// The quests that reward an item and that this character can take within
// the horizon: faction, class and race limits, minimum level, and not
// already completed (when the add-on reported completed quests).
export function questSources(itemId, { faction, classKey, race, end, completedQuestIds = null }) {
  const out = [];
  for (const quest of questRewardIndex().get(Number(itemId)) || []) {
    if (faction && quest.faction !== "both" && quest.faction !== faction) continue;
    if (quest.classes && !quest.classes.map(token).includes(token(classKey))) continue;
    if (quest.races && race && !quest.races.map(token).includes(token(race))) continue;
    if (quest.minLevel > end) continue;
    if (completedQuestIds?.has(quest.questId)) continue;
    out.push({
      kind: "quest",
      priceCopper: null,
      ageSeconds: null,
      seenAgo: null,
      confidence: "low",
      provenance: "reference",
      where: [quest.name, quest.dungeonName ? `(${quest.dungeonName})` : null].filter(Boolean).join(" ") || null,
      levelRange: { min: quest.minLevel, max: quest.level },
      caveats: ["time_cost_not_gold", ...(quest.choice && quest.choices > 1 ? ["quest_choice_reward"] : []), ...(faction ? [] : ["faction_unknown"])],
    });
  }
  return out.sort((a, b) => a.levelRange.min - b.levelRange.min).slice(0, 2);
}
