// The combat_encounter_batch payload (docs/combat-lab/contracts.md, C1),
// validated and rebuilt field by field. Only fields the contract names
// survive; every array is cut to its limit, every number must be finite and
// in range, every string is bounded, every enum is checked. Other players
// never get through: the contract carries none, and anything that looks like
// a player (a GUID, a "Name-Realm", an enemy without an npcId) is dropped.

export const COMBAT_EVENT_TYPE = "combat_encounter_batch";
export const COMBAT_PAYLOAD_SCHEMA_VERSIONS = Object.freeze([1]);
export const MAX_ENCOUNTERS_PER_BATCH = 25;

export const ENCOUNTER_KINDS = Object.freeze(["boss", "dungeon_trash", "solo", "pvp", "unknown"]);
export const ENCOUNTER_OUTCOMES = Object.freeze(["kill", "wipe", "death", "victory", "incomplete", "unknown"]);
export const ENCOUNTER_TAGS = Object.freeze(["single_target", "multi_target", "tanking", "healing", "farming"]);
export const ENCOUNTER_ROLES = Object.freeze(["tank", "healer", "damage", "unknown"]);

export const LIMITS = Object.freeze({
  abilities: 40, incoming: 20, enemies: 12, enemyCasts: 10, auras: 30, resources: 10,
  opener: 8, bigrams: 40, deathEvents: 20, gear: 19, partyClassIds: 40,
});

const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_COUNT = 1e12;
// Combat logs exist from 2004; an encounter cannot start a day after upload.
const EARLIEST_MS = Date.UTC(2004, 0, 1);
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

const ENCOUNTER_KEY = /^ce-[0-9a-f]{24}$/;
const BATCH_ID = /^cb-[0-9a-f]{16}$/;
const RUN_ID = /^[\w:-]{1,160}$/;
const DIGEST = /^[\w-]{1,64}$/;
// A GUID, or one the transport already redacted ("Player-REDACTED").
const PLAYER_GUID = /Player-(\d+-[0-9A-F]+|REDACTED)/i;
// "Name-Realm": how the combat log names a player. Creature and spell names
// have spaces or no hyphen; a single-word hyphenated name is treated as a player.
const NAME_REALM = /^[\p{L}'’]+-[\p{L}'’]+$/u;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function int(value, { min = 0, max = MAX_COUNT, fallback = 0 } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const n = Math.round(value);
  return n < min || n > max ? fallback : n;
}

function optionalInt(value, range) {
  return int(value, { ...range, fallback: null });
}

function num(value, { min = 0, max = MAX_COUNT, digits = 2 } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) return 0;
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function bool(value) {
  return value === true;
}

function oneOf(value, allowed, fallback = "unknown") {
  return allowed.includes(value) ? value : fallback;
}

// Plain text from the game, bounded, with control characters removed. A
// string that carries a player GUID is dropped outright.
function name(value, max = 80) {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
  return PLAYER_GUID.test(text) ? "" : text;
}

function creatureName(value) {
  const text = name(value, 80);
  return NAME_REALM.test(text) ? "" : text;
}

function list(value, max, map) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (out.length >= max) break;
    const mapped = map(entry);
    if (mapped !== null && mapped !== undefined) out.push(mapped);
  }
  return out;
}

