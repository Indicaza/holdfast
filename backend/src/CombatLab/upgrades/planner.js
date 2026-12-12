// Upgrade planner: candidates, gains, useful lifetime and the shopping
// list, as pure functions over data the service gathered (no database).
// docs/combat-lab/UPGRADE_PLANNER.md describes the model.

import { GROUP_OF_SLOT, canDualWield, inventoryInfo, usableFrom } from "./itemModel.js";
import { pruneDominated, thinOptions, optimizeBudget } from "./optimizer.js";
import { addVectors, itemVector } from "./weights.js";

export const LEVEL_CAP = 60;
export const MAX_HORIZON = 10;
export const LOOKBACK_LEVELS = 10;
export const SOURCE_KINDS = Object.freeze(["auction", "dungeon", "quest"]);
const PAIR_SEED = 8; // singles per side that pairs are built from
const MAX_GROUP_OPTIONS = 40;

// The placements a candidate can take: the slot group it competes in and
// how it is held. Two-handers are "twoHand" (they empty the off hand).
export function placementsOf(item, { classKey, level }) {
  const info = inventoryInfo(item.inventoryType);
  if (!info) return [];
  if (info.group !== "weapon") return [{ group: info.group, hand: info.group === "ranged" ? "ranged" : null }];
  if (info.role === "twoHand") return [{ group: "weapon", hand: "twoHand" }];
  if (info.role === "mainHand") return [{ group: "weapon", hand: "mainHand" }];
  if (info.role === "offHand" || info.role === "shield" || info.role === "holdable") return [{ group: "weapon", hand: "offHand" }];
  // A one-hander: main hand, and the off hand when the character dual
  // wields at its current level.
  const places = [{ group: "weapon", hand: "mainHand" }];
  if (canDualWield(classKey, level)) places.push({ group: "weapon", hand: "offHand" });
  return places;
}

// Cheap filters first: slot, class mask, proficiency, level window,
// random-suffix items (their stats depend on the suffix) and items whose
// stats nobody knows. `pool`: itemModel items.
export function eligibleCandidates(pool, { classKey, level, horizonLevels, minRequiredLevel }) {
  const end = Math.min(LEVEL_CAP, level + horizonLevels);
  const floor = minRequiredLevel ?? Math.max(1, level - LOOKBACK_LEVELS);
  const skipped = { randomSuffix: 0, statsUnknown: 0 };
  const out = [];
  for (const item of pool) {
    if (!inventoryInfo(item.inventoryType) || !item.name) continue;
    if ((item.requiredLevel || 0) > end || (item.requiredLevel || 0) < floor) continue;
    const usableAt = usableFrom(item, { classKey });
    if (usableAt === null || usableAt > end) continue;
    if (item.randomStats) { skipped.randomSuffix += 1; continue; }
    if (!item.statsKnown) { skipped.statsUnknown += 1; continue; }
    const places = placementsOf(item, { classKey, level });
    if (places.length) out.push({ item, usableAt, places, proficiencyGate: usableAt > Math.max(1, item.requiredLevel || 0) });
  }
  return { candidates: out, skipped, end };
}

const SOURCE_RANK = Object.freeze({ auction: 0, quest: 1, dungeon: 2, auction_typical: 3, auction_stale: 4 });
const kindRank = (source) => SOURCE_RANK[source.kind === "auction" && source.stale ? "auction_stale" : source.kind] ?? 9;

// The source shown first: a fresh listing, then a quest, a drop, a typical
// price, a stale listing. Gold sources over maxPrice are left out.
export function chooseSources(sources, { kinds, maxPrice }) {
  const allowed = sources.filter((source) => kinds.includes(source.kind === "auction_typical" ? "auction" : source.kind)
    && !(maxPrice !== null && source.priceCopper !== null && source.priceCopper > maxPrice));
  allowed.sort((a, b) => kindRank(a) - kindRank(b) || (a.priceCopper ?? 0) - (b.priceCopper ?? 0));
  return allowed;
}

const goldCost = (source) => (source && source.priceCopper !== null && source.priceCopper !== undefined ? source.priceCopper : 0);
const isGold = (source) => source && (source.kind === "auction" || source.kind === "auction_typical");

function equippedContext(equipped) {
  const mainHand = equipped.mainHand || null;
  const twoHanded = Boolean(mainHand && inventoryInfo(mainHand.inventoryType)?.role === "twoHand");
  return { mainHand, offHand: equipped.offHand || null, twoHanded };
}

