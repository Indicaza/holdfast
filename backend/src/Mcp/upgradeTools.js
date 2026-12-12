// The upgrade planner's MCP tools (contracts.md C5): find_upgrades and
// optimize_shopping_list, thin adapters over CombatLab/services/upgradeService.js.
// Kept apart from tools.js so the planner's schemas live in one place;
// tools.js lists them with the other tools.

import { z } from "zod";

import { SCOPES } from "../CombatLab/services/context.js";
import { MAX_BUDGET_COPPER, UPGRADE_SLOTS, findUpgrades, optimizeShoppingList } from "../CombatLab/services/upgradeService.js";
import { MAX_HORIZON, SOURCE_KINDS } from "../CombatLab/upgrades/planner.js";
import { MAX_CUSTOM_WEIGHT, OBJECTIVES, VECTOR_KEYS } from "../CombatLab/upgrades/weights.js";

const str = z.string();
const nstr = z.string().nullable();
const int = z.number().int();
const nint = z.number().int().nullable();
const num = z.number();
const nnum = z.number().nullable();
const confidence = z.enum(["low", "medium", "high"]).nullable();
const provenance = z.enum(["observed", "inferred", "simulated", "estimated", "reference"]);
const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });

const characterId = z.string().min(1).max(200).describe("One of your characters' ids, from list_characters.");
const objective = z.enum(OBJECTIVES).optional().describe("What to improve: dps, tank_ehp (effective health), damage_taken, threat, balanced (half dps, "
  + "half effective health) or leveling. Default: from level and spec (leveling below 60; dps, or tank_ehp for Protection, at 60).");
const weights = z.partialRecord(z.enum(VECTOR_KEYS), z.number().min(0).max(MAX_CUSTOM_WEIGHT)).optional()
  .describe("Custom weights per stat point instead of an objective (e.g. {\"str\": 2, \"sta\": 1, \"mh.dps\": 14}). Marked low confidence.");
const horizonLevels = z.number().int().min(0).max(MAX_HORIZON).optional().describe("Also consider items usable up to this many levels ahead (default 5, at most 10).");
const marketKey = z.string().max(160).optional().describe("Auction house to price on, e.g. \"game:us:normal:alliance\". Default: the character's realm and faction.");

const sourceKind = z.enum(["auction", "auction_typical", "dungeon", "quest"]);
const source = z.strictObject({
  kind: sourceKind,
  priceCopper: nint,
  seenAgo: nstr,
  ageSeconds: nint,
  confidence,
  provenance,
  levelRange: z.strictObject({ min: nint, max: nint }).nullable(),
  data: z.strictObject({ where: nstr }),
});
const upgradeItem = z.strictObject({
  itemId: int, itemKey: str, slot: str, hand: z.enum(["mainHand", "offHand", "twoHand"]).nullable(), qualityId: nint, itemLevel: nint, requiredLevel: nint,
  usableAt: int, replaces: z.array(int), source, alsoFrom: z.array(sourceKind), gain: num, gainPct: nnum, lifetimeLevels: nint, lifetimeFactor: num,
  value: num, caveats: z.array(str), data: z.strictObject({ name: str }),
});
const common = {
  character: z.strictObject({ characterId: str, className: nstr, level: int, spec: nstr, faction: z.enum(["alliance", "horde"]).nullable() }),
  model: z.strictObject({ id: str, objective: str, weightsVersion: str, unit: str, confidence: z.enum(["low", "medium", "high"]), caveats: z.array(str), itemData: str,
    provenance }),
  horizon: z.strictObject({ fromLevel: int, toLevel: int }),
  market: z.strictObject({ marketKey: str, data: z.strictObject({ name: str }) }).nullable(),
  notes: z.array(str),
  caveats: z.array(str),
  provenance,
};

export const UPGRADE_TOOLS = Object.freeze([
  {
    name: "find_upgrades",
    title: "Find attainable gear upgrades",
    description: "Attainable gear upgrades for one of your characters (leveling or 60), not best-in-slot lists: items the class can use within the level "
      + "horizon, from the auction house (price seen and when), dungeon drops and dungeon quest rewards. Each has an estimated gain from a versioned "
      + "stat-weight model (relative score and percent, never DPS), how many levels it stays useful, a lifetime-adjusted value and caveats for what the "
      + "model cannot value. Deterministic. Item, quest and dungeon names are game text under data.",
    inputSchema: z.strictObject({
      characterId, objective, weights, horizonLevels,
      sources: z.array(z.enum(SOURCE_KINDS)).min(1).max(SOURCE_KINDS.length).optional().describe("Where items may come from: auction, dungeon, quest (default all)."),
      maxPrice: z.number().int().min(0).max(MAX_BUDGET_COPPER).optional().describe("Leave out auction items above this price, in copper."),
      slots: z.array(z.enum(UPGRADE_SLOTS)).min(1).max(UPGRADE_SLOTS.length).optional().describe("Only these slots."),
      marketKey,
      limit: z.number().int().min(1).max(50).optional().describe("Items per page: default 10, at most 50."),
      cursor: z.string().max(400).optional().describe("nextCursor from the previous page of the same query."),
    }),
    outputSchema: z.strictObject({ ...common, items: z.array(upgradeItem), total: int, nextCursor: nstr }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: findUpgrades,
  },
  {
    name: "optimize_shopping_list",
    title: "Budget shopping list",
    description: "The best set of auction house purchases for one of your characters within a gold budget (copper; 1 gold = 10000): at most one item "
      + "per slot, two-handers against main and off hand, ring and trinket pairs, never the same item twice. Returns the chosen items, a frontier of "
      + "up to 8 budget-versus-value points to show the tradeoffs, and the best single purchases per gold. Values are estimates from a weight model "
      + "and are summed over slots. Computes only: it never changes the wishlist (use update_wishlist when the player asks).",
    inputSchema: z.strictObject({
      characterId,
      budgetCopper: z.number().int().min(0).max(MAX_BUDGET_COPPER).describe("Gold budget in copper (1 gold = 10000 copper)."),
      objective, weights, horizonLevels,
      includeDungeonDrops: z.boolean().optional().describe("Also plan on dungeon drops (no gold cost; they take time and luck). Default false."),
      includeQuests: z.boolean().optional().describe("Also plan on dungeon quest rewards (no gold cost). Default false."),
      maxPrice: z.number().int().min(0).max(MAX_BUDGET_COPPER).optional().describe("Leave out single items above this price, in copper."),
      marketKey,
    }),
    outputSchema: z.strictObject({
      ...common,
      budgetCopper: int, spentCopper: int, totalValue: num, totalGain: num,
      picks: z.array(z.strictObject({ group: str, itemIds: z.array(int), costCopper: int, gain: num, value: num })),
      items: z.array(upgradeItem),
      frontier: z.array(z.strictObject({ costCopper: int, value: num, itemIds: z.array(int) })).max(8),
      bestPerGold: z.array(z.strictObject({ itemId: int, itemKey: str, slot: str, priceCopper: int, value: num, valuePerGold: num, source,
        data: z.strictObject({ name: str }) })).max(10),
    }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: optimizeShoppingList,
  },
]);