function isoTime(value) {
  if (typeof value !== "string" || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const spellId = (value) => int(value, { max: 10_000_000 });
const npcId = (value) => int(value, { max: 10_000_000 });

function encounterInfo(value) {
  if (!isObject(value)) return null;
  return {
    encounterId: optionalInt(value.encounterId, { max: 10_000_000 }),
    name: creatureName(value.name),
    difficultyId: optionalInt(value.difficultyId, { max: 1000 }),
    groupSize: optionalInt(value.groupSize, { max: 40 }),
  };
}

function zoneInfo(value) {
  if (!isObject(value)) return null;
  return {
    instanceId: optionalInt(value.instanceId, { max: 10_000_000 }),
    uiMapId: optionalInt(value.uiMapId, { max: 10_000_000 }),
    name: name(value.name, 120),
  };
}

function player(value) {
  const p = isObject(value) ? value : {};
  return {
    level: optionalInt(p.level, { min: 1, max: 100 }),
    classId: optionalInt(p.classId, { min: 1, max: 30 }),
    specId: optionalInt(p.specId, { min: 1, max: 100_000 }),
    role: oneOf(p.role, ENCOUNTER_ROLES),
    gear: list(p.gear, LIMITS.gear, (entry) => (isObject(entry) && int(entry.itemId, { max: 10_000_000 }) > 0
      ? { slotId: int(entry.slotId, { max: 19 }), itemId: int(entry.itemId, { max: 10_000_000 }), enchantId: int(entry.enchantId, { max: 10_000_000 }) }
      : null)),
    talentsDigest: typeof p.talentsDigest === "string" && DIGEST.test(p.talentsDigest) ? p.talentsDigest : null,
  };
}

// Counts only: no names, no GUIDs, whatever was sent.
function party(value) {
  const p = isObject(value) ? value : {};
  const roles = isObject(p.roles) ? p.roles : {};
  return {
    size: int(p.size, { max: 40 }),
    roles: { tank: int(roles.tank, { max: 40 }), healer: int(roles.healer, { max: 40 }), damage: int(roles.damage, { max: 40 }) },
    classIds: list(p.classIds, LIMITS.partyClassIds, (id) => optionalInt(id, { min: 1, max: 30 })),
  };
}

function totals(value) {
  const t = isObject(value) ? value : {};
  const mitigated = isObject(t.mitigated) ? t.mitigated : {};
  const avoided = isObject(t.avoided) ? t.avoided : {};
  return {
    damageDone: int(t.damageDone), healingDone: int(t.healingDone), overhealing: int(t.overhealing), absorbsDone: int(t.absorbsDone),
    damageTaken: int(t.damageTaken),
    mitigated: { absorbed: int(mitigated.absorbed), blocked: int(mitigated.blocked), resisted: int(mitigated.resisted) },
    avoided: { dodge: int(avoided.dodge), parry: int(avoided.parry), miss: int(avoided.miss), block: int(avoided.block), immune: int(avoided.immune) },
    deaths: int(t.deaths, { max: 10_000 }), interrupts: int(t.interrupts, { max: 100_000 }), dispels: int(t.dispels, { max: 100_000 }),
  };
}

function ability(entry) {
  if (!isObject(entry)) return null;
  return {
    spellId: spellId(entry.spellId), name: name(entry.name), casts: int(entry.casts), hits: int(entry.hits),
    crits: int(entry.crits), misses: int(entry.misses), damage: int(entry.damage), healing: int(entry.healing), pet: bool(entry.pet),
  };
}

function incoming(entry) {
  if (!isObject(entry)) return null;
  return {
    spellId: spellId(entry.spellId), name: name(entry.name), npcId: optionalInt(entry.npcId, { min: 1, max: 10_000_000 }),
    hits: int(entry.hits), damage: int(entry.damage), max: int(entry.max), avoided: int(entry.avoided), crushing: int(entry.crushing),
  };
}

// Enemies are creatures. One without an npcId is another player (PvP) and
// is dropped whole.
function enemy(entry) {
  if (!isObject(entry)) return null;
  const id = npcId(entry.npcId);
  if (id < 1) return null;
  return {
    npcId: id, name: creatureName(entry.name), count: int(entry.count, { max: 100_000 }), level: optionalInt(entry.level, { min: 1, max: 100 }),
    maxHp: int(entry.maxHp), killed: int(entry.killed, { max: 100_000 }), damageTaken: int(entry.damageTaken),
    casts: list(entry.casts, LIMITS.enemyCasts, (cast) => (isObject(cast)
      ? { spellId: spellId(cast.spellId), count: int(cast.count), interrupted: int(cast.interrupted) } : null)),
  };
}

function aura(entry) {
  if (!isObject(entry)) return null;
  return {
    spellId: spellId(entry.spellId), name: name(entry.name), kind: oneOf(entry.kind, ["buff", "debuff"], "buff"),
    on: oneOf(entry.on, ["self", "target"], "self"), uptimePct: num(entry.uptimePct, { max: 100, digits: 1 }), applications: int(entry.applications),
  };
}

function resource(entry) {
  if (!isObject(entry)) return null;
  return { powerType: int(entry.powerType, { min: -2, max: 100 }), gained: int(entry.gained), spent: int(entry.spent), wasted: int(entry.wasted) };
}

function sequence(value) {
  const s = isObject(value) ? value : {};
  const gap = isObject(s.gapMs) ? s.gapMs : {};
  return {
    opener: list(s.opener, LIMITS.opener, (id) => spellId(id)),
    bigrams: list(s.bigrams, LIMITS.bigrams, (entry) => (Array.isArray(entry) && entry.length === 3
      ? [spellId(entry[0]), spellId(entry[1]), int(entry[2])] : null)),
    gapMs: { p50: int(gap.p50, { max: MAX_DURATION_MS }), p90: int(gap.p90, { max: MAX_DURATION_MS }) },
  };
}

function deathEvent(entry) {
  if (!isObject(entry)) return null;
  return {
    atMs: int(entry.atMs, { max: MAX_DURATION_MS }), killingSpellId: spellId(entry.killingSpellId),
    killerNpcId: npcId(entry.killerNpcId), overkill: int(entry.overkill),
  };
}

function completeness(value) {
  const c = isObject(value) ? value : {};
  return {
    missingStart: bool(c.missingStart), missingEnd: bool(c.missingEnd), advanced: bool(c.advanced), playerIdentified: bool(c.playerIdentified),
    linesParsed: int(c.linesParsed), linesUnparsed: int(c.linesUnparsed), truncated: int(c.truncated),
  };
}

/**
 * One EncounterSummary, rebuilt from what was sent, or `{ error }` when it
 * cannot be stored (no key, no start, impossible times).
 */
export function sanitizeEncounter(raw, { receivedAtMs = Date.now() } = {}) {
  if (!isObject(raw)) return { error: "not_an_object" };
  if (typeof raw.encounterKey !== "string" || !ENCOUNTER_KEY.test(raw.encounterKey)) return { error: "invalid_encounter_key" };
  const startMs = isoTime(raw.startedAt);
  if (startMs === null || startMs < EARLIEST_MS || startMs > receivedAtMs + FUTURE_SLACK_MS) return { error: "invalid_started_at" };
  const durationMs = int(raw.durationMs, { max: MAX_DURATION_MS, fallback: null });
  if (durationMs === null) return { error: "invalid_duration" };
  const endParsed = raw.endedAt === undefined || raw.endedAt === null ? startMs + durationMs : isoTime(raw.endedAt);
  if (endParsed === null || endParsed < startMs || endParsed - startMs > MAX_DURATION_MS) return { error: "invalid_ended_at" };

  const rates = isObject(raw.rates) ? raw.rates : {};
  const tags = Array.isArray(raw.tags) ? [...new Set(raw.tags.filter((tag) => ENCOUNTER_TAGS.includes(tag)))] : [];
  const targets = isObject(raw.targets) ? raw.targets : {};
  return {
    summary: {
      encounterKey: raw.encounterKey,
      startedAt: new Date(startMs).toISOString(),
      endedAt: new Date(endParsed).toISOString(),
      durationMs,
      kind: oneOf(raw.kind, ENCOUNTER_KINDS),
      tags,
      outcome: oneOf(raw.outcome, ENCOUNTER_OUTCOMES),
      encounter: encounterInfo(raw.encounter),
      zone: zoneInfo(raw.zone),
      dungeonRunId: typeof raw.dungeonRunId === "string" && RUN_ID.test(raw.dungeonRunId) ? raw.dungeonRunId : null,
      player: player(raw.player),
      party: party(raw.party),
      targets: { max: int(targets.max, { max: 1000 }), weightedAvg: num(targets.weightedAvg, { max: 1000, digits: 1 }) },
      totals: totals(raw.totals),
      rates: { dps: int(rates.dps), hps: int(rates.hps), dtps: int(rates.dtps) },
      abilities: list(raw.abilities, LIMITS.abilities, ability),
      incoming: list(raw.incoming, LIMITS.incoming, incoming),
      enemies: list(raw.enemies, LIMITS.enemies, enemy),
      auras: list(raw.auras, LIMITS.auras, aura),
      resources: list(raw.resources, LIMITS.resources, resource),
      sequence: sequence(raw.sequence),
      deathEvents: list(raw.deathEvents, LIMITS.deathEvents, deathEvent),
      completeness: completeness(raw.completeness),
      provenance: "observed",
    },
  };
}

// Batch-level shape. Problems with one encounter skip that encounter; a batch
// that is not a batch at all is refused (400), so the Bridge holds it.
export function validCombatBatch(payload) {
  if (!isObject(payload)) return false;
  if (typeof payload.batchId !== "string" || !BATCH_ID.test(payload.batchId)) return false;
  if (!Array.isArray(payload.encounters)) return false;
  return payload.encounters.length >= 1 && payload.encounters.length <= MAX_ENCOUNTERS_PER_BATCH;
}

export function batchIdOf(payload) {
  return typeof payload?.batchId === "string" && BATCH_ID.test(payload.batchId) ? payload.batchId : "";
}
