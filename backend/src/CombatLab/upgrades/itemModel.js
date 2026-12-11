// Upgrade planner: what an item is, in the planner's terms. Pure functions,
// no database. Two inputs become one shape:
//   - an item definition (Atlas/data/item-definitions.json, or its ForeverDB
//     version): stats as [statId, value] pairs, armor, weapon damage, class
//     mask, required level. Provenance "reference".
//   - an equipped item the game client reported (character read model):
//     ITEM_MOD_* stats and tooltip lines. Provenance "observed".
// Item = { itemId, name, qualityId, itemLevel, requiredLevel, classId,
//   subclassId, inventoryType, allowableClass, itemSet, stats: {key: n},
//   unknownStats: [ids], weapon: {min, max, speed, dps, avgHit} | null,
//   effects: [codes the planner cannot value], hiddenInClient, basis }.
// See docs/combat-lab/UPGRADE_PLANNER.md.

// ItemModType ids as the Forever item data uses them. Forever uses combat
// ratings: about 10 hit rating per 1% hit and 14 crit rating per 1% crit at
// level 60 (calibrated against items whose classic tooltips state percent).
export const STAT_IDS = Object.freeze({
  1: "health", 3: "agi", 4: "str", 5: "int", 6: "spi", 7: "sta",
  12: "defense", 13: "dodge", 14: "parry", 15: "block", 31: "hit", 32: "crit", 38: "ap", 39: "rangedAp",
  41: "healing", 42: "spellDamage", 43: "mp5", 45: "spellPower", 46: "hp5", 48: "blockValue",
  // Resistances (fire, frost, holy, shadow, nature, arcane): known, valued 0 here.
  51: "resist", 52: "resist", 53: "resist", 54: "resist", 55: "resist", 56: "resist",
  // School-specific spell damage: known, valued only by caster weights.
  84: "spellDamage", 85: "spellDamage", 86: "spellDamage", 87: "spellDamage", 88: "spellDamage",
});

// ITEM_MOD_* keys as the game client reports an equipped item's stats.
const ITEM_MOD = Object.freeze({
  STRENGTH: "str", AGILITY: "agi", STAMINA: "sta", INTELLECT: "int", SPIRIT: "spi", ATTACK_POWER: "ap", RANGED_ATTACK_POWER: "rangedAp",
  DEFENSE_SKILL_RATING: "defense", DODGE_RATING: "dodge", PARRY_RATING: "parry", BLOCK_RATING: "block", BLOCK_VALUE: "blockValue",
  HIT_RATING: "hit", CRIT_RATING: "crit", SPELL_POWER: "spellPower", MANA_REGENERATION: "mp5", HEALTH: "health",
});

// Percent-to-rating factors for equipped items whose tooltip states percent
// (classic wording). hit and crit are calibrated (see STAT_IDS); dodge,
// parry and block are assumptions, listed in UPGRADE_PLANNER.md.
export const RATING_PER_PERCENT = Object.freeze({ hit: 10, crit: 14, dodge: 12, parry: 15, block: 5 });

// Classes as the item data's allowableClass bit mask names them.
export const CLASS_BITS = Object.freeze({ warrior: 1, paladin: 2, hunter: 4, rogue: 8, priest: 16, shaman: 64, mage: 128, warlock: 256, druid: 1024 });
const ALL_CLASSES_MASK = Object.values(CLASS_BITS).reduce((sum, bit) => sum | bit, 0);

export function classKey(value) {
  const key = String(value ?? "").toLowerCase().replace(/[^a-z]/g, "");
  return Object.hasOwn(CLASS_BITS, key) ? key : null;
}

const RACE_FACTIONS = Object.freeze({
  human: "alliance", dwarf: "alliance", nightelf: "alliance", gnome: "alliance",
  orc: "horde", undead: "horde", scourge: "horde", tauren: "horde", troll: "horde",
});
export function factionOfRace(race) {
  return RACE_FACTIONS[String(race ?? "").toLowerCase().replace(/[^a-z]/g, "")] || null;
}

