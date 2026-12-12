// Upgrade planner: deterministic, versioned value models (ADR-001 D10, D11).
// A model turns a change of gear (the stats added minus the stats removed,
// as a vector) into one number, the gain, for one objective. Every number
// here is an estimate (provenance "estimated") and is stated in
// docs/combat-lab/UPGRADE_PLANNER.md; change WEIGHTS_VERSION with any of them.
//
// Units, per objective:
//   dps, threat, leveling, custom: "score" points, about one attack power
//     each (1 Strength = 2 attack power for a Warrior; 14 attack power = 1
//     weapon damage per second). Relative, never a DPS claim.
//   tank_ehp: effective health (health / (1 - armor reduction)).
//   damage_taken: per mille less damage taken from melee hits.
//   balanced: per mille of the current gear's dps score plus per mille of
//     its effective health, half each.

import { RATING_PER_PERCENT, classKey as toClassKey } from "./itemModel.js";

export const WEIGHTS_VERSION = "upgrade-weights/2026-12-11.1";
export const OBJECTIVES = Object.freeze(["dps", "tank_ehp", "damage_taken", "threat", "balanced", "leveling"]);

// The keys a vector (and a custom weight set) can use. Weapon keys are by
// the hand the weapon is in: dps is weapon damage per second, swing the
// average weapon hit (instant attacks deal weapon damage once per use).
export const VECTOR_KEYS = Object.freeze(["str", "agi", "sta", "int", "spi", "ap", "rangedAp", "hit", "crit", "defense", "dodge", "parry", "block",
  "blockValue", "armor", "health", "spellPower", "spellDamage", "healing", "mp5", "hp5", "resist", "mh.dps", "mh.swing", "oh.dps", "oh.swing", "ranged.dps"]);
export const MAX_CUSTOM_WEIGHT = 100;

// Warrior weights (score points per stat point). Instant attacks that deal
// weapon damage: about one every 6 s for Arms (Mortal Strike, Overpower,
// Slam), every 10 s for Fury (Whirlwind), every 8 s while leveling; so a
// point of average weapon hit is worth 14/6, 14/10 and 14/8 score.
const WARRIOR = Object.freeze({
  arms: { str: 2, agi: 1.1, ap: 1, crit: 1.6, hit: 1.8, sta: 0.1, armor: 0.005, "mh.dps": 14, "mh.swing": 14 / 6, "oh.dps": 7, "ranged.dps": 0.5 },
  fury: { str: 2, agi: 1.1, ap: 1, crit: 1.6, hit: 1.8, sta: 0.1, armor: 0.005, "mh.dps": 14, "mh.swing": 14 / 10, "oh.dps": 7, "oh.swing": 0.7, "ranged.dps": 0.5 },
  threat: { str: 2, ap: 1, hit: 2, crit: 1.2, agi: 0.6, sta: 0.2, armor: 0.01, defense: 0.2, "mh.dps": 10, "mh.swing": 1, "oh.dps": 3, "ranged.dps": 0.5 },
  leveling: { str: 2, agi: 1.1, ap: 1, crit: 1.4, hit: 1.4, sta: 0.6, spi: 0.1, armor: 0.03, "mh.dps": 14, "mh.swing": 14 / 8, "oh.dps": 7, "oh.swing": 0.5,
    "ranged.dps": 0.5 },
});

// Other classes: one generic damage profile each (lower confidence).
const GENERIC = Object.freeze({
  rogue: { agi: 2, str: 1, ap: 1, hit: 1.8, crit: 1.6, sta: 0.3, armor: 0.005, "mh.dps": 14, "mh.swing": 1, "oh.dps": 7, "ranged.dps": 0.5 },
  hunter: { agi: 2, ap: 0.3, rangedAp: 1, int: 0.3, hit: 1.8, crit: 1.6, sta: 0.3, armor: 0.005, "ranged.dps": 14, "mh.dps": 2, "oh.dps": 1 },
  paladin: { str: 2, agi: 0.8, int: 0.6, sta: 0.5, ap: 1, crit: 1.4, hit: 1.4, spellPower: 0.6, healing: 0.3, mp5: 1, armor: 0.01, "mh.dps": 14, "mh.swing": 1 },
  shaman: { str: 1.5, agi: 1, int: 0.8, sta: 0.5, ap: 1, crit: 1.4, hit: 1.4, spellPower: 0.8, healing: 0.3, mp5: 1, armor: 0.01, "mh.dps": 12, "mh.swing": 1 },
  druid: { str: 1.5, agi: 1, int: 0.8, spi: 0.4, sta: 0.5, ap: 0.8, crit: 1.2, hit: 1.2, spellPower: 0.8, healing: 0.4, mp5: 1, armor: 0.01, "mh.dps": 2 },
  mage: { int: 1, spi: 0.4, sta: 0.4, spellPower: 1.2, spellDamage: 0.6, crit: 0.6, hit: 0.8, mp5: 1, "ranged.dps": 5 },
  warlock: { int: 0.8, spi: 0.3, sta: 0.7, spellPower: 1.2, spellDamage: 0.6, crit: 0.5, hit: 0.8, mp5: 1, "ranged.dps": 5 },
  priest: { int: 1, spi: 0.8, sta: 0.5, spellPower: 1, healing: 0.8, mp5: 2, crit: 0.4, "ranged.dps": 5 },
});
const LEVELING_EXTRA = Object.freeze({ sta: 0.3, armor: 0.02 });