function vectorOf(entries) {
  const vector = {};
  for (const [item, role] of entries) if (item) addVectors(vector, itemVector(item, role));
  return vector;
}

function deltaOf(added, removed) {
  return addVectors(vectorOf(added), vectorOf(removed), -1);
}

// One candidate in one placement against what is worn now: the gain and
// what it replaces. Off-hand candidates with a two-hander worn are left to
// the optimizer's pairs (alone they only remove the two-hander).
function placementGain(candidate, place, equipped, model) {
  const { item } = candidate;
  if (place.group === "finger" || place.group === "trinket") {
    const [a, b] = place.group === "finger" ? ["finger1", "finger2"] : ["trinket1", "trinket2"];
    if (equipped[a]?.itemId === item.itemId || equipped[b]?.itemId === item.itemId) return null;
    const options = [a, b].map((slot) => ({ slot, gain: model.gain(deltaOf([[item, "armor"]], [[equipped[slot], "armor"]])) }));
    const pick = options[1].gain > options[0].gain + 1e-9 ? options[1] : options[0];
    return { slot: place.group, gain: pick.gain, replaces: [equipped[pick.slot]].filter(Boolean), replacedSlots: [pick.slot] };
  }
  if (place.group === "weapon") {
    const worn = equippedContext(equipped);
    if (place.hand === "twoHand") {
      if (worn.mainHand?.itemId === item.itemId) return null;
      const gain = model.gain(deltaOf([[item, "twoHand"]], [[worn.mainHand, worn.twoHanded ? "twoHand" : "mainHand"], [worn.offHand, "offHand"]]));
      return { slot: "mainHand", gain, replaces: [worn.mainHand, worn.offHand].filter(Boolean), replacedSlots: ["mainHand", "offHand"], twoHand: true };
    }
    if (place.hand === "mainHand") {
      if (worn.mainHand?.itemId === item.itemId) return null;
      const gain = model.gain(deltaOf([[item, "mainHand"]], [[worn.mainHand, worn.twoHanded ? "twoHand" : "mainHand"]]));
      return { slot: "mainHand", gain, replaces: [worn.mainHand].filter(Boolean), replacedSlots: ["mainHand"] };
    }
    if (worn.twoHanded || worn.offHand?.itemId === item.itemId || worn.mainHand?.itemId === item.itemId) return null;
    const gain = model.gain(deltaOf([[item, "offHand"]], [[worn.offHand, "offHand"]]));
    return { slot: "offHand", gain, replaces: [worn.offHand].filter(Boolean), replacedSlots: ["offHand"] };
  }
  const slot = place.group;
  const current = equipped[slot] || null;
  if (current?.itemId === item.itemId) return null;
  const role = slot === "ranged" ? "ranged" : "armor";
  return { slot, gain: model.gain(deltaOf([[item, role]], [[current, role]])), replaces: [current].filter(Boolean), replacedSlots: [slot] };
}

// Levels an upgrade stays relevant: from when it is usable until a better
// candidate at no higher gold cost becomes usable in the same placement,
// within the horizon. At the level cap there are no levels to count.
export function lifetimeOf(entry, rivals, { level, end }) {
  if (level >= LEVEL_CAP) return { lifetimeLevels: null, factor: 1, replacedAt: null };
  const start = Math.max(level, entry.usableAt);
  let replacedAt = null;
  for (const rival of rivals) {
    if (rival === entry || rival.usableAt <= start || rival.usableAt > end) continue;
    if (rival.gain > entry.gain + 1e-9 && rival.cost <= entry.cost && (replacedAt === null || rival.usableAt < replacedAt)) replacedAt = rival.usableAt;
  }
  const last = replacedAt === null ? end : Math.min(end, replacedAt - 1);
  const lifetimeLevels = Math.max(1, last - start + 1);
  const span = Math.max(1, end - level + 1);
  return { lifetimeLevels, factor: Math.min(1, lifetimeLevels / span), replacedAt };
}

const r1 = (value) => Math.round(value * 10) / 10;
const r2 = (value) => Math.round(value * 100) / 100;

function itemCaveats(entry, { level }) {
  const { item, source, placement } = entry;
  const codes = [];
  if (entry.usableAt > level) codes.push(entry.proficiencyGate ? "proficiency_not_trained_yet" : "not_usable_yet");
  if (placement.twoHand && placement.replaces.length > 1) codes.push("two_hand_replaces_off_hand");
  if (item.itemSet) codes.push("set_bonus_unvalued");
  if (item.unknownStats?.length) codes.push("unvalued_stats");
  if (placement.replaces.some((worn) => worn.effects?.length)) codes.push("replaces_unvalued_effect");
  if (placement.replaces.some((worn) => worn.enchanted)) codes.push("replaces_enchanted_item");
  for (const code of source?.caveats || []) codes.push(code);
  if (item.hiddenInClient && source?.kind !== "auction") codes.push("not_in_forever_client_data");
  return [...new Set(codes)].slice(0, 8);
}

