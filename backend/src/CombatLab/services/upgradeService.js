// The upgrade planner (ADR-001 PR 7): attainable gear upgrades for one of
// the actor's characters and a budget shopping list. Deterministic code
// only (D11): candidates from item data, sources with provenance and
// freshness (D10), a versioned weight model (upgrades/weights.js) and a
// knapsack optimizer (upgrades/optimizer.js). Model and limits:
// docs/combat-lab/UPGRADE_PLANNER.md.

import { readCharacterQuestStateInDatabase } from "../../Character/characterQuestStateRepository.js";
import { readCharacterArmoryFromReadModel } from "../../Character/ReadModel/readModelReader.js";
import { clientMarketKey } from "../../Market/marketModel.js";
import { SLOT_BY_ID, SLOTS, classKey as toClassKey, factionOfRace, itemFromEquipped } from "../upgrades/itemModel.js";
import { LEVEL_CAP, MAX_HORIZON, SOURCE_KINDS, eligibleCandidates, entryView, scoreCandidates, scoreHands, shoppingList, sourceView } from "../upgrades/planner.js";
import { auctionSourcesInDatabase, dropSources, loadItemPool, questSources } from "../upgrades/sources.js";
import { OBJECTIVES, WEIGHTS_VERSION, addVectors, buildModel, characterTotals, defaultObjective, itemVector, validateCustomWeights } from "../upgrades/weights.js";
import { resolveMarket } from "./auctionService.js";
import { SCOPES, ServiceError, invalidInput, requireOwnedCharacter, requireScope, useDatabase } from "./context.js";
import { updateWishlist } from "./wishlistService.js";
import { cursorScope, pageOfList } from "./paging.js";

export const UPGRADE_SLOTS = Object.freeze([...SLOTS.filter((slot) => !/\d$/.test(slot)), "finger", "trinket"]);
export const MAX_BUDGET_COPPER = 100_000_000_000; // ten million gold
export const DEFAULT_HORIZON = 5;
export const MAX_WISHLIST_BATCH = 20;
const MAX_LISTED = 200;

export const PLANNER_CAVEATS = Object.freeze([
  `Gains are estimates from the weight model ${WEIGHTS_VERSION}, not simulations and not DPS numbers.`,
  "Each slot is valued on its own and the values are added up; interactions between slots (hit cap, armor and avoidance diminishing) are only approximated.",
  "Procs, on-use effects, set bonuses, enchants and random-suffix items are not valued.",
  "Auction prices are asking prices seen at a time on one auction house: a listing may be gone.",
  "Unique-equipped is not in the item data, so the same item is never chosen for two slots.",
  "Dungeon drops and quest rewards come from classic reference data and cost time, not gold.",
  "Level-60 Warrior choices can later be checked with a simulation (wowsims) once simulation jobs are available.",
]);

// ---- Input ---------------------------------------------------------------------

function horizonOf(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_HORIZON;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_HORIZON) throw invalidInput(`horizonLevels must be an integer from 0 to ${MAX_HORIZON}`);
  return n;
}

function copperOf(value, name, { required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw invalidInput(`${name} is required (copper: 1 gold = 10000)`);
    return null;
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_BUDGET_COPPER) throw invalidInput(`${name} must be a whole number of copper from 0 to ${MAX_BUDGET_COPPER}`);
  return n;
}

function listOf(value, allowed, name) {
  if (value === undefined || value === null || value === "") return null;
  const list = Array.isArray(value) ? value : String(value).split(",");
  const clean = [...new Set(list.map((entry) => String(entry).trim()).filter(Boolean))];
  if (!clean.length || clean.length > allowed.length) throw invalidInput(`${name} must name 1 to ${allowed.length} of: ${allowed.join(", ")}`);
  for (const entry of clean) if (!allowed.includes(entry)) throw invalidInput(`${name}: ${JSON.stringify(entry.slice(0, 40))} is not one of ${allowed.join(", ")}`);
  return clean;
}

function objectiveOf(value) {
  if (value === undefined || value === null || value === "") return null;
  if (!OBJECTIVES.includes(value)) throw invalidInput(`objective must be one of ${OBJECTIVES.join(", ")}`);
  return value;
}

