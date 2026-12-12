import assert from "node:assert/strict";
import test from "node:test";

import { seedDevelopmentCharacters } from "../scripts/seedDevelopmentCharacters.js";
import { createActorContext } from "../src/CombatLab/services/context.js";
import { addUpgradesToWishlist, findUpgrades, optimizeShoppingList } from "../src/CombatLab/services/upgradeService.js";
import { itemFromDefinition, itemFromEquipped, usableFrom } from "../src/CombatLab/upgrades/itemModel.js";
import { optimizeBudget, pruneDominated } from "../src/CombatLab/upgrades/optimizer.js";
import { chooseSources, eligibleCandidates, lifetimeOf, scoreCandidates, scoreHands, shoppingList } from "../src/CombatLab/upgrades/planner.js";
import { auctionSourcesInDatabase } from "../src/CombatLab/upgrades/sources.js";
import { WEIGHTS_VERSION, buildModel, characterTotals, itemVector, validateCustomWeights } from "../src/CombatLab/upgrades/weights.js";
import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { recordMarketSnapshotInDatabase } from "../src/Market/marketRepository.js";
import { runTool } from "../src/Mcp/server.js";
import { TOOLS } from "../src/Mcp/tools.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

// The upgrade planner: candidate filters, source labels, the weight model,
// useful lifetime, the knapsack optimizer and its frontier, ownership, the
// MCP tools' schemas and a performance bound.

const NOW = Math.floor(Date.now() / 1000);
const MARKET = { marketKey: "game:us:normal:alliance", kind: "client_house", region: "us", realm: "Normal", faction: "alliance", name: "Normal Alliance (in-game)" };
const app = (run) => withHttpApp(run, { env: { NODE_ENV: "test" } });

let nextId = 900000;
function def(fields) {
  nextId += 1;
  return itemFromDefinition({ itemId: nextId, name: `Item ${nextId}`, quality: 2, itemLevel: 30, requiredLevel: 25, allowableClass: -1, stats: [], armor: 0, ...fields });
}
const plate = (fields = {}) => def({ classId: 4, subclassId: 4, inventoryType: 5, ...fields });
const cloth = (fields = {}) => def({ classId: 4, subclassId: 1, inventoryType: 5, ...fields });
const ring = (fields = {}) => def({ classId: 4, subclassId: 0, inventoryType: 11, ...fields });
const sword1h = (fields = {}) => def({ classId: 2, subclassId: 7, inventoryType: 13, minDamage: 20, maxDamage: 40, delay: 2400, ...fields });
const greatsword = (fields = {}) => def({ classId: 2, subclassId: 8, inventoryType: 17, minDamage: 60, maxDamage: 90, delay: 3400, ...fields });
const wand = (fields = {}) => def({ classId: 2, subclassId: 19, inventoryType: 26, minDamage: 20, maxDamage: 30, delay: 1500, ...fields });

const warriorTotals = characterTotals({ resources: { health: { max: 3000 } }, defense: { armor: { effective: 3000 }, dodge: 6, parry: 5, block: 5, shieldBlock: 40 } },
  { level: 60, cls: "warrior", hasShield: true });
const customModel = (weights) => buildModel({ className: "Warrior", level: 30, objective: "custom", customWeights: weights, totals: warriorTotals, baseVector: {} });
const auction = (priceCopper, extra = {}) => ({ kind: "auction", priceCopper, ageSeconds: 600, seenAgo: "seen 10 min ago", stale: false, confidence: "medium",
  provenance: "observed", where: null, caveats: [], ...extra });