// Item subclasses. Weapon (class 2) and armor (class 4).
const W = Object.freeze({ axe1h: 0, axe2h: 1, bow: 2, gun: 3, mace1h: 4, mace2h: 5, polearm: 6, sword1h: 7, sword2h: 8, staff: 10, fist: 13,
  misc: 14, dagger: 15, thrown: 16, crossbow: 18, wand: 19, fishingPole: 20 });
const A = Object.freeze({ misc: 0, cloth: 1, leather: 2, mail: 3, plate: 4, shield: 6, libram: 7, idol: 8, totem: 9 });

// Classic proficiencies by class (provenance "reference": classic trainer
// rules, not observed on Forever). Armor values are the level the class can
// wear it from (plate and mail are trained at 40). weapons: subclasses the
// class can learn; dualWield: the level dual wielding is learned, or null.
const all = (...keys) => new Set(keys.map((key) => W[key]));
export const PROFICIENCY = Object.freeze({
  warrior: { armor: { [A.cloth]: 1, [A.leather]: 1, [A.mail]: 1, [A.plate]: 40, [A.shield]: 1 },
    weapons: all("dagger", "fist", "axe1h", "axe2h", "mace1h", "mace2h", "sword1h", "sword2h", "polearm", "staff", "bow", "crossbow", "gun", "thrown"), dualWield: 20 },
  paladin: { armor: { [A.cloth]: 1, [A.leather]: 1, [A.mail]: 1, [A.plate]: 40, [A.shield]: 1, [A.libram]: 1 },
    weapons: all("axe1h", "axe2h", "mace1h", "mace2h", "sword1h", "sword2h", "polearm"), dualWield: null },
  hunter: { armor: { [A.cloth]: 1, [A.leather]: 1, [A.mail]: 40 },
    weapons: all("dagger", "fist", "axe1h", "axe2h", "sword1h", "sword2h", "polearm", "staff", "bow", "crossbow", "gun", "thrown"), dualWield: 20 },
  rogue: { armor: { [A.cloth]: 1, [A.leather]: 1 },
    weapons: all("dagger", "fist", "mace1h", "sword1h", "bow", "crossbow", "gun", "thrown"), dualWield: 10 },
  priest: { armor: { [A.cloth]: 1 }, weapons: all("dagger", "mace1h", "staff", "wand"), dualWield: null },
  shaman: { armor: { [A.cloth]: 1, [A.leather]: 1, [A.mail]: 40, [A.shield]: 1, [A.totem]: 1 },
    weapons: all("dagger", "fist", "axe1h", "axe2h", "mace1h", "mace2h", "staff"), dualWield: null },
  mage: { armor: { [A.cloth]: 1 }, weapons: all("dagger", "sword1h", "staff", "wand"), dualWield: null },
  warlock: { armor: { [A.cloth]: 1 }, weapons: all("dagger", "sword1h", "staff", "wand"), dualWield: null },
  druid: { armor: { [A.cloth]: 1, [A.leather]: 1, [A.idol]: 1 }, weapons: all("dagger", "fist", "mace1h", "mace2h", "staff"), dualWield: null },
});
export const PROFICIENCY_PROVENANCE = "reference";

// Planner slots and the equipment slot ids (1-19) the game uses.
export const SLOTS = Object.freeze(["head", "neck", "shoulder", "back", "chest", "wrist", "hands", "waist", "legs", "feet",
  "finger1", "finger2", "trinket1", "trinket2", "mainHand", "offHand", "ranged"]);
export const SLOT_BY_ID = Object.freeze({ 1: "head", 2: "neck", 3: "shoulder", 5: "chest", 6: "waist", 7: "legs", 8: "feet", 9: "wrist", 10: "hands",
  11: "finger1", 12: "finger2", 13: "trinket1", 14: "trinket2", 15: "back", 16: "mainHand", 17: "offHand", 18: "ranged" });
