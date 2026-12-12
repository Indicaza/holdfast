// The Guildweaver MCP tools: each a thin adapter over a Combat Lab service
// (backend/src/CombatLab/services), with the schemas and descriptions an AI
// client sees. Contract: docs/combat-lab/contracts.md (C5).
//
// A tool is { name, title, description, inputSchema, outputSchema,
// annotations, requiredScope, handler(ctx, input) }. Results are compact:
// lists default to 10 items and never exceed 50, page with `cursor`, and
// `fields` keeps only the named fields of each item. Text that comes from
// the game or from players is under `data` keys.

import { z } from "zod";

import { AUCTION_FIELDS, HISTORY_RANGES, getPriceHistory, searchAuctions } from "../CombatLab/services/auctionService.js";
import { CHARACTER_FIELDS, getCharacter, getEquipment, getTalentTree, listCharacters } from "../CombatLab/services/characterService.js";
import { SCOPES } from "../CombatLab/services/context.js";
import { LOOT_FIELDS, getDungeonLoot } from "../CombatLab/services/dungeonLootService.js";
import { ITEM_FIELDS, searchItems } from "../CombatLab/services/itemSearchService.js";
import { getMechanicsCoverage } from "../CombatLab/services/mechanicsCoverageService.js";
import { QUEST_REWARD_FIELDS, searchQuestRewards } from "../CombatLab/services/questRewardService.js";
import { WISHLIST_ACTIONS, WISHLIST_FIELDS, getWishlist, updateWishlist } from "../CombatLab/services/wishlistService.js";
// Combat and simulation tools (contracts C5) live in their own module.
import { COMBAT_TOOLS, SIMULATION_TOOLS } from "./combatLabTools.js";
import { UPGRADE_TOOLS } from "./upgradeTools.js";

// ---- Shared schema pieces ------------------------------------------------

const str = z.string();
const nstr = z.string().nullable();
const nint = z.number().int().nullable();
const nnum = z.number().nullable();
const confidence = z.enum(["low", "medium", "high"]).nullable();
const provenance = z.enum(["observed", "inferred", "simulated", "estimated", "reference"]);

const limit = z.number().int().min(1).max(50).optional().describe("Items per page: default 10, at most 50.");
const cursor = z.string().max(400).optional().describe("nextCursor from the previous page of the same query. Omit for the first page.");
const fieldsOf = (names) => z.array(z.enum(names)).max(names.length).optional()
  .describe("Return only these fields of each item (identifiers are always included). Omit for all fields.");
const characterId = z.string().min(1).max(200).describe("One of your characters' ids, from list_characters.");

const marketInput = {
  marketKey: z.string().max(160).optional().describe("Auction house key, e.g. \"game:us:normal:alliance\". Or give region, realm and faction instead."),
  region: z.string().max(8).optional().describe("Region of the auction house, e.g. \"us\" or \"eu\" (with realm and faction)."),
  realm: z.string().max(96).optional().describe("Realm (Forever ruleset) name as the game shows it, e.g. \"Normal\" (with region and faction)."),
  faction: z.enum(["alliance", "horde", "neutral"]).optional().describe("Faction of the auction house; neutral is the Blackwater house (with region and realm)."),
};

// A list item whose identifying keys are always present and whose other
// keys may be left out by `fields`.
function listItem(ids, rest) {
  return z.strictObject({ ...ids, ...Object.fromEntries(Object.entries(rest).map(([key, schema]) => [key, schema.optional()])) });
}

const marketView = z.strictObject({ marketKey: str, kind: nstr, region: nstr, realm: nstr, faction: nstr, data: z.strictObject({ name: str }) });
const page = { total: z.number().int(), nextCursor: nstr };

// ---- Output schemas --------------------------------------------------------

const characterSummary = listItem({ characterId: str }, {
  className: nstr, race: nstr, spec: nstr, level: nint, realm: nstr, region: nstr, isMain: z.boolean(), lastSeenAt: nstr,
  data: z.strictObject({ name: str }),
});

const characterDetail = z.strictObject({
  character: z.strictObject({
    characterId: str, className: nstr, race: nstr, spec: nstr, level: nint, realm: nstr, region: nstr, isMain: z.boolean(),
    data: z.strictObject({ name: str, guildName: nstr }),
  }),
  stats: z.record(z.string(), z.number()),
  equippedItems: z.number().int(),
  talentPointsSpent: nint,
  professions: z.array(z.strictObject({ skill: nint, maxSkill: nint, data: z.strictObject({ name: str }) })),
  gameBuild: nstr,
  observedAt: nstr,
  freshness: z.record(z.string(), z.string()),
  provenance,
});

