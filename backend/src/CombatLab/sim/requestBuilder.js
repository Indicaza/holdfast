// Builds gw.sim.request/1 (docs/combat-lab/contracts.md, C3) from the
// character read model: the armory readCharacterArmoryFromReadModel returns.
// Pure and deterministic: the same character, options and changes always
// give the same request, and so the same request hash.
//
// The Bridge's wowsims adapter (guildweaver-bridge src/sim/wowsimsAdapter.js)
// turns this into the engine's own request. What the server can already tell
// is unsupported (another class, a level other than 60) is answered here,
// without queueing a job.

import crypto from "node:crypto";

export const REQUEST_SCHEMA = "gw.sim.request/1";
export const RESULT_SCHEMA = "gw.sim.result/1";

// The engine release holdfast pins (ADR-001 D5). The Bridge pins the same
// release and its SHA-256 (src/sim/engineManifest.js); a claim offers
// "id@version" and only a supported version is given work.
export const SIM_ENGINE = Object.freeze({
  id: "wowsims-forever",
  version: "v1.0.38",
  name: "wowsims/forever",
  attribution: "Simulation by wowsims — https://github.com/wowsims/forever",
});
export const SUPPORTED_ENGINE_VERSIONS = Object.freeze([SIM_ENGINE.version]);

export const SIM_LEVEL = 60;
export const ENCOUNTER_PRESETS = Object.freeze(["single_target", "cleave", "aoe", "tanking_boss"]);
export const BUFF_PRESETS = Object.freeze(["solo", "party", "raid"]);
export const SPECS = Object.freeze(["arms", "fury", "protection"]);
export const ITERATIONS = Object.freeze({ min: 100, max: 10_000, fallback: 2000 });
export const DEFAULT_SEED = 1;
export const MAX_SEED = 2_147_483_647;
export const MAX_CHANGES = 16;
export const MAX_REQUEST_BYTES = 64 * 1024;

// Encounter shape per preset. Targets are left to the adapter's preset
// (single target 63, cleave 2 × 62, aoe 4 × 61, a tanked 63), so the
// engine-specific numbers live in one place.
const ENCOUNTERS = Object.freeze({
  single_target: { durationMs: 180_000, durationVariationMs: 5000, executePct: 20 },
  cleave: { durationMs: 120_000, durationVariationMs: 5000, executePct: 20 },
  aoe: { durationMs: 60_000, durationVariationMs: 5000, executePct: 20 },
  tanking_boss: { durationMs: 180_000, durationVariationMs: 5000, executePct: 20 },
});

// Playable races by name as the read model keeps them (ChrRaces ids).
const RACE_IDS = new Map([
  ["human", 1], ["orc", 2], ["dwarf", 3], ["night elf", 4], ["nightelf", 4], ["undead", 5], ["scourge", 5], ["tauren", 6],
  ["gnome", 7], ["troll", 8], ["goblin", 9], ["blood elf", 10], ["bloodelf", 10], ["draenei", 11],
]);
const CLASS_IDS = new Map([
  ["warrior", 1], ["paladin", 2], ["hunter", 3], ["rogue", 4], ["priest", 5], ["death knight", 6], ["deathknight", 6], ["shaman", 7],
  ["mage", 8], ["warlock", 9], ["monk", 10], ["druid", 11],
]);
const SUPPORTED_CLASS_IDS = new Set([1]);

// Legacy talent trees: tab index 1..3 (GetTalentTabInfo), tier 1..9 and
// column 1..4 (GetTalentInfo). Trait trees (C_Traits) have large ids and
// positions in the thousands; they cannot be mapped to rows and columns.
const LEGACY_MAX_TABS = 3;
const LEGACY_MAX_TIER = 9;
const LEGACY_MAX_COLUMN = 4;

export class UnsupportedSimulation extends Error {
  constructor(unsupported) {
    super(unsupported.map((entry) => entry.reason).join("; "));
    this.name = "UnsupportedSimulation";
    this.unsupported = unsupported;
  }
}

const int = (value) => {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
};