// The slot group a candidate competes in (rings and trinkets are pairs).
export const GROUP_OF_SLOT = Object.freeze({ ...Object.fromEntries(SLOTS.map((slot) => [slot, slot])),
  finger1: "finger", finger2: "finger", trinket1: "trinket", trinket2: "trinket" });

// inventoryType → { group, role }. role: how a weapon is valued (mainHand,
// offHand, twoHand, ranged) or "armor".
const INVENTORY = Object.freeze({
  1: { group: "head" }, 2: { group: "neck" }, 3: { group: "shoulder" }, 5: { group: "chest" }, 20: { group: "chest" }, 6: { group: "waist" },
  7: { group: "legs" }, 8: { group: "feet" }, 9: { group: "wrist" }, 10: { group: "hands" }, 11: { group: "finger" }, 12: { group: "trinket" },
  16: { group: "back" }, 13: { group: "weapon", role: "oneHand" }, 21: { group: "weapon", role: "mainHand" }, 17: { group: "weapon", role: "twoHand" },
  22: { group: "weapon", role: "offHand" }, 14: { group: "weapon", role: "shield" }, 23: { group: "weapon", role: "holdable" },
  15: { group: "ranged", role: "ranged" }, 25: { group: "ranged", role: "ranged" }, 26: { group: "ranged", role: "ranged" }, 28: { group: "ranged", role: "relic" },
});
export const inventoryInfo = (inventoryType) => INVENTORY[inventoryType] || null;

const EQUIP_LOCATIONS = Object.freeze({
  INVTYPE_HEAD: 1, INVTYPE_NECK: 2, INVTYPE_SHOULDER: 3, INVTYPE_CHEST: 5, INVTYPE_ROBE: 20, INVTYPE_WAIST: 6, INVTYPE_LEGS: 7, INVTYPE_FEET: 8,
  INVTYPE_WRIST: 9, INVTYPE_HAND: 10, INVTYPE_FINGER: 11, INVTYPE_TRINKET: 12, INVTYPE_CLOAK: 16, INVTYPE_WEAPON: 13, INVTYPE_WEAPONMAINHAND: 21,
  INVTYPE_2HWEAPON: 17, INVTYPE_WEAPONOFFHAND: 22, INVTYPE_SHIELD: 14, INVTYPE_HOLDABLE: 23, INVTYPE_RANGED: 15, INVTYPE_THROWN: 25,
  INVTYPE_RANGEDRIGHT: 26, INVTYPE_RELIC: 28,
});

const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const int = (value) => (Number.isSafeInteger(Number(value)) && value !== null && value !== "" ? Number(value) : null);

function addStat(stats, key, value) {
  if (!key || !Number.isFinite(value) || value === 0) return;
  stats[key] = (stats[key] || 0) + value;
}

function weaponOf(min, max, delayMs) {
  if (!(max > 0) || !(delayMs > 0)) return null;
  const speed = delayMs / 1000;
  const avgHit = (min + max) / 2;
  return { min, max, speed, avgHit, dps: avgHit / speed };
}