// ---- The character ------------------------------------------------------------

function loadCharacter(ctx, characterId) {
  requireScope(ctx, SCOPES.read);
  const { row, quest } = useDatabase(ctx, (db) => {
    const owned = requireOwnedCharacter(db, ctx, characterId);
    return { row: owned, quest: readCharacterQuestStateInDatabase(db, { memberId: ctx.actor.memberId, characterId: owned.id }) };
  });
  const armory = readCharacterArmoryFromReadModel(row.id, { ownerId: ctx.actor.memberId });
  if (!armory) throw new ServiceError("no_data", "this character has no synced data yet", { status: 404 });
  return { row, armory, quest };
}

function profileOf({ row, armory, quest }) {
  const c = armory.character || {};
  const cls = toClassKey(c.className || row.class_name);
  const level = Number(c.level);
  if (!cls) throw new ServiceError("no_data", "this character's class is not known yet", { status: 404 });
  if (!Number.isInteger(level) || level < 1 || level > LEVEL_CAP) throw new ServiceError("no_data", "this character's level is not known yet", { status: 404 });
  const race = c.race || row.race || null;
  const faction = quest?.state?.faction || factionOfRace(race);
  return { characterId: row.id, classKey: cls, className: c.className || row.class_name, level, spec: c.spec || row.spec || null, race, faction,
    region: c.region || null, realm: c.realm || null, completedQuestIds: quest?.state?.completed?.questIds || null };
}

function equippedOf(armory, pool) {
  const equipped = {};
  for (const raw of Array.isArray(armory.equipment) ? armory.equipment : []) {
    const slot = SLOT_BY_ID[Number(raw?.slotId)];
    if (!slot || equipped[slot]) continue;
    const item = itemFromEquipped(raw, pool.byId);
    if (item) equipped[slot] = item;
  }
  return equipped;
}

const ROLE_OF_SLOT = (slot, item) => (slot === "mainHand" ? (item?.inventoryType === 17 ? "twoHand" : "mainHand") : slot === "offHand" ? "offHand" : slot === "ranged" ? "ranged" : "armor");

function marketFor(ctx, profile, marketKey) {
  if (marketKey) return resolveMarket(ctx, { marketKey });
  const key = clientMarketKey({ region: profile.region, realm: profile.realm, faction: profile.faction });
  if (!key) return null;
  try {
    return resolveMarket(ctx, { marketKey: key });
  } catch (error) {
    if (error instanceof ServiceError && error.code === "not_found") return null;
    throw error;
  }
}

// Everything both planner calls need: the character, what it wears, the
// model, the candidates and their sources.
function plan(ctx, input, { kinds }) {
  const objectiveInput = objectiveOf(input.objective);
  const custom = validateCustomWeights(input.weights);
  if (custom?.error) throw invalidInput(custom.error);
  const horizonLevels = horizonOf(input.horizonLevels);
  const loaded = loadCharacter(ctx, input.characterId);
  const profile = profileOf(loaded);
  const pool = loadItemPool();
  const equipped = equippedOf(loaded.armory, pool);
  const baseVector = {};
  for (const [slot, item] of Object.entries(equipped)) addVectors(baseVector, itemVector(item, ROLE_OF_SLOT(slot, item)));
  const objective = custom ? "custom" : objectiveInput || defaultObjective(profile);
  const totals = characterTotals(loaded.armory.stats || {}, { level: profile.level, cls: profile.classKey, hasShield: equipped.offHand?.inventoryType === 14 });
  const model = buildModel({ className: profile.classKey, spec: profile.spec, level: profile.level, objective, customWeights: custom?.weights || null, totals, baseVector,
    mainHandIsTwoHand: equipped.mainHand?.inventoryType === 17 });

  const { candidates, skipped, end } = eligibleCandidates(pool.items, { classKey: profile.classKey, level: profile.level, horizonLevels });
  const market = kinds.includes("auction") ? marketFor(ctx, profile, input.marketKey) : null;
  const now = Math.floor(Date.now() / 1000);
  const sourcesById = new Map();
  const add = (itemId, list) => {
    if (!list.length) return;
    if (!sourcesById.has(itemId)) sourcesById.set(itemId, []);
    sourcesById.get(itemId).push(...list);
  };
  if (market) {
    const prices = useDatabase(ctx, (db) => auctionSourcesInDatabase(db, { marketKey: market.market_key, itemIds: candidates.map((candidate) => candidate.item.itemId), now }));
    for (const [itemId, list] of prices) add(itemId, list);
  }
  for (const { item } of candidates) {
    if (kinds.includes("quest")) add(item.itemId, questSources(item.itemId, { faction: profile.faction, classKey: profile.classKey, race: profile.race, end, completedQuestIds: profile.completedQuestIds }));
    if (kinds.includes("dungeon")) add(item.itemId, dropSources(item.itemId, { level: profile.level, end }));
  }

  const notes = [];
  if (kinds.includes("auction") && !market) notes.push("No auction house data for this character's realm and faction: auction sources are left out. Pass marketKey to choose one.");
  if (skipped.randomSuffix) notes.push(`${skipped.randomSuffix} random-suffix items were left out (their stats depend on the suffix).`);
  if (skipped.statsUnknown) notes.push(`${skipped.statsUnknown} items with unknown stats were left out.`);
  notes.push("Crafted items count only when they are listed on the auction house; crafting costs are not computed.");
  if (Object.values(equipped).some((item) => item.basis === "observed")) notes.push("Some worn items are not in the item data; their stats were read from the game's tooltip.");
  return { profile, equipped, model, candidates, sourcesById, end, horizonLevels, market, notes, pool };
}