function keyOf(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function classIdOf(className) {
  return CLASS_IDS.get(keyOf(className)) ?? null;
}

export function raceIdOf(race) {
  return RACE_IDS.get(keyOf(race)) ?? null;
}

// "Arms" / "Fury" / "Protection" (the game's specialization name) or null:
// the adapter then infers the spec from the talents.
export function specOf(spec) {
  const key = keyOf(spec);
  return SPECS.includes(key) ? key : null;
}

// "1.60.1 build 71139 interface 16001" → "1.60.1.71139".
function gameBuildOf(label) {
  const match = /^(\d+\.\d+\.\d+)(?:\s+build\s+(\d+))?/.exec(String(label ?? ""));
  if (!match) return null;
  return match[2] ? `${match[1]}.${match[2]}` : match[1];
}

// Worn gear: one entry per inventory slot (1..19), sorted by slot.
function equipmentOf(armory, caveats) {
  const bySlot = new Map();
  for (const slot of Array.isArray(armory?.equipment) ? armory.equipment : []) {
    const slotId = int(slot?.slotId);
    const itemId = int(slot?.itemId);
    if (!slotId || slotId < 1 || slotId > 19 || !itemId || itemId < 1) continue;
    const suffix = int(slot?.suffixId) ?? 0;
    if (suffix < 0) {
      caveats.push({ kind: "item", id: String(itemId), reason: `random suffix ${suffix} cannot be represented; item simulated without its suffix stats` });
    }
    bySlot.set(slotId, { slotId, itemId, enchantId: Math.max(0, int(slot?.enchantId) ?? 0), randomSuffixId: Math.max(0, suffix) });
  }
  return [...bySlot.values()].sort((a, b) => a.slotId - b.slotId);
}

function isLegacyTree(talents) {
  const treeIds = (Array.isArray(talents?.treeIds) ? talents.treeIds : []).map(int);
  const nodes = Array.isArray(talents?.nodes) ? talents.nodes : [];
  if (!nodes.length) return true;
  if (treeIds.some((id) => id === null || id < 1 || id > LEGACY_MAX_TABS)) return false;
  return nodes.every((node) => {
    const tree = int(node?.treeId), x = int(node?.x), y = int(node?.y);
    return tree !== null && tree >= 1 && tree <= LEGACY_MAX_TABS && x !== null && x >= 1 && x <= LEGACY_MAX_COLUMN && y !== null && y >= 1 && y <= LEGACY_MAX_TIER;
  });
}

// Read-model talent nodes → C3 trees[].ranks[{row, col, rank, spellId}]:
// tree index = tab - 1, row = tier - 1, col = column - 1 (all zero-based,
// the wowsims talent tree layout). spellId comes from the node's entry when
// the addon captured it; the adapter matches on spellId first, then row/col.
export function talentsOf(talents, caveats = []) {
  const trees = Array.from({ length: LEGACY_MAX_TABS }, (_, index) => ({ index, ranks: [] }));
  const nodes = Array.isArray(talents?.nodes) ? talents.nodes : [];
  if (!isLegacyTree(talents)) {
    caveats.push({ kind: "talent", id: "traits", reason: "talents were captured as a trait tree, which cannot be mapped to talent rows and columns; simulated without talents" });
    return { trees };
  }
  let spent = 0;
  const seen = new Set();
  for (const node of nodes) {
    const rank = int(node?.rank) ?? 0;
    if (rank <= 0) continue;
    const index = int(node.treeId) - 1;
    const row = int(node.y) - 1;
    const col = int(node.x) - 1;
    const key = `${index}:${row}:${col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entries = Array.isArray(node.entries) ? node.entries : [];
    const entry = entries.find((candidate) => candidate?.selected) || entries[0] || {};
    trees[index].ranks.push({ row, col, rank, spellId: Math.max(0, int(entry.spellId) ?? 0) });
    spent += rank;
  }
  for (const tree of trees) tree.ranks.sort((a, b) => a.row - b.row || a.col - b.col);
  const declared = int(talents?.pointsSpent);
  if (declared !== null && declared !== spent) {
    caveats.push({ kind: "talent", id: "points", reason: `the synced talents add up to ${spent} points but the game reported ${declared}; the build may be incomplete` });
  }
  return { trees };
}

function encounterOf(preset) {
  return { preset, ...ENCOUNTERS[preset] };
}

/**
 * Validates and normalises the options of one simulation. Throws a plain
 * Error with `field` for invalid input (the service turns it into
 * invalid_input).
 */
export function simulationOptions({ encounter, preset, buffs, iterations, seed } = {}) {
  const fail = (field, message) => Object.assign(new Error(message), { field });
  const encounterPreset = encounter ?? preset ?? "single_target";
  if (!ENCOUNTER_PRESETS.includes(encounterPreset)) throw fail("encounter", `encounter must be one of ${ENCOUNTER_PRESETS.join(", ")}`);
  const buffPreset = buffs ?? "party";
  if (!BUFF_PRESETS.includes(buffPreset)) throw fail("buffs", `buffs must be one of ${BUFF_PRESETS.join(", ")}`);
  const runs = iterations ?? ITERATIONS.fallback;
  if (!Number.isInteger(runs) || runs < ITERATIONS.min || runs > ITERATIONS.max) {
    throw fail("iterations", `iterations must be a whole number from ${ITERATIONS.min} to ${ITERATIONS.max}`);
  }
  const randomSeed = seed ?? DEFAULT_SEED;
  if (!Number.isInteger(randomSeed) || randomSeed < 1 || randomSeed > MAX_SEED) throw fail("seed", `seed must be a whole number from 1 to ${MAX_SEED}`);
  return { encounter: encounterPreset, buffs: buffPreset, iterations: runs, seed: randomSeed };
}

/**
 * Validates a variant's changes: gear `{kind:"item", slotId, itemId,
 * enchantId?}` (itemId 0 empties the slot) and talents `{kind:"talent",
 * tree, row, col, rank}` (rank 0 removes the talent). `kind` may be left
 * out when the fields say which it is.
 */
export function normalizeChanges(changes) {
  const fail = (message) => Object.assign(new Error(message), { field: "changes" });
  if (changes === undefined || changes === null) return [];
  if (!Array.isArray(changes)) throw fail("changes must be a list");
  if (changes.length > MAX_CHANGES) throw fail(`at most ${MAX_CHANGES} changes per build`);
  const inRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  return changes.map((change, index) => {
    if (!change || typeof change !== "object" || Array.isArray(change)) throw fail(`change ${index + 1} must be an object`);
    const kind = change.kind ?? (change.slotId !== undefined ? "item" : change.tree !== undefined ? "talent" : null);
    if (kind === "item") {
      const { slotId, itemId } = change;
      const enchantId = change.enchantId ?? 0;
      if (!inRange(slotId, 1, 19) || !inRange(itemId, 0, 10_000_000) || !inRange(enchantId, 0, 1_000_000)) {
        throw fail(`change ${index + 1}: slotId 1-19, itemId 0-10000000 (0 empties the slot) and enchantId 0-1000000`);
      }
      return { kind, slotId, itemId, enchantId };
    }
    if (kind === "talent") {
      const { tree, row, col, rank } = change;
      if (!inRange(tree, 0, 2) || !inRange(row, 0, LEGACY_MAX_TIER - 1) || !inRange(col, 0, LEGACY_MAX_COLUMN - 1) || !inRange(rank, 0, 5)) {
        throw fail(`change ${index + 1}: tree 0-2, row 0-8, col 0-3 and rank 0-5`);
      }
      return { kind, tree, row, col, rank };
    }
    throw fail(`change ${index + 1}: kind must be "item" or "talent"`);
  });
}

function applyChanges(character, changes) {
  const equipment = new Map(character.equipment.map((entry) => [entry.slotId, { ...entry }]));
  const trees = character.talents.trees.map((tree) => ({ index: tree.index, ranks: tree.ranks.map((entry) => ({ ...entry })) }));
  for (const change of changes) {
    if (change.kind === "item") {
      if (change.itemId === 0) equipment.delete(change.slotId);
      else equipment.set(change.slotId, { slotId: change.slotId, itemId: change.itemId, enchantId: change.enchantId, randomSuffixId: 0 });
      continue;
    }
    const tree = trees[change.tree];
    const at = tree.ranks.findIndex((entry) => entry.row === change.row && entry.col === change.col);
    if (change.rank === 0) {
      if (at >= 0) tree.ranks.splice(at, 1);
    } else if (at >= 0) {
      tree.ranks[at].rank = change.rank;
    } else {
      tree.ranks.push({ row: change.row, col: change.col, rank: change.rank, spellId: 0 });
    }
  }
  for (const tree of trees) tree.ranks.sort((a, b) => a.row - b.row || a.col - b.col);
  return { ...character, equipment: [...equipment.values()].sort((a, b) => a.slotId - b.slotId), talents: { trees } };
}

/**
 * The checks the server can make before any engine runs. Returns the
 * unsupported[] entries (empty when the character can be simulated).
 */
export function preflight(armory) {
  const character = armory?.character || {};
  const unsupported = [];
  const classId = classIdOf(character.className);
  if (!SUPPORTED_CLASS_IDS.has(classId)) {
    unsupported.push({ kind: "spec", id: character.className ? String(character.className).slice(0, 40) : "unknown",
      reason: "only Warrior simulations are wired so far; other classes are not yet available" });
  }
  const level = int(character.level);
  if (level !== SIM_LEVEL) {
    unsupported.push({ kind: "level", id: String(level ?? "unknown"),
      reason: "wowsims simulates level 60 only; leveling estimates come from the upgrade planner" });
  }
  return unsupported;
}

/**
 * gw.sim.request/1 for one character and variant. Throws
 * UnsupportedSimulation when the server can already tell the engine would
 * refuse it. `caveats` (out) collects what the request could not carry.
 */
export function buildSimRequest(armory, { jobId = null, options, changes = [], label = changes.length ? "candidate" : "current", caveats = [] } = {}) {
  const unsupported = preflight(armory);
  if (unsupported.length) throw new UnsupportedSimulation(unsupported);
  const settings = simulationOptions(options);
  const character = armory.character;
  const spec = specOf(character.spec);
  const base = {
    classId: classIdOf(character.className),
    class: "WARRIOR",
    raceId: raceIdOf(character.race) ?? 0,
    level: SIM_LEVEL,
    spec,
    equipment: equipmentOf(armory, caveats),
    talents: talentsOf(armory.talents, caveats),
    source: { snapshotAt: armory.freshness?.equipment || armory.capturedAt || null, gameBuild: gameBuildOf(character.gameBuild) },
  };
  if (!base.raceId) caveats.push({ kind: "spec", id: String(character.race || "unknown").slice(0, 40), reason: "race not recognised; the engine simulates it as Human" });
  const tanking = settings.encounter === "tanking_boss" || spec === "protection";
  return {
    schema: REQUEST_SCHEMA,
    jobId,
    engine: { id: SIM_ENGINE.id },
    character: applyChanges(base, changes),
    variant: { label, changes: changes.map((change) => ({ ...change })) },
    rotation: { preset: "default" },
    encounter: encounterOf(settings.encounter),
    buffs: { preset: settings.buffs },
    metrics: tanking ? ["dps", "threat", "dtps", "tmi"] : ["dps", "threat"],
    options: { iterations: settings.iterations, seed: settings.seed, timeoutMs: settings.iterations > 5000 ? 120_000 : 60_000 },
  };
}

// Canonical JSON: object keys sorted at every level, so equal requests hash
// equally whatever order their keys were built in.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * The cache key (C4): sha256 of the canonical request without its jobId.
 * The character's `source` (when it was captured, which build) is left out
 * too: it describes the data, not the simulation, and a re-sync of the same
 * gear and talents must hit the cache.
 */
export function requestHash(request) {
  const { jobId, ...rest } = request;
  const { source, ...character } = rest.character || {};
  return crypto.createHash("sha256").update(canonicalJson({ ...rest, character })).digest("hex");
}