// An item definition (either definitions file) in the planner's shape.
export function itemFromDefinition(definition) {
  if (!definition || !int(definition.itemId)) return null;
  const stats = {};
  const unknownStats = [];
  for (const pair of Array.isArray(definition.stats) ? definition.stats : []) {
    const [id, value] = pair;
    const key = STAT_IDS[id];
    if (key) addStat(stats, key, Number(value));
    else if (Number(value)) unknownStats.push(Number(id));
  }
  if (finite(definition.armor) > 0) addStat(stats, "armor", definition.armor);
  return {
    itemId: definition.itemId,
    name: typeof definition.name === "string" ? definition.name : null,
    qualityId: int(definition.quality),
    itemLevel: int(definition.itemLevel),
    requiredLevel: int(definition.requiredLevel) ?? 0,
    classId: int(definition.classId),
    subclassId: int(definition.subclassId),
    inventoryType: int(definition.inventoryType),
    allowableClass: int(definition.allowableClass),
    itemSet: int(definition.itemSet) || 0,
    bonding: int(definition.bonding),
    randomStats: definition.randomStats === true,
    statsKnown: Array.isArray(definition.stats),
    stats,
    unknownStats,
    weapon: definition.classId === 2 ? weaponOf(Number(definition.minDamage) || 0, Number(definition.maxDamage) || 0, Number(definition.delay) || 0) : null,
    effects: [],
    hiddenInClient: definition.foreverClient === "hidden",
    basis: "definition",
  };
}

const TOOLTIP_STATS = [
  [/^Equip: \+(\d+) Attack Power\.?$/i, "ap", 1],
  [/^Equip: \+(\d+) ranged Attack Power\.?$/i, "rangedAp", 1],
  [/^Equip: Improves your chance to hit by (\d+)%/i, "hit", RATING_PER_PERCENT.hit],
  [/^Equip: Improves your chance to get a critical strike by (\d+)%/i, "crit", RATING_PER_PERCENT.crit],
  [/^Equip: Increases your chance to dodge an attack by (\d+)%/i, "dodge", RATING_PER_PERCENT.dodge],
  [/^Equip: Increases your chance to parry an attack by (\d+)%/i, "parry", RATING_PER_PERCENT.parry],
  [/^Equip: Increases your chance to block attacks with a shield by (\d+)%/i, "block", RATING_PER_PERCENT.block],
  [/^Equip: Increased Defense \+(\d+)\.?$/i, "defense", 1],
  [/^Equip: Increases the block value of your shield by (\d+)\.?$/i, "blockValue", 1],
  [/^Equip: Increases damage and healing done by magical spells and effects by up to (\d+)\.?$/i, "spellPower", 1],
  [/^Equip: Increases healing done by spells and effects by up to (\d+)\.?$/i, "healing", 1],
  [/^Equip: Restores (\d+) mana per 5 sec\.?$/i, "mp5", 1],
];

// What the planner cannot value, by the tooltip's own wording.
function effectCodes(lines) {
  const codes = new Set();
  for (const line of lines) {
    if (/^Use:/i.test(line)) codes.add("on_use_effect");
    else if (/^Chance on hit:|chance on (melee )?hit|chance to|when struck/i.test(line) && /^Equip:|^Chance on hit:/i.test(line)) codes.add("proc_effect");
    else if (/^\(\d\) Set ?:/i.test(line)) codes.add("set_bonus");
  }
  return [...codes];
}