test("candidate filters: class mask, proficiency, level window, dual wield", () => {
  const rogueOnly = plate({ allowableClass: 8, requiredLevel: 30 });
  const mail = def({ classId: 4, subclassId: 3, inventoryType: 5, requiredLevel: 30 });
  const plateAt36 = plate({ requiredLevel: 36 });
  const robe = cloth({ requiredLevel: 31 });
  const tooHigh = plate({ requiredLevel: 41 });
  const tooLow = plate({ requiredLevel: 15 });
  const aWand = wand({ requiredLevel: 30 });
  const pool = [rogueOnly, mail, plateAt36, robe, tooHigh, tooLow, aWand];

  const warrior = eligibleCandidates(pool, { classKey: "warrior", level: 30, horizonLevels: 10 });
  const ids = (result) => result.candidates.map((candidate) => candidate.item.itemId).sort();
  assert.deepEqual(ids(warrior), [mail, plateAt36, robe].map((item) => item.itemId).sort(), "class mask, wands, the level window");
  const plateEntry = warrior.candidates.find((candidate) => candidate.item.itemId === plateAt36.itemId);
  assert.equal(plateEntry.usableAt, 40, "warriors train plate at 40");
  assert.equal(plateEntry.proficiencyGate, true);
  assert.equal(eligibleCandidates(pool, { classKey: "warrior", level: 30, horizonLevels: 5 }).candidates.some((c) => c.item.itemId === plateAt36.itemId), false,
    "plate is out of a 5-level horizon at 30");
  assert.deepEqual(ids(eligibleCandidates(pool, { classKey: "mage", level: 30, horizonLevels: 10 })), [robe, aWand].map((item) => item.itemId).sort());
  assert.equal(usableFrom({ ...rogueOnly, subclassId: 2 }, { classKey: "rogue" }), 30);

  const blade = sword1h({ requiredLevel: 15 });
  const offHandOnly = def({ classId: 2, subclassId: 7, inventoryType: 22, requiredLevel: 15, minDamage: 10, maxDamage: 20, delay: 1800 });
  const young = eligibleCandidates([blade, offHandOnly], { classKey: "warrior", level: 15, horizonLevels: 2 });
  assert.deepEqual(young.candidates.map((c) => c.places.map((place) => place.hand)), [["mainHand"]], "no dual wield before 20");
  const grown = eligibleCandidates([blade, offHandOnly], { classKey: "warrior", level: 20, horizonLevels: 2 });
  assert.deepEqual(grown.candidates.map((c) => c.places.map((place) => place.hand)), [["mainHand", "offHand"], ["offHand"]]);
  assert.equal(eligibleCandidates([blade], { classKey: "paladin", level: 20, horizonLevels: 2 }).candidates[0].places.length, 1, "paladins never dual wield");

  const random = def({ classId: 4, subclassId: 3, inventoryType: 5, requiredLevel: 30, randomStats: true });
  assert.equal(eligibleCandidates([random], { classKey: "warrior", level: 30, horizonLevels: 2 }).skipped.randomSuffix, 1);
});

test("two-handers replace main and off hand; worn rings are never offered again", () => {
  const model = customModel({ str: 1, "mh.dps": 10, "oh.dps": 5 });
  const mainHand = sword1h({ stats: [[4, 3]] });
  const offHand = sword1h({ stats: [[4, 2]] });
  const twoHander = greatsword({ requiredLevel: 30, stats: [[4, 10]] });
  const wornRing = ring({ stats: [[4, 1]] });
  const sameRing = { ...wornRing };
  const betterRing = ring({ stats: [[4, 6]], requiredLevel: 30 });
  const equipped = { mainHand, offHand, finger1: wornRing, finger2: ring({ stats: [[4, 4]] }) };
  const { candidates, end } = eligibleCandidates([twoHander, sameRing, betterRing], { classKey: "warrior", level: 30, horizonLevels: 0 });
  const sourcesById = new Map(candidates.map((c) => [c.item.itemId, [auction(1000)]]));
  const entries = scoreCandidates({ candidates, equipped, model, sourcesById, kinds: ["auction"], level: 30, end });

  const great = entries.find((entry) => entry.item.itemId === twoHander.itemId);
  const expected = 10 + 10 * twoHander.weapon.dps - (3 + 10 * mainHand.weapon.dps) - (2 + 5 * offHand.weapon.dps);
  assert.ok(Math.abs(great.gain - expected) < 1e-9, `${great.gain} vs ${expected}`);
  assert.equal(great.placement.twoHand, true);
  assert.deepEqual(great.placement.replaces.map((item) => item.itemId), [mainHand.itemId, offHand.itemId]);
  assert.ok(great.caveats.includes("two_hand_replaces_off_hand"));

  assert.equal(entries.some((entry) => entry.item.itemId === wornRing.itemId), false, "a worn ring is not an upgrade to itself");
  const better = entries.find((entry) => entry.item.itemId === betterRing.itemId);
  assert.equal(better.gain, 5, "replaces the weaker worn ring");
  assert.deepEqual(better.placement.replacedSlots, ["finger1"]);
});