const HEALTH_PER_STAMINA = 10;
const ARMOR_PER_AGILITY = 2;
const AVOIDANCE_PER_DEFENSE = 0.04; // percent dodge, parry, block and miss per defense point
const AGILITY_PER_DODGE = 20;

const clean = (weights) => Object.freeze(Object.fromEntries(Object.entries(weights).filter(([, value]) => value)));

// A custom weight set: known keys, finite values in [0, MAX_CUSTOM_WEIGHT].
export function validateCustomWeights(weights) {
  if (weights === undefined || weights === null) return null;
  if (typeof weights !== "object" || Array.isArray(weights)) return { error: "weights must be an object of stat → weight" };
  const entries = Object.entries(weights);
  if (!entries.length || entries.length > VECTOR_KEYS.length) return { error: `weights needs 1 to ${VECTOR_KEYS.length} keys` };
  for (const [key, value] of entries) {
    if (!VECTOR_KEYS.includes(key)) return { error: `unknown weight key ${JSON.stringify(key.slice(0, 40))}; allowed: ${VECTOR_KEYS.join(", ")}` };
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_CUSTOM_WEIGHT) return { error: `weight ${key} must be a number from 0 to ${MAX_CUSTOM_WEIGHT}` };
  }
  return { weights: clean(weights) };
}

export const dot = (weights, vector) => {
  let sum = 0;
  for (const key in vector) if (weights[key]) sum += weights[key] * vector[key];
  return sum;
};

// An item's vector in one hand or slot: its stats plus weapon damage keyed
// by the hand (a two-hander and a main-hand weapon are both "mh"), and a
// shield marker for block.
export function itemVector(item, role) {
  if (!item) return {};
  const vector = { ...item.stats };
  const weapon = item.weapon;
  if (weapon) {
    if (role === "mainHand" || role === "twoHand") { vector["mh.dps"] = weapon.dps; vector["mh.swing"] = weapon.avgHit; }
    else if (role === "offHand") { vector["oh.dps"] = weapon.dps; vector["oh.swing"] = weapon.avgHit; }
    else if (role === "ranged") vector["ranged.dps"] = weapon.dps;
  }
  if (item.inventoryType === 14) vector.shield = 1;
  return vector;
}

export function addVectors(target, vector, sign = 1) {
  for (const key in vector) target[key] = (target[key] || 0) + sign * vector[key];
  return target;
}

function armorReduction(armor, level) {
  const constant = level < 60 ? 400 + 85 * level : 467.5 * level - 22167.5;
  const value = Math.max(0, armor);
  return Math.min(0.75, value / (value + constant));
}

// Character totals the non-linear models start from: the synced character
// sheet when it has them, otherwise level-based defaults (flagged).
export function characterTotals(stats, { level, cls, hasShield }) {
  const read = (...paths) => {
    for (const path of paths) {
      let value = stats;
      for (const key of path.split(".")) value = value && typeof value === "object" ? value[key] : undefined;
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (value && typeof value === "object") {
        for (const key of ["effective", "max", "total"]) if (typeof value[key] === "number" && Number.isFinite(value[key])) return value[key];
      }
    }
    return null;
  };
  const defaults = [];
  const pick = (value, fallback, name) => {
    if (value !== null && value > 0) return value;
    defaults.push(name);
    return fallback;
  };
  const canParry = ["warrior", "paladin", "rogue", "hunter", "shaman"].includes(cls);
  return {
    level,
    health: pick(read("resources.health.max", "health"), 60 + 15 * level, "health"),
    armor: pick(read("defense.armor", "armor"), 30 * level, "armor"),
    dodge: pick(read("defense.dodge", "dodge"), 5, "dodge"),
    parry: canParry ? pick(read("defense.parry", "parry"), 5, "parry") : 0,
    block: hasShield ? pick(read("defense.block", "block"), 5, "block") : 0,
    blockValue: hasShield ? pick(read("defense.shieldBlock", "shieldBlock"), 30, "blockValue") : 0,
    canParry,
    hasShield: Boolean(hasShield),
    defaults,
  };
}

function effectiveHealth(totals, delta) {
  const health = totals.health + HEALTH_PER_STAMINA * (delta.sta || 0) + (delta.health || 0);
  const armor = totals.armor + (delta.armor || 0) + ARMOR_PER_AGILITY * (delta.agi || 0);
  return Math.max(1, health) / (1 - armorReduction(armor, totals.level));
}