function modelView(model, pool) {
  return {
    id: model.id,
    objective: model.objective,
    weightsVersion: WEIGHTS_VERSION,
    unit: model.unit,
    confidence: model.confidence,
    caveats: model.caveats.slice(0, 6),
    itemData: pool.dataset,
    provenance: "estimated",
  };
}

const characterView = (profile) => ({ characterId: profile.characterId, className: profile.className || null, level: profile.level, spec: profile.spec || null,
  faction: profile.faction || null });
const marketView = (market) => (market ? { marketKey: market.market_key, data: { name: String(market.name || market.market_key).slice(0, 120) } } : null);

// ---- findUpgrades -------------------------------------------------------------

// Attainable single upgrades, best lifetime-adjusted value first.
export function findUpgrades(ctx, input = {}) {
  const kinds = listOf(input.sources, SOURCE_KINDS, "sources") || [...SOURCE_KINDS];
  const slots = listOf(input.slots, UPGRADE_SLOTS, "slots");
  const maxPrice = copperOf(input.maxPrice, "maxPrice");
  const planned = plan(ctx, input, { kinds });
  const { profile, model, end } = planned;
  const entries = scoreCandidates({ candidates: planned.candidates, equipped: planned.equipped, model, sourcesById: planned.sourcesById, kinds, maxPrice,
    level: profile.level, end, slots }).slice(0, MAX_LISTED);
  const page = pageOfList(entries, { cursor: input.cursor, limit: input.limit,
    scope: cursorScope("find_upgrades", [profile.characterId, model.id, planned.horizonLevels, kinds, slots, maxPrice, planned.market?.market_key || null]) });
  return {
    character: characterView(profile),
    model: modelView(model, planned.pool),
    horizon: { fromLevel: profile.level, toLevel: end },
    market: marketView(planned.market),
    items: page.items.map((entry) => entryView(entry, model)),
    total: page.total,
    nextCursor: page.nextCursor,
    notes: planned.notes.slice(0, 6),
    caveats: [...PLANNER_CAVEATS],
    provenance: "estimated",
  };
}

// ---- optimizeShoppingList -----------------------------------------------------

const r1 = (value) => Math.round(value * 10) / 10;