test("optimizer pairs never use the same item twice and couple the two hands", () => {
  const model = customModel({ str: 1, "mh.dps": 1, "oh.dps": 1 });
  const rings = [ring({ stats: [[4, 9]] }), ring({ stats: [[4, 8]] }), ring({ stats: [[4, 7]] })];
  const blade = sword1h({ stats: [[4, 20]] });
  const second = sword1h({ stats: [[4, 15]] });
  const twoHander = greatsword({ stats: [[4, 5]] });
  const pool = [...rings, blade, second, twoHander];
  const { candidates, end } = eligibleCandidates(pool, { classKey: "warrior", level: 30, horizonLevels: 0 });
  const sourcesById = new Map(candidates.map((c) => [c.item.itemId, [auction(10_000)]]));
  const input = { candidates, equipped: {}, model, sourcesById, kinds: ["auction"], level: 30, end };
  const list = shoppingList({ entries: scoreCandidates(input), hands: scoreHands(input), equipped: {}, model, budgetCopper: 1_000_000, includeFree: false });
  const ids = list.chosen.picks.flatMap(({ option }) => option.entries.map((entry) => entry.item.itemId));
  assert.equal(new Set(ids).size, ids.length, "no item twice");
  const fingers = list.chosen.picks.find((pick) => pick.group === "finger");
  assert.deepEqual(fingers.option.entries.map((entry) => entry.item.itemId).sort(), [rings[0].itemId, rings[1].itemId].sort(), "the two best rings");
  const weapons = list.chosen.picks.filter((pick) => pick.group === "weapon");
  assert.equal(weapons.length, 1, "one choice for both hands");
  // Dual wielding both blades beats the two-hander or either blade alone.
  const pair = 20 + blade.weapon.dps + 15 + second.weapon.dps;
  assert.ok(pair > 5 + twoHander.weapon.dps);
  assert.deepEqual(weapons[0].option.entries.map((entry) => entry.item.itemId), [blade.itemId, second.itemId]);
  assert.ok(Math.abs(weapons[0].option.value - pair) < 1e-9);
  // With room for one purchase only, the best single weapon is bought.
  const one = shoppingList({ entries: scoreCandidates(input), hands: scoreHands(input), equipped: {}, model, budgetCopper: 10_000, includeFree: false });
  assert.equal(one.chosen.picks.length, 1);
  assert.equal(one.chosen.cost, 10_000);
});