// Share of melee damage still taken (1 = all of it).
function damageTakenShare(totals, delta) {
  const defense = delta.defense || 0;
  const pct = (value) => Math.max(0, value) / 100;
  const shield = totals.hasShield ? 1 + (delta.shield || 0) > 0 : (delta.shield || 0) > 0;
  const miss = pct(5 + defense * AVOIDANCE_PER_DEFENSE);
  const dodge = pct(totals.dodge + (delta.dodge || 0) / RATING_PER_PERCENT.dodge + defense * AVOIDANCE_PER_DEFENSE + (delta.agi || 0) / AGILITY_PER_DODGE);
  const parry = totals.canParry ? pct(totals.parry + (delta.parry || 0) / RATING_PER_PERCENT.parry + defense * AVOIDANCE_PER_DEFENSE) : 0;
  const block = shield ? pct((totals.block || 5) + (delta.block || 0) / RATING_PER_PERCENT.block + defense * AVOIDANCE_PER_DEFENSE) : 0;
  const blockValue = shield ? (totals.blockValue || 30) + (delta.blockValue || 0) + (delta.str || 0) / 20 : 0;
  const typicalHit = 10 * totals.level + 20;
  const armor = totals.armor + (delta.armor || 0) + ARMOR_PER_AGILITY * (delta.agi || 0);
  const avoided = Math.min(0.95, miss + dodge + parry);
  return (1 - avoided) * (1 - armorReduction(armor, totals.level)) * (1 - Math.min(0.75, block) * Math.min(0.75, blockValue / typicalHit));
}

export function specKind(spec, mainHandIsTwoHand) {
  const text = String(spec ?? "").toLowerCase();
  if (/arms/.test(text)) return "arms";
  if (/fury/.test(text)) return "fury";
  if (/prot/.test(text)) return "protection";
  return mainHandIsTwoHand ? "arms" : "fury";
}

export function defaultObjective({ level, spec }) {
  const protection = /prot/i.test(String(spec ?? ""));
  if (level >= 60) return protection ? "tank_ehp" : "dps";
  return protection ? "balanced" : "leveling";
}

// The model for one character and objective. `baseVector`: the summed
// vectors of what the character wears now (for percentages and the
// balanced blend). Returns { id, objective, unit, confidence, gain(delta),
// baseline, caveats }.
export function buildModel({ className, spec, level, objective, customWeights = null, totals, baseVector, mainHandIsTwoHand = false }) {
  const cls = toClassKey(className);
  const caveats = [];
  const linear = (id, weights, confidence) => {
    const baseline = dot(weights, baseVector);
    return { id, objective, kind: "linear", unit: "score", confidence, weights, gain: (delta) => dot(weights, delta), baseline: baseline > 0 ? baseline : null, caveats };
  };
  if (customWeights) {
    caveats.push("custom_weights");
    return linear("custom", customWeights, "low");
  }
  const warrior = cls === "warrior";
  const kind = specKind(spec, mainHandIsTwoHand);
  const damageWeights = () => {
    if (warrior) return { id: `warrior.${kind === "arms" ? "arms" : "fury"}`, weights: WARRIOR[kind === "arms" ? "arms" : "fury"], confidence: "medium" };
    caveats.push("generic_class_weights");
    return { id: `generic.${cls || "unknown"}`, weights: GENERIC[cls] || GENERIC.rogue, confidence: "low" };
  };
  if (objective === "dps") {
    const { id, weights, confidence } = damageWeights();
    return linear(id, weights, confidence);
  }
  if (objective === "leveling") {
    if (warrior) return linear("warrior.leveling", WARRIOR.leveling, "medium");
    caveats.push("generic_class_weights");
    const base = GENERIC[cls] || GENERIC.rogue;
    return linear(`generic.${cls || "unknown"}.leveling`, clean(addVectors({ ...base }, LEVELING_EXTRA)), "low");
  }
  if (objective === "threat") {
    if (warrior) return linear("warrior.threat", WARRIOR.threat, "low");
    caveats.push("objective_not_modelled_for_class");
    const { id, weights } = damageWeights();
    return linear(id, weights, "low");
  }
  if (!warrior) caveats.push("tank_model_generic_class");
  if (totals.defaults.length) caveats.push("character_totals_estimated");
  if (objective === "tank_ehp") {
    const base = effectiveHealth(totals, {});
    return { id: "tank.ehp", objective, kind: "ehp", unit: "effective_health", confidence: warrior ? "medium" : "low",
      gain: (delta) => effectiveHealth(totals, delta) - base, baseline: base, caveats };
  }
  if (objective === "damage_taken") {
    const base = damageTakenShare(totals, {});
    caveats.push("avoidance_conversions_assumed");
    return { id: "tank.damage_taken", objective, kind: "damage_taken", unit: "per_mille_less_damage_taken", confidence: "low",
      gain: (delta) => ((base - damageTakenShare(totals, delta)) / base) * 1000, baseline: null, caveats };
  }
  // balanced: half damage, half effective health, each in per mille of now.
  const damage = damageWeights();
  const damageBase = Math.max(1, dot(damage.weights, baseVector));
  const ehpBase = effectiveHealth(totals, {});
  return { id: `balanced.${damage.id}`, objective, kind: "balanced", unit: "per_mille_blend", confidence: "low",
    gain: (delta) => 500 * (dot(damage.weights, delta) / damageBase) + 500 * ((effectiveHealth(totals, delta) - ehpBase) / ehpBase), baseline: 1000, caveats };
}