function withLifetimes(entries, { level, end }) {
  const byPlace = new Map();
  for (const entry of entries) {
    if (!byPlace.has(entry.placeKey)) byPlace.set(entry.placeKey, []);
    byPlace.get(entry.placeKey).push(entry);
  }
  for (const rivals of byPlace.values()) {
    for (const entry of rivals) {
      const life = lifetimeOf(entry, rivals, { level, end });
      entry.lifetimeLevels = life.lifetimeLevels;
      entry.lifetimeFactor = life.factor;
      entry.value = entry.gain * life.factor;
    }
  }
  entries.sort((a, b) => b.value - a.value || b.gain - a.gain || a.cost - b.cost || a.item.itemId - b.item.itemId);
  for (const entry of entries) entry.caveats = itemCaveats(entry, { level });
  return entries;
}

function attainable(candidate, { sourcesById, kinds, maxPrice }) {
  const sources = chooseSources(sourcesById.get(candidate.item.itemId) || [], { kinds, maxPrice });
  return sources.length ? sources : null;
}

function entryFor(candidate, placement, sources) {
  const source = sources[0];
  return { item: candidate.item, usableAt: candidate.usableAt, proficiencyGate: candidate.proficiencyGate, places: candidate.places, placement,
    gain: placement.gain, source, sources, cost: isGold(source) ? goldCost(source) : 0, placeKey: `${placement.slot}${placement.twoHand ? ":2h" : ""}` };
}

// Every attainable single upgrade, scored. `sourcesById`: itemId → source
// list (see upgradeService.js). Returns entries sorted by value.
export function scoreCandidates({ candidates, equipped, model, sourcesById, kinds, maxPrice = null, level, end, slots = null }) {
  const entries = [];
  for (const candidate of candidates) {
    const sources = attainable(candidate, { sourcesById, kinds, maxPrice });
    if (!sources) continue;
    let best = null;
    for (const place of candidate.places) {
      const placement = placementGain(candidate, place, equipped, model);
      if (!placement || !(placement.gain > 1e-6)) continue;
      if (slots && !slots.includes(placement.slot)) continue;
      if (!best || placement.gain > best.gain + 1e-9) best = placement;
    }
    if (best) entries.push(entryFor(candidate, best, sources));
  }
  return withLifetimes(entries, { level, end });
}

// Weapons for main hand + off hand pairs, scored per hand against an empty
// hand when a two-hander is worn (a pair then replaces the two-hander).
export function scoreHands({ candidates, equipped, model, sourcesById, kinds, maxPrice = null, level, end }) {
  const worn = equippedContext(equipped);
  const hands = { mainHand: [], offHand: [] };
  for (const candidate of candidates) {
    const sources = attainable(candidate, { sourcesById, kinds, maxPrice });
    if (!sources) continue;
    for (const hand of ["mainHand", "offHand"]) {
      if (!candidate.places.some((place) => place.group === "weapon" && place.hand === hand)) continue;
      const current = hand === "mainHand" ? (worn.twoHanded ? null : worn.mainHand) : (worn.twoHanded ? null : worn.offHand);
      if (current?.itemId === candidate.item.itemId) continue;
      const gain = model.gain(deltaOf([[candidate.item, hand]], [[current, hand]]));
      if (!(gain > 1e-6)) continue;
      hands[hand].push(entryFor(candidate, { slot: hand, gain, replaces: [current].filter(Boolean), replacedSlots: [hand] }, sources));
    }
  }
  return { mainHand: withLifetimes(hands.mainHand, { level, end }).slice(0, PAIR_SEED), offHand: withLifetimes(hands.offHand, { level, end }).slice(0, PAIR_SEED) };
}