test("source labels: fresh, stale and typical prices; ranking and maxPrice", () => app(async () => {
  withGuildTransaction((db) => {
    recordMarketSnapshotInDatabase(db, { market: MARKET, sourceType: "addon_scan", sourceId: "fresh", coverage: "items", scope: "", observedAt: NOW - 3 * 3600, now: NOW,
      items: [{ itemKey: "i:12590", itemId: 12590, minUnitBuyout: 2_500_000, typicalUnitBuyout: 2_600_000, maxUnitBuyout: 2_800_000, minUnitBid: null, quantity: 1, listings: 1, bidOnlyListings: 0 }] });
    recordMarketSnapshotInDatabase(db, { market: MARKET, sourceType: "addon_scan", sourceId: "stale", coverage: "items", scope: "", observedAt: NOW - 3 * 86400, now: NOW,
      items: [{ itemKey: "i:13340", itemId: 13340, minUnitBuyout: 900_000, typicalUnitBuyout: 950_000, maxUnitBuyout: 990_000, minUnitBid: null, quantity: 1, listings: 1, bidOnlyListings: 0 }] });
    recordMarketSnapshotInDatabase(db, { market: MARKET, sourceType: "addon_scan", sourceId: "gone", coverage: "items", scope: "", observedAt: NOW - 3600, now: NOW,
      items: [{ itemKey: "i:11815", itemId: 11815, minUnitBuyout: 0, typicalUnitBuyout: 0, maxUnitBuyout: 0, minUnitBid: null, quantity: 0, listings: 0, bidOnlyListings: 0 }] });
    db.prepare("UPDATE market_summaries SET reference_price = 1234567, reference_days = 9 WHERE item_key IN ('i:11815', 'i:13340')").run();
  });
  const sources = withGuildDatabase((db) => auctionSourcesInDatabase(db, { marketKey: MARKET.marketKey, itemIds: [12590, 13340, 11815, 4242], now: NOW }));
  const [fresh] = sources.get(12590);
  assert.equal(fresh.kind, "auction");
  assert.equal(fresh.priceCopper, 2_500_000, "costToBuy at quantity 1");
  assert.equal(fresh.seenAgo, "seen 3 h ago");
  assert.equal(fresh.stale, false);
  assert.ok(!fresh.caveats.includes("stale_price") && fresh.caveats.includes("listing_may_be_gone"), "never guaranteed available");

  const stale = sources.get(13340);
  assert.deepEqual(stale.map((source) => source.kind), ["auction", "auction_typical"], "a stale listing and the typical price");
  assert.equal(stale[0].confidence, "low");
  assert.ok(stale[0].caveats.includes("stale_price"));
  assert.equal(stale[0].seenAgo, "seen 3 days ago");
  const [typical] = sources.get(11815);
  assert.equal(typical.kind, "auction_typical");
  assert.equal(typical.priceCopper, 1_234_567);
  assert.equal(typical.confidence, "medium");
  assert.ok(typical.caveats.includes("typical_price_not_listed_now"));
  assert.equal(sources.has(4242), false, "never seen: no auction source");

  // A fresh listing first; the typical price before a stale listing; quests
  // before drops; gold over maxPrice dropped.
  const drop = { kind: "dungeon", priceCopper: null, caveats: [] };
  const quest = { kind: "quest", priceCopper: null, caveats: [] };
  assert.deepEqual(chooseSources([drop, ...stale, quest], { kinds: ["auction", "dungeon", "quest"], maxPrice: null }).map((s) => s.kind), ["quest", "dungeon", "auction_typical", "auction"]);
  assert.deepEqual(chooseSources([drop, fresh], { kinds: ["auction", "dungeon"], maxPrice: null }).map((s) => s.kind), ["auction", "dungeon"]);
  assert.deepEqual(chooseSources([drop, fresh], { kinds: ["auction", "dungeon"], maxPrice: 1000 }).map((s) => s.kind), ["dungeon"]);
  assert.deepEqual(chooseSources([drop, fresh], { kinds: ["auction"], maxPrice: null }).map((s) => s.kind), ["auction"]);
}));

test("weight model golden values for a level-60 Warrior", () => {
  const armor = itemFromDefinition({ itemId: 1, name: "a", classId: 4, subclassId: 4, inventoryType: 1, requiredLevel: 55, stats: [[4, 10], [7, 5], [32, 14]], armor: 100 });
  const sword = itemFromDefinition({ itemId: 2, name: "s", classId: 2, subclassId: 7, inventoryType: 13, requiredLevel: 55, stats: [[4, 4]], minDamage: 50, maxDamage: 100, delay: 2600 });
  const guard = itemFromDefinition({ itemId: 3, name: "t", classId: 4, subclassId: 4, inventoryType: 1, requiredLevel: 55, stats: [[7, 10], [12, 10]], armor: 100 });
  const baseVector = { str: 100, sta: 100, "mh.dps": 40, "mh.swing": 100, armor: 3000 };
  const golden = {
    dps: ["warrior.fury", 43.4, 516.846154, 1.5, 925],
    leveling: ["warrior.leveling", 45.6, 543.096154, 9, 1085],
    threat: ["warrior.threat", 38.8, 371.461538, 5, 750],
    tank_ehp: ["tank.ehp", 127.348066, 0, 203.697408, 4529.961751],
    damage_taken: ["tank.damage_taken", 11.172761, 0.016181, 25.511793, null],
    balanced: ["balanced.warrior.fury", 37.515656, 279.376299, 23.294158, 1000],
  };
  for (const [objective, [id, armorGain, swordGain, guardGain, baseline]] of Object.entries(golden)) {
    const model = buildModel({ className: "Warrior", spec: "Fury", level: 60, objective, totals: warriorTotals, baseVector });
    assert.equal(model.id, id);
    assert.ok(Math.abs(model.gain(itemVector(armor, "armor")) - armorGain) < 1e-5, `${objective} armor ${model.gain(itemVector(armor, "armor"))}`);
    assert.ok(Math.abs(model.gain(itemVector(sword, "mainHand")) - swordGain) < 1e-5, `${objective} sword ${model.gain(itemVector(sword, "mainHand"))}`);
    assert.ok(Math.abs(model.gain(itemVector(guard, "armor")) - guardGain) < 1e-5, `${objective} guard ${model.gain(itemVector(guard, "armor"))}`);
    if (baseline === null) assert.equal(model.baseline, null);
    else assert.ok(Math.abs(model.baseline - baseline) < 1e-5, `${objective} baseline`);
  }
  assert.match(WEIGHTS_VERSION, /^upgrade-weights\/\d{4}-\d{2}-\d{2}\.\d+$/);
  // Arms values the average weapon hit more (instant attacks).
  const arms = buildModel({ className: "Warrior", spec: "Arms", level: 60, objective: "dps", totals: warriorTotals, baseVector });
  assert.ok(arms.gain(itemVector(sword, "mainHand")) > 516.85);
  // Other classes: generic weights, lower confidence.
  const rogue = buildModel({ className: "Rogue", level: 60, objective: "dps", totals: warriorTotals, baseVector });
  assert.equal(rogue.confidence, "low");
  assert.ok(rogue.caveats.includes("generic_class_weights"));
  // Custom weights are bounded.
  assert.ok(validateCustomWeights({ str: 101 }).error);
  assert.ok(validateCustomWeights({ "__proto__": 1 }).error || validateCustomWeights(JSON.parse("{\"__proto__\": 1}")).error);
  assert.deepEqual(validateCustomWeights({ str: 2, sta: 0 }).weights, { str: 2 });
});