const equipmentItem = z.strictObject({
  slot: nstr, slotId: nint, itemId: nint, itemKey: str, qualityId: nint, itemLevel: nint, requiredLevel: nint, enchantId: nint,
  durability: z.strictObject({ current: nnum, max: z.number() }).nullable(),
  stats: z.record(z.string(), z.number()),
  data: z.strictObject({ name: str, enchant: nstr }),
});

const talentNode = z.strictObject({
  nodeId: nint, treeId: nint, rank: z.number().int(), maxRank: nint, spellId: nint,
  data: z.strictObject({ name: str, description: nstr }),
});

const itemSummary = listItem({ itemId: z.number().int(), itemKey: str }, {
  qualityId: nint, itemLevel: nint, requiredLevel: nint, itemClass: nstr, itemSubclass: nstr, slot: nstr, tooltipSource: nstr,
  data: z.strictObject({ name: str, tooltip: z.array(str) }),
});

const auctionRow = listItem({ itemId: nint, itemKey: nstr }, {
  listing: z.enum(["listed", "none_listed", "unknown"]), minUnitBuyout: nint, typicalUnitBuyout: nint, quantity: nint, listings: nint,
  observedAt: nstr, ageSeconds: nint, stale: z.boolean().nullable(), confidence, source: nstr, qualityId: nint, itemLevel: nint, requiredLevel: nint,
  data: z.strictObject({ name: str, variantName: nstr }),
});

const lootItem = listItem({ itemId: z.number().int(), itemKey: str }, {
  qualityId: nint, itemLevel: nint, requiredLevel: nint, slot: nstr, sourceKind: str, npcId: nint, provenance,
  confidence: nstr, sightings: z.number().int(), lastSeenAt: nstr,
  data: z.strictObject({ name: str, sourceName: nstr }),
});

const questReward = listItem({ itemId: z.number().int(), itemKey: str }, {
  questId: nint, instanceId: z.number().int(), questLevel: nint, minLevel: nint, faction: z.enum(["alliance", "horde", "both"]), choice: z.boolean(),
  qualityId: nint, itemLevel: nint, requiredLevel: nint, slot: nstr,
  data: z.strictObject({ itemName: str, questName: str, dungeonName: nstr }),
});

const wishlistEntryShape = {
  priority: z.enum(["high", "normal", "low"]), state: z.enum(["wanted", "acquired"]), acquiredBasis: nstr, origin: str, position: nint,
  qualityId: nint, slot: nstr,
  sources: z.array(z.strictObject({ instanceId: nint, confidence: nstr, data: z.strictObject({ dungeon: nstr, source: nstr }) })),
  evidence: z.strictObject({ seenInLootWindowAt: nstr, wonAt: nstr, ownedCount: nint }),
  data: z.strictObject({ name: str, note: nstr, sourceDungeon: nstr }),
};
const wishlistEntry = listItem({ itemId: z.number().int(), itemKey: str }, wishlistEntryShape);

// ---- Annotations -----------------------------------------------------------

const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const WRITE = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });

// ---- Tools -------------------------------------------------------------------