// An entry as the services return it (compact; game text under data).
export function entryView(entry, model) {
  const { item, source } = entry;
  return {
    itemId: item.itemId,
    itemKey: `i:${item.itemId}`,
    slot: entry.placement.slot,
    hand: entry.placement.twoHand ? "twoHand" : entry.placement.slot === "mainHand" || entry.placement.slot === "offHand" ? entry.placement.slot : null,
    qualityId: item.qualityId ?? null,
    itemLevel: item.itemLevel ?? null,
    requiredLevel: item.requiredLevel ?? null,
    usableAt: entry.usableAt,
    replaces: entry.placement.replaces.map((worn) => worn.itemId).slice(0, 2),
    source: sourceView(source),
    alsoFrom: [...new Set(entry.sources.slice(1).map((other) => other.kind))].filter((kind) => kind !== source.kind).slice(0, 3),
    gain: r1(entry.gain),
    gainPct: model.baseline ? r1((entry.gain / model.baseline) * 100) : null,
    lifetimeLevels: entry.lifetimeLevels,
    lifetimeFactor: r2(entry.lifetimeFactor),
    value: r1(entry.value),
    caveats: entry.caveats,
    data: { name: String(item.name ?? "").slice(0, 120) },
  };
}

export function sourceView(source) {
  return {
    kind: source.kind,
    priceCopper: source.priceCopper ?? null,
    seenAgo: source.seenAgo ?? null,
    ageSeconds: source.ageSeconds ?? null,
    confidence: source.confidence ?? null,
    provenance: source.provenance,
    levelRange: source.levelRange ?? null,
    data: { where: source.where ? String(source.where).slice(0, 160) : null },
  };
}

// ---- Shopping list --------------------------------------------------------

function option(key, entries, value, gain) {
  return { key, entries, cost: entries.reduce((sum, entry) => sum + entry.cost, 0), value, gain };
}

const minFactor = (entries) => Math.min(...entries.map((entry) => entry.lifetimeFactor));

// The optimizer's groups from scored entries: one group per slot; rings,
// trinkets and the two hands as groups whose options include pairs (never
// the same item twice: unique-equipped is not in the item data).
export function buildGroups(entries, { equipped, model, hands = null }) {
  const groups = new Map();
  const push = (key, value) => {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(value);
  };
  const single = (entry) => option(`${entry.placeKey}|${entry.item.itemId}`, [entry], entry.value, entry.gain);
  for (const entry of entries) {
    const group = GROUP_OF_SLOT[entry.placement.slot] === "mainHand" || entry.placement.slot === "offHand" ? "weapon" : GROUP_OF_SLOT[entry.placement.slot] || entry.placement.slot;
    push(group, single(entry));
  }

  // Ring and trinket pairs replace both worn items.
  for (const [group, [a, b]] of [["finger", ["finger1", "finger2"]], ["trinket", ["trinket1", "trinket2"]]]) {
    const seeds = entries.filter((entry) => entry.placement.slot === group).slice(0, PAIR_SEED);
    for (let i = 0; i < seeds.length; i += 1) {
      for (let j = i + 1; j < seeds.length; j += 1) {
        const gain = model.gain(deltaOf([[seeds[i].item, "armor"], [seeds[j].item, "armor"]], [[equipped[a], "armor"], [equipped[b], "armor"]]));
        if (gain > 1e-6) push(group, option(`${group}|${seeds[i].item.itemId}+${seeds[j].item.itemId}`, [seeds[i], seeds[j]], gain * minFactor([seeds[i], seeds[j]]), gain));
      }
    }
  }

  // Main hand + off hand pairs, replacing what both hands hold now.
  const worn = equippedContext(equipped);
  for (const main of hands?.mainHand || []) {
    for (const off of hands?.offHand || []) {
      if (main.item.itemId === off.item.itemId) continue;
      const removed = [[worn.mainHand, worn.twoHanded ? "twoHand" : "mainHand"], [worn.offHand, "offHand"]];
      const gain = model.gain(deltaOf([[main.item, "mainHand"], [off.item, "offHand"]], removed));
      if (gain > 1e-6) push("weapon", option(`weapon|${main.item.itemId}+${off.item.itemId}`, [main, off], gain * minFactor([main, off]), gain));
    }
  }

  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, options]) => ({ key, options: thinOptions(pruneDominated(options), MAX_GROUP_OPTIONS) }));
}

export function shoppingList({ entries, hands = null, equipped, model, budgetCopper, includeFree }) {
  const fits = (entry) => (isGold(entry.source) ? entry.cost <= budgetCopper : includeFree);
  const buyableHands = hands ? { mainHand: hands.mainHand.filter(fits), offHand: hands.offHand.filter(fits) } : null;
  const groups = buildGroups(entries.filter(fits), { equipped, model, hands: buyableHands });
  const result = optimizeBudget(groups, budgetCopper);
  return { ...result, groups };
}