test("an equipped item without a definition is read from its tooltip, effects flagged", () => {
  const worn = itemFromEquipped({ slotId: 16, itemId: 777777, name: "Proc Blade", equipLocation: "INVTYPE_2HWEAPON", enchantId: 1900,
    stats: { ITEM_MOD_STRENGTH_SHORT: 10, ITEM_MOD_DAMAGE_PER_SECOND_SHORT: 40 },
    tooltip: { lines: [{ left: "100 - 200 Damage", right: "Speed 3.75" }, { left: "Equip: +20 Attack Power." }, { left: "Equip: Improves your chance to hit by 1%." },
      { left: "Chance on hit: Steals 50 life." }] } }, new Map());
  assert.equal(worn.basis, "observed");
  assert.deepEqual(worn.stats, { str: 10, ap: 20, hit: 10 });
  assert.equal(worn.inventoryType, 17);
  assert.ok(Math.abs(worn.weapon.dps - 40) < 1e-9);
  assert.deepEqual(worn.effects, ["proc_effect"]);
  assert.equal(worn.enchanted, true);
});

test("useful lifetime: until a better, no more expensive item is usable, within the horizon", () => {
  const a = { usableAt: 30, gain: 10, cost: 100 };
  const cheaperBetter = { usableAt: 33, gain: 20, cost: 50 };
  const pricierBetter = { usableAt: 32, gain: 30, cost: 500 };
  const worse = { usableAt: 31, gain: 5, cost: 0 };
  const rivals = [a, cheaperBetter, pricierBetter, worse];
  assert.deepEqual(lifetimeOf(a, rivals, { level: 30, end: 35 }), { lifetimeLevels: 3, factor: 0.5, replacedAt: 33 });
  assert.deepEqual(lifetimeOf(cheaperBetter, rivals, { level: 30, end: 35 }), { lifetimeLevels: 3, factor: 0.5, replacedAt: null });
  assert.deepEqual(lifetimeOf(pricierBetter, rivals, { level: 30, end: 35 }), { lifetimeLevels: 4, factor: 4 / 6, replacedAt: null });
  assert.deepEqual(lifetimeOf(a, rivals, { level: 60, end: 60 }), { lifetimeLevels: null, factor: 1, replacedAt: null });
});

// Seeded random cases: the bucketed DP matches brute force.
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bruteForce(groups, budget) {
  let best = 0;
  const walk = (index, cost, value) => {
    if (cost > budget) return;
    if (index === groups.length) { best = Math.max(best, value); return; }
    walk(index + 1, cost, value);
    for (const option of groups[index].options) walk(index + 1, cost + option.cost, value + option.value);
  };
  walk(0, 0, 0);
  return best;
}