export const TOOLS = Object.freeze([
  {
    name: "list_characters",
    title: "List my characters",
    description: "Lists the signed-in player's own World of Warcraft Forever characters that the Guildweaver Bridge has synced: class, race, spec, level, realm "
      + "and when each was last seen. Use the characterId with the other character tools. Character names are player text under data.",
    inputSchema: z.strictObject({ limit, cursor, fields: fieldsOf(CHARACTER_FIELDS) }),
    outputSchema: z.strictObject({ items: z.array(characterSummary), ...page, provenance }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: listCharacters,
  },
  {
    name: "get_character",
    title: "Character summary and stats",
    description: "One of your characters: identity, level, flattened character-sheet stats (health, attributes, attack power, crit and so on as the game "
      + "reported them), professions, and when each part was last synced (freshness). Values are observed, not simulated.",
    inputSchema: z.strictObject({ characterId }),
    outputSchema: characterDetail,
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: getCharacter,
  },
  {
    name: "get_equipment",
    title: "Equipped gear",
    description: "The gear one of your characters wears, slot by slot: item id and key, quality, item level, required level, enchant id, durability and the "
      + "item's own stats (e.g. strength, stamina, armor). Use itemKey with search_auctions or get_price_history.",
    inputSchema: z.strictObject({ characterId }),
    outputSchema: z.strictObject({ characterId: str, items: z.array(equipmentItem), gameBuild: nstr, observedAt: nstr, provenance }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: getEquipment,
  },
  {
    name: "get_talent_tree",
    title: "Talent build",
    description: "The talents one of your characters has chosen: points spent and available, and each chosen talent with its rank and spell. "
      + "Set includeUnselected to page through every talent of the tree. Talent names and descriptions are game text under data.",
    inputSchema: z.strictObject({
      characterId,
      includeUnselected: z.boolean().optional().describe("Also list talents with no points in them."),
      limit: z.number().int().min(1).max(50).optional().describe("Talents per page: default 50, at most 50."),
      cursor,
    }),
    outputSchema: z.strictObject({
      characterId: str, treeIds: z.array(z.number().int()), pointsSpent: nint, pointsAvailable: nint, data: z.strictObject({ specName: nstr }),
      nodes: z.array(talentNode), ...page, gameBuild: nstr, observedAt: nstr, provenance,
    }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: getTalentTree,
  },
  ...COMBAT_TOOLS,
  ...SIMULATION_TOOLS,
  {
    name: "search_items",
    title: "Search items",
    description: "Finds World of Warcraft Forever items by name (every word must match) or by item id, best match first: quality, item level, required "
      + "level, class, slot and tooltip lines. Facts only: for prices use search_auctions. Tooltip lines are game text under data.",
    inputSchema: z.strictObject({
      query: z.string().min(1).max(100).describe("Item name (or part of it), or an item id."),
      minRequiredLevel: z.number().int().min(0).max(60).optional(),
      maxRequiredLevel: z.number().int().min(0).max(60).optional(),
      minQuality: z.number().int().min(0).max(7).optional().describe("0 poor, 1 common, 2 uncommon, 3 rare, 4 epic, 5 legendary."),
      limit, cursor, fields: fieldsOf(ITEM_FIELDS),
    }),
    outputSchema: z.strictObject({ items: z.array(itemSummary), ...page, provenance, note: str }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: searchItems,
  },
  {
    name: "search_auctions",
    title: "Search one auction house",
    description: "Current asking prices on ONE auction house (name it with marketKey, or region + realm + faction): lowest and typical buyout per unit in "
      + "copper, quantity, number of auctions, when it was seen, staleness and confidence. With a query, items matching the name; without one, what is "
      + "listed. Prices are evidence of what was listed, not sales and not a guarantee it is still available. Unknown market: the error lists known ones.",
    inputSchema: z.strictObject({
      ...marketInput,
      query: z.string().max(100).optional().describe("Item name or id. Omit to browse the listings."),
      listedOnly: z.boolean().optional().describe("Drop matching items with nothing listed."),
      sort: z.enum(["price", "quantity", "age", "name"]).optional(),
      limit, cursor, fields: fieldsOf(AUCTION_FIELDS),
    }),
    outputSchema: z.strictObject({
      market: marketView, mode: z.enum(["search", "browse"]), items: z.array(auctionRow), ...page,
      coverage: z.strictObject({ complete: z.boolean(), lastCompleteAt: nstr, note: nstr }),
      priceUnit: z.literal("copper"), availabilityNote: str, provenance,
    }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: searchAuctions,
  },
  {
    name: "get_price_history",
    title: "Price history on one auction house",
    description: "How one item's asking price and supply moved on ONE auction house over a range (24h, 7d, 30d, 90d, 1y): up to 60 evenly spaced points "
      + "(copper per unit), medians, 24-hour change, volatility and supply change, with a confidence from how many points were observed. Gaps are "
      + "hours or days nobody observed, not zero supply.",
    inputSchema: z.strictObject({
      ...marketInput,
      itemKey: z.string().max(120).optional().describe("Item key such as \"i:2589\", or \"i:15210:s-1081\" for a random-suffix version."),
      itemId: z.number().int().min(1).optional().describe("Item id, when itemKey is not given."),
      range: z.enum(HISTORY_RANGES).optional().describe("Default 7d."),
    }),
    outputSchema: z.strictObject({
      market: marketView, itemKey: str, range: str, resolution: nstr, source: nstr,
      points: z.array(z.strictObject({ at: nstr, minUnitBuyout: nint, typicalUnitBuyout: nint, quantity: nint, listings: nint })),
      observedPoints: z.number().int(), downsampled: z.boolean(),
      metrics: z.strictObject({ median7d: nint, median30d: nint, change24hPct: nnum, volatility30d: nstr, supplyChangePct: nnum }),
      confidence, priceUnit: z.literal("copper"), basis: nstr, availabilityNote: str, provenance,
    }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: getPriceHistory,
  },
  {
    name: "get_dungeon_loot",
    title: "Dungeon loot",
    description: "What a dungeon drops, item by item with its source (boss, rare, creature or the whole dungeon). provenance \"observed\": players' games saw "
      + "it in loot windows, rolls or the journal (offered, not received). provenance \"reference\": classic reference data, a candidate on Forever until "
      + "observed. Name the dungeon by instance id, key (\"deadmines\", \"scarlet-monastery:library\") or name.",
    inputSchema: z.strictObject({
      dungeon: z.string().min(1).max(80).describe("Instance id, dungeon key or dungeon name."),
      source: z.string().max(80).optional().describe("Only items from a source whose name contains this (e.g. a boss name)."),
      minQuality: z.number().int().min(0).max(7).optional(),
      provenance: z.enum(["observed", "reference"]).optional(),
      limit, cursor, fields: fieldsOf(LOOT_FIELDS),
    }),
    outputSchema: z.strictObject({
      dungeon: z.strictObject({ instanceId: z.number().int(), dungeonKey: nstr, levelMin: nint, levelMax: nint, data: z.strictObject({ name: str, zoneName: nstr }) }),
      items: z.array(lootItem), ...page, referenceVersion: nstr, note: str,
    }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: getDungeonLoot,
  },
  {
    name: "search_quest_rewards",
    title: "Search dungeon quest rewards",
    description: "Item rewards of dungeon quests (classic reference data, not yet verified on Forever): by item or quest name, item id, dungeon, faction, "
      + "slot, or the highest quest minimum level the character can take. choice=true means the reward is one of several to pick from.",
    inputSchema: z.strictObject({
      query: z.string().max(100).optional().describe("Words that must all appear in the item or quest name."),
      itemId: z.number().int().min(1).optional(),
      dungeon: z.string().max(80).optional().describe("Instance id, dungeon key or dungeon name."),
      faction: z.enum(["alliance", "horde"]).optional(),
      slot: z.string().max(40).optional().describe("Equipment slot, e.g. \"Legs\" or \"One-Hand\"."),
      maxMinLevel: z.number().int().min(1).max(60).optional().describe("Only quests a character of this level can take."),
      limit, cursor, fields: fieldsOf(QUEST_REWARD_FIELDS),
    }),
    outputSchema: z.strictObject({ items: z.array(questReward), ...page, provenance, note: str }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: searchQuestRewards,
  },
  {
    name: "get_wishlist",
    title: "Character wishlist",
    description: "One of your characters' gear wishlist in priority order: each item's priority, state (wanted, or acquired once the character owns it or won "
      + "its roll), where it is known to drop, and the evidence (seen in a loot window, roll won, how many the character owns). Notes are player text under data.",
    inputSchema: z.strictObject({
      characterId,
      state: z.enum(["wanted", "acquired"]).optional(),
      limit, cursor, fields: fieldsOf(WISHLIST_FIELDS),
    }),
    outputSchema: z.strictObject({
      characterId: str, revision: z.number().int(), capacity: z.number().int(), ownershipKnown: z.boolean(),
      items: z.array(wishlistEntry), ...page, provenance,
    }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: getWishlist,
  },
  {
    name: "update_wishlist",
    title: "Change a character's wishlist",
    description: "Adds an item to one of your characters' wishlists (or updates the entry it already has), changes an entry's priority, note or state, or "
      + "removes it. Needs a token with the wishlist:write scope. Safe to retry: adding twice keeps one entry, removing an absent item does nothing. "
      + "Only change the wishlist when the player asked you to.",
    inputSchema: z.strictObject({
      characterId,
      action: z.enum(WISHLIST_ACTIONS),
      itemId: z.number().int().min(1).optional(),
      itemKey: z.string().max(120).optional().describe("Item key such as \"i:5191\" or \"i:6468:s-1081\" (a random-suffix version); or give itemId."),
      priority: z.enum(["high", "normal", "low"]).optional(),
      note: z.string().max(140).optional(),
      state: z.enum(["wanted", "acquired"]).optional().describe("update only: mark acquired, or wanted again for another copy."),
    }),
    outputSchema: z.strictObject({
      characterId: str, action: z.enum(WISHLIST_ACTIONS), itemKey: str, status: z.enum(["created", "updated", "deleted", "absent"]),
      revision: z.number().int(), item: z.strictObject({ itemId: z.number().int(), itemKey: str, ...wishlistEntryShape }).nullable(),
    }),
    annotations: WRITE,
    requiredScope: SCOPES.wishlistWrite,
    handler: updateWishlist,
  },
  {
    name: "get_mechanics_coverage",
    title: "What Combat Lab covers",
    description: "What these tools can and cannot answer today: character data, prices, loot, wishlists, combat history and analysis, and level-60 "
      + "Warrior simulation (on the player's computer through the Bridge) are available; other classes are not yet; leveling simulations are "
      + "unsupported. Call this before promising an analysis.",
    inputSchema: z.strictObject({}),
    outputSchema: z.strictObject({
      version: str,
      game: z.strictObject({ product: str, client: str, levelCap: z.number().int() }),
      areas: z.array(z.strictObject({ area: str, status: z.enum(["available", "not_yet_available", "unsupported"]), tools: z.array(str), detail: str })),
      principles: z.array(str),
      provenance,
    }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: getMechanicsCoverage,
  },
  // find_upgrades, optimize_shopping_list (upgradeTools.js)
  ...UPGRADE_TOOLS,
]);