// An equipped item as the character read model holds it. The definition
// (same data as the candidates, so comparisons share one basis) wins when
// the item has one; otherwise the observed stats and tooltip lines are read.
// Effects the tooltip names that the planner cannot value stay as codes.
export function itemFromEquipped(slot, definitionsById) {
  const itemId = int(slot?.itemId);
  if (!itemId) return null;
  const lines = (Array.isArray(slot.tooltipLines) ? slot.tooltipLines : Array.isArray(slot.tooltip?.lines) ? slot.tooltip.lines : [])
    .map((line) => String(line?.left ?? "").trim()).filter(Boolean).slice(0, 40);
  const effects = effectCodes(lines);
  const enchanted = Boolean(int(slot.enchantId) || slot.enchant);
  const known = definitionsById?.get(itemId);
  if (known && known.statsKnown) return { ...known, effects, enchanted, basis: "definition" };
  const stats = {};
  const raw = slot.stats && typeof slot.stats === "object" ? slot.stats : {};
  let dps = null;
  for (const [key, value] of Object.entries(raw)) {
    if (!Number.isFinite(value)) continue;
    if (key === "RESISTANCE0_NAME") addStat(stats, "armor", value);
    else if (/^RESISTANCE\d_NAME$/.test(key)) addStat(stats, "resist", value);
    else if (key === "ITEM_MOD_DAMAGE_PER_SECOND_SHORT") dps = value;
    else addStat(stats, ITEM_MOD[key.replace(/^ITEM_MOD_/, "").replace(/_SHORT$/, "")], value);
  }
  for (const line of lines) {
    for (const [pattern, key, factor] of TOOLTIP_STATS) {
      const match = pattern.exec(line);
      if (match) addStat(stats, key, Number(match[1]) * factor);
    }
  }
  let weapon = null;
  const damageLine = (Array.isArray(slot.tooltipLines) ? slot.tooltipLines : slot.tooltip?.lines || [])
    .find((line) => /(\d+) - (\d+)\s+Damage/i.test(String(line?.left ?? "")) && /Speed/i.test(String(line?.right ?? "")));
  if (damageLine) {
    const [, min, max] = /(\d+) - (\d+)/.exec(damageLine.left);
    const speed = Number(String(damageLine.right).replace(/[^0-9.]/g, ""));
    weapon = weaponOf(Number(min), Number(max), speed * 1000);
  } else if (dps && known?.weapon) weapon = known.weapon;
  const equipLocation = String(slot.equipLocation ?? "");
  return {
    itemId,
    name: typeof slot.name === "string" ? slot.name : known?.name ?? null,
    qualityId: int(slot.qualityId ?? slot.quality),
    itemLevel: int(slot.itemLevel),
    requiredLevel: int(slot.requiredLevel) ?? 0,
    classId: int(slot.itemClassId ?? slot.itemClass?.id) ?? known?.classId ?? null,
    subclassId: int(slot.itemSubclassId ?? slot.itemSubclass?.id) ?? known?.subclassId ?? null,
    inventoryType: EQUIP_LOCATIONS[equipLocation] ?? known?.inventoryType ?? null,
    allowableClass: known?.allowableClass ?? null,
    itemSet: int(slot.setId) || known?.itemSet || 0,
    bonding: int(slot.bindType),
    randomStats: false,
    statsKnown: true,
    stats,
    unknownStats: [],
    weapon,
    effects,
    enchanted,
    hiddenInClient: false,
    basis: "observed",
  };
}

// Can this class use the item at all, and from which level? null: never.
// Class mask first (cheap), then armor or weapon proficiency, then the item's
// own required level.
export function usableFrom(item, { classKey: cls }) {
  const info = inventoryInfo(item.inventoryType);
  if (!info || !cls) return null;
  const mask = item.allowableClass;
  if (mask !== null && mask !== undefined && mask > 0 && (mask & ALL_CLASSES_MASK) !== ALL_CLASSES_MASK && !(mask & CLASS_BITS[cls])) return null;
  const proficiency = PROFICIENCY[cls];
  let from = 1;
  if (item.classId === 4) {
    // Necks, rings, trinkets, cloaks and held items are "miscellaneous" or cloth.
    if (item.subclassId !== A.misc) {
      const at = proficiency.armor[item.subclassId];
      if (at === undefined) return null;
      from = at;
    }
  } else if (item.classId === 2) {
    if (!proficiency.weapons.has(item.subclassId)) return null;
    // An off-hand-only weapon needs dual wielding; a one-hander in the off
    // hand is checked where candidates are placed (canDualWield).
    if (info.role === "offHand") {
      if (!proficiency.dualWield) return null;
      from = proficiency.dualWield;
    }
  } else {
    return null;
  }
  return Math.max(from, item.requiredLevel || 1);
}

// Whether this class can wear a one-hander in the off hand at a level.
export function canDualWield(cls, level) {
  const at = PROFICIENCY[cls]?.dualWield;
  return Boolean(at && level >= at);
}