test("knapsack: optimal against brute force on seeded random cases; frontier monotonic", () => {
  const rand = random(20261211);
  for (let round = 0; round < 300; round += 1) {
    const groups = Array.from({ length: 2 + Math.floor(rand() * 4) }, (_, g) => ({
      key: `g${g}`,
      options: Array.from({ length: 1 + Math.floor(rand() * 4) }, (_, o) => ({ key: `g${g}o${o}`, cost: 100 * Math.floor(rand() * 50), value: Math.round(rand() * 1000) / 10 })),
    }));
    const budget = 100 * Math.floor(rand() * 120);
    const result = optimizeBudget(groups, budget, { bucketCopper: 100 });
    const expected = bruteForce(groups, budget);
    assert.ok(Math.abs(result.chosen.value - expected) < 1e-6, `round ${round}: ${result.chosen.value} vs ${expected}`);
    assert.ok(result.chosen.cost <= budget);
    assert.ok(new Set(result.chosen.picks.map((pick) => pick.group)).size === result.chosen.picks.length, "one choice per group");

    const frontier = result.frontier;
    assert.ok(frontier.length <= 8);
    for (let i = 1; i < frontier.length; i += 1) {
      assert.ok(frontier[i].cost > frontier[i - 1].cost, "cost rises");
      assert.ok(frontier[i].value > frontier[i - 1].value, "value rises");
    }
    if (expected > 0) assert.ok(Math.abs(frontier.at(-1).value - result.chosen.value) < 1e-6, "the frontier ends at the best set");

    // Costs that are not whole silver round up: still feasible, never better than optimal.
    const odd = groups.map((group) => ({ ...group, options: group.options.map((option) => ({ ...option, cost: option.cost + Math.floor(rand() * 99) })) }));
    const rounded = optimizeBudget(odd, budget, { bucketCopper: 100 });
    assert.ok(rounded.chosen.cost <= budget);
    assert.ok(rounded.chosen.value <= bruteForce(odd, budget) + 1e-6);
  }
  assert.deepEqual(pruneDominated([{ key: "a", cost: 5, value: 1 }, { key: "b", cost: 3, value: 2 }, { key: "c", cost: 9, value: 4 }]).map((o) => o.key), ["b", "c"]);
  // Big budgets are bounded to MAX_BUCKETS buckets.
  const big = optimizeBudget([{ key: "g", options: [{ key: "x", cost: 5_000_000, value: 3 }] }], 1_000_000_000);
  assert.ok(big.buckets <= 4000 && big.chosen.value === 3);
});

test("performance: a 4,000-item pool is planned in well under 300 ms", () => {
  const rand = random(7);
  const shapes = [[4, 4, 1], [4, 4, 5], [4, 4, 7], [4, 3, 10], [4, 2, 8], [4, 0, 11], [4, 0, 12], [4, 1, 16], [4, 0, 2], [4, 4, 3], [4, 4, 9], [4, 4, 6], [4, 6, 14],
    [2, 7, 13], [2, 8, 17], [2, 4, 21], [2, 3, 26]];
  const pool = Array.from({ length: 4000 }, (_, index) => {
    const [classId, subclassId, inventoryType] = shapes[index % shapes.length];
    const weapon = classId === 2 ? { minDamage: 10 + Math.floor(rand() * 60), maxDamage: 80 + Math.floor(rand() * 80), delay: 1500 + Math.floor(rand() * 2000) } : {};
    return def({ classId, subclassId, inventoryType, requiredLevel: 40 + Math.floor(rand() * 15), armor: Math.floor(rand() * 400), ...weapon,
      stats: [[4, Math.floor(rand() * 20)], [7, Math.floor(rand() * 20)], [32, Math.floor(rand() * 14)]] });
  });
  const model = buildModel({ className: "Warrior", spec: "Fury", level: 48, objective: "leveling", totals: warriorTotals, baseVector: { str: 50 } });
  const run = () => {
    const started = performance.now();
    const { candidates, end } = eligibleCandidates(pool, { classKey: "warrior", level: 48, horizonLevels: 5 });
    const sourcesById = new Map(candidates.map((c, index) => [c.item.itemId, [auction(1000 + (index % 97) * 2500)]]));
    const input = { candidates, equipped: {}, model, sourcesById, kinds: ["auction"], level: 48, end };
    const entries = scoreCandidates(input);
    const list = shoppingList({ entries, hands: scoreHands(input), equipped: {}, model, budgetCopper: 2_000_000, includeFree: false });
    return { elapsed: performance.now() - started, candidates, list };
  };
  // Cold (first) and warm runs; the bound holds for the cold one too unless
  // the machine is busy, so the faster of two is what is asserted.
  const first = run();
  const second = run();
  assert.ok(first.candidates.length > 2000, `${first.candidates.length} candidates`);
  assert.ok(first.list.chosen.picks.length > 5);
  assert.deepEqual(second.list.chosen.picks.map((pick) => pick.option.key), first.list.chosen.picks.map((pick) => pick.option.key), "deterministic");
  const elapsed = Math.min(first.elapsed, second.elapsed);
  assert.ok(elapsed < 300, `${Math.round(first.elapsed)} ms cold, ${Math.round(second.elapsed)} ms warm`);
});