// The best set of purchases within a gold budget (one choice per slot),
// the budget-versus-value frontier and the best single buys per gold.
export function optimizeShoppingList(ctx, input = {}) {
  const budgetCopper = copperOf(input.budgetCopper, "budgetCopper", { required: true });
  const maxPrice = copperOf(input.maxPrice, "maxPrice");
  const includeFree = Boolean(input.includeDungeonDrops || input.includeQuests);
  const kinds = ["auction", ...(input.includeDungeonDrops ? ["dungeon"] : []), ...(input.includeQuests ? ["quest"] : [])];
  const planned = plan(ctx, input, { kinds });
  const { profile, model, end, equipped } = planned;
  const scoreInput = { candidates: planned.candidates, equipped, model, sourcesById: planned.sourcesById, kinds, maxPrice, level: profile.level, end };
  const entries = scoreCandidates(scoreInput);
  const hands = scoreHands(scoreInput);
  const list = shoppingList({ entries, hands, equipped, model, budgetCopper, includeFree });

  const picks = list.chosen.picks.map(({ group, option }) => ({
    group,
    itemIds: option.entries.map((entry) => entry.item.itemId),
    costCopper: option.cost,
    gain: r1(option.gain),
    value: r1(option.value),
  }));
  const items = list.chosen.picks.flatMap(({ option }) => option.entries.map((entry) => entryView(entry, model)));
  const bestPerGold = entries.filter((entry) => (entry.source.kind === "auction" || entry.source.kind === "auction_typical") && entry.cost > 0)
    .map((entry) => ({ entry, perGold: entry.value / (entry.cost / 10000) }))
    .sort((a, b) => b.perGold - a.perGold || a.entry.item.itemId - b.entry.item.itemId).slice(0, 10)
    .map(({ entry, perGold }) => ({
      itemId: entry.item.itemId, itemKey: `i:${entry.item.itemId}`, slot: entry.placement.slot, priceCopper: entry.cost, value: r1(entry.value),
      valuePerGold: Math.round(perGold * 100) / 100, source: sourceView(entry.source), data: { name: String(entry.item.name ?? "").slice(0, 120) },
    }));
  const notes = [...planned.notes];
  if (includeFree) notes.push("Dungeon drops and quest rewards cost no gold here: the plan assumes you get them, which takes time and luck.");
  if (list.bucketCopper > 100) notes.push(`Costs were rounded up to ${list.bucketCopper} copper steps to keep the optimizer bounded.`);
  return {
    character: characterView(profile),
    model: modelView(model, planned.pool),
    horizon: { fromLevel: profile.level, toLevel: end },
    market: marketView(planned.market),
    budgetCopper,
    spentCopper: list.chosen.cost,
    totalValue: r1(list.chosen.value),
    totalGain: r1(list.chosen.picks.reduce((sum, { option }) => sum + option.gain, 0)),
    picks,
    items,
    frontier: list.frontier.map((point) => ({ costCopper: point.cost, value: r1(point.value), itemIds: point.picks.flatMap(({ option }) => option.entries.map((entry) => entry.item.itemId)) })),
    bestPerGold,
    notes: notes.slice(0, 6),
    caveats: [...PLANNER_CAVEATS],
    provenance: "estimated",
  };
}

// ---- Adding a chosen list to the wishlist ----------------------------------------

// A separate, explicit write: puts chosen items on the character's
// wishlist through the wishlist service (wishlist:write; ownership checked
// there). Never called by the planner itself.
export function addUpgradesToWishlist(ctx, { characterId, itemIds, priority = "normal", note } = {}) {
  requireScope(ctx, SCOPES.wishlistWrite);
  const ids = Array.isArray(itemIds) ? [...new Set(itemIds.map(Number))] : [];
  if (!ids.length || ids.length > MAX_WISHLIST_BATCH || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw invalidInput(`itemIds must be 1 to ${MAX_WISHLIST_BATCH} item ids`);
  }
  if (!["high", "normal", "low"].includes(priority)) throw invalidInput("priority must be high, normal or low");
  const text = note === undefined || note === null ? `Upgrade planner (${WEIGHTS_VERSION.replace("upgrade-weights/", "weights ")})` : String(note);
  const results = [];
  let revision = null;
  for (const itemId of ids) {
    try {
      const result = updateWishlist(ctx, { characterId, action: "add", itemId, priority, note: text.slice(0, 140) });
      results.push({ itemId, status: result.status });
      revision = result.revision;
    } catch (error) {
      // The character's ownership and the scope fail the whole call.
      if (!(error instanceof ServiceError) || error.code === "not_found" || error.code === "insufficient_scope") throw error;
      results.push({ itemId, status: error.code });
    }
  }
  return { characterId, results, revision };
}