function ownerOf(characterId) {
  return withGuildDatabase((db) => db.prepare("SELECT member_id FROM characters WHERE id = ?").get(characterId)).member_id;
}

test("services: ownership, sources, shopping list, wishlist hand-off and REST", () => app(async ({ request }) => {
  await seedDevelopmentCharacters({ logger: { log() {} } });
  const characterId = "guildweaver-id:character-dev-ironhide";
  const owner = ownerOf(characterId);
  const ctx = createActorContext({ memberId: owner, via: "pat", scopes: ["read"] });
  const stranger = createActorContext({ memberId: "e2e-member", via: "pat", scopes: ["read", "wishlist:write"] });

  assert.throws(() => findUpgrades(stranger, { characterId }), { code: "not_found", message: "character not found" });
  assert.throws(() => optimizeShoppingList(stranger, { characterId, budgetCopper: 1 }), { code: "not_found" });
  assert.throws(() => findUpgrades(ctx, { characterId, horizonLevels: 11 }), { code: "invalid_input" });
  assert.throws(() => findUpgrades(ctx, { characterId, sources: ["mail"] }), { code: "invalid_input" });
  assert.throws(() => optimizeShoppingList(ctx, { characterId }), { code: "invalid_input" });

  const drops = findUpgrades(ctx, { characterId, sources: ["dungeon"], limit: 5 });
  assert.equal(drops.model.weightsVersion, WEIGHTS_VERSION);
  assert.equal(drops.provenance, "estimated");
  assert.ok(drops.items.length > 0);
  assert.ok(drops.items.every((item) => item.source.kind === "dungeon" && item.source.priceCopper === null && item.gain > 0 && item.value > 0));
  assert.ok(drops.items.every((item, index) => index === 0 || drops.items[index - 1].value >= item.value), "best value first");
  assert.deepEqual(findUpgrades(ctx, { characterId, sources: ["dungeon"], limit: 5 }), drops, "deterministic");

  // Price three of those on the character's auction house.
  const priced = drops.items.slice(0, 3).map((item) => item.itemId);
  withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, { market: MARKET, sourceType: "addon_scan", sourceId: "planner", coverage: "items", scope: "",
    observedAt: NOW - 1800, now: NOW, items: priced.map((itemId, index) => ({ itemKey: `i:${itemId}`, itemId, minUnitBuyout: 100_000 * (index + 1),
      typicalUnitBuyout: 110_000 * (index + 1), maxUnitBuyout: 120_000 * (index + 1), minUnitBid: null, quantity: 1, listings: 1, bidOnlyListings: 0 })) }));
  const listed = findUpgrades(ctx, { characterId, sources: ["auction"], marketKey: MARKET.marketKey });
  assert.equal(listed.market.marketKey, MARKET.marketKey);
  assert.deepEqual(listed.items.map((item) => item.itemId).sort(), [...priced].sort());
  assert.ok(listed.items.every((item) => item.source.kind === "auction" && item.source.seenAgo === "seen 30 min ago" && item.source.provenance === "observed"));
  assert.equal(findUpgrades(ctx, { characterId, sources: ["auction"], marketKey: MARKET.marketKey, maxPrice: 150_000 }).items.length, 1);

  const plan = optimizeShoppingList(ctx, { characterId, budgetCopper: 350_000, marketKey: MARKET.marketKey });
  assert.ok(plan.spentCopper <= 350_000 && plan.spentCopper > 0);
  assert.ok(plan.items.every((item) => priced.includes(item.itemId)));
  assert.ok(plan.frontier.length >= 1 && plan.frontier.length <= 8);
  assert.equal(plan.frontier.at(-1).value, plan.totalValue);
  assert.ok(plan.bestPerGold.length >= 1 && plan.bestPerGold.every((entry) => entry.valuePerGold > 0));
  assert.equal(optimizeShoppingList(ctx, { characterId, budgetCopper: 0, marketKey: MARKET.marketKey }).items.length, 0);

  // Adding to the wishlist is separate and needs wishlist:write.
  assert.throws(() => addUpgradesToWishlist(ctx, { characterId, itemIds: priced }), { code: "insufficient_scope" });
  assert.throws(() => addUpgradesToWishlist(stranger, { characterId, itemIds: priced }), { code: "not_found" });
  const writer = createActorContext({ memberId: owner, via: "pat", scopes: ["read", "wishlist:write"] });
  const added = addUpgradesToWishlist(writer, { characterId, itemIds: priced.slice(0, 2) });
  assert.deepEqual(added.results.map((result) => result.status), ["created", "created"]);

  // REST (session): GET computes, POST computes with a body, others' characters are not found.
  const rest = await request(`/api/combat-lab/characters/${encodeURIComponent(characterId)}/upgrades?sources=auction&marketKey=${MARKET.marketKey}&limit=2`, { persona: owner });
  assert.equal(rest.status, 200, rest.text);
  assert.equal(rest.json.items.length, 2);
  const restPlan = await request(`/api/combat-lab/characters/${encodeURIComponent(characterId)}/shopping-list`, { persona: owner, method: "POST",
    body: { budgetCopper: 350_000, marketKey: MARKET.marketKey, weights: { str: 2, "mh.dps": 14 } } });
  assert.equal(restPlan.status, 200, restPlan.text);
  assert.equal(restPlan.json.model.objective, "custom");
  assert.equal((await request(`/api/combat-lab/characters/${encodeURIComponent(characterId)}/upgrades`, { persona: "member" })).status, 404);
  assert.equal((await request(`/api/combat-lab/characters/${encodeURIComponent(characterId)}/upgrades?horizonLevels=x`, { persona: owner })).status, 400);
  const restWish = await request(`/api/combat-lab/characters/${encodeURIComponent(characterId)}/shopping-list/wishlist`, { persona: owner, method: "POST",
    body: { itemIds: [priced[2]], priority: "high" } });
  assert.equal(restWish.status, 200, restWish.text);
  assert.equal(restWish.json.results[0].status, "created");
}));

test("MCP tools: find_upgrades and optimize_shopping_list conform to their schemas", () => app(async () => {
  await seedDevelopmentCharacters({ logger: { log() {} } });
  const characterId = "guildweaver-id:character-dev-gearlock";
  const ctx = createActorContext({ memberId: ownerOf(characterId), via: "pat", scopes: ["read"] });
  const conform = async (name, input) => {
    const tool = TOOLS.find((entry) => entry.name === name);
    assert.equal(tool.annotations.readOnlyHint, true);
    const result = await runTool(tool, ctx, input);
    assert.notEqual(result.isError, true, JSON.stringify(result).slice(0, 400));
    const parsed = tool.outputSchema.safeParse(result.structuredContent);
    assert.ok(parsed.success, `${name}: ${parsed.error?.message}`);
    assert.ok(tool.inputSchema.safeParse(input).success, `${name} input`);
    return result.structuredContent;
  };
  const found = await conform("find_upgrades", { characterId, limit: 50 });
  assert.ok(found.items.length > 0 && found.items.length <= 50);
  assert.equal(found.model.id, "warrior.leveling");
  assert.ok(found.items.some((item) => item.lifetimeLevels !== null && item.lifetimeLevels >= 1));
  const tank = await conform("find_upgrades", { characterId, objective: "tank_ehp", slots: ["chest", "finger"], sources: ["quest", "dungeon"], horizonLevels: 10 });
  assert.ok(tank.items.every((item) => ["chest", "finger"].includes(item.slot)));
  if (found.nextCursor) await conform("find_upgrades", { characterId, limit: 50, cursor: found.nextCursor });
  const plan = await conform("optimize_shopping_list", { characterId, budgetCopper: 50_000, includeDungeonDrops: true, includeQuests: true });
  assert.ok(plan.items.length > 0);
  await conform("optimize_shopping_list", { characterId, budgetCopper: 50_000, weights: { str: 2, sta: 1 } });
  const bad = await runTool(TOOLS.find((entry) => entry.name === "find_upgrades"), ctx, { characterId: "nope" });
  assert.equal(bad.isError, true);
}));
