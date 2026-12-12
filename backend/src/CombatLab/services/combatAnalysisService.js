// Compact views of the combat services (combatService.js) for AI clients
// (contracts C5): list_encounters, get_encounter and analyze_combat. Names
// that come from the game (encounters, zones, abilities, creatures, auras)
// sit under `data`; every value says whether it was observed or inferred.

import { combatOverview, getEncounter, listEncounters } from "./combatService.js";
import { SCOPES, confidenceFor, requireScope } from "./context.js";

const LIMITS = Object.freeze({ abilities: 15, incoming: 10, enemies: 8, auras: 15, deaths: 10 });

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const intOrNull = (value) => (Number.isSafeInteger(value) ? value : null);
const name = (value) => (typeof value === "string" ? value.slice(0, 120) : "");
const list = (value) => (Array.isArray(value) ? value : []);

// Which values are measured and which are worked out from measurements.
export const PROVENANCE_BY_FIELD = Object.freeze({
  rates: "observed", totals: "observed", deaths: "observed", abilities: "observed", incoming: "observed", enemies: "observed",
  auras: "observed", durations: "observed", role: "inferred", kind: "inferred", tags: "inferred", trend: "inferred", confidence: "inferred",
});

function completeOf(completeness) {
  return Boolean(completeness && !completeness.missingStart && !completeness.missingEnd && completeness.playerIdentified !== false);
}

function encounterListItem(row) {
  return {
    encounterKey: row.encounterKey,
    startedAt: row.startedAt,
    durationMs: num(row.durationMs),
    kind: row.kind,
    outcome: row.outcome,
    tags: list(row.tags).slice(0, 5),
    role: row.player?.role || "unknown",
    level: intOrNull(row.player?.level),
    rates: { dps: num(row.rates?.dps), hps: num(row.rates?.hps), dtps: num(row.rates?.dtps) },
    deaths: num(row.totals?.deaths),
    complete: completeOf(row.completeness),
    data: { encounter: row.encounter?.name || null, zone: row.zone?.name || null },
  };
}

/** One page of the character's encounters, newest first (at most 50). */
export function listEncountersCompact(ctx, { characterId, kind, since, limit, cursor } = {}) {
  requireScope(ctx, SCOPES.read);
  const page = listEncounters(ctx, { characterId, kind, since, limit: Math.min(Number(limit) || 10, 50), cursor });
  return { characterId, items: page.items.map(encounterListItem), nextCursor: page.nextCursor, provenance: "observed" };
}

/** One stored encounter, bounded: the top abilities, incoming damage, enemies and auras. */
export function compactEncounter(summary) {
  const abilities = list(summary.abilities);
  const totalDamage = abilities.reduce((sum, entry) => sum + num(entry?.damage), 0);
  return {
    encounterKey: summary.encounterKey,
    characterId: summary.characterId,
    startedAt: summary.startedAt || null,
    endedAt: summary.endedAt || null,
    durationMs: num(summary.durationMs),
    kind: summary.kind || "unknown",
    outcome: summary.outcome || "unknown",
    tags: list(summary.tags).slice(0, 5),
    encounterId: intOrNull(summary.encounter?.encounterId),
    instanceId: intOrNull(summary.zone?.instanceId),
    dungeonRunId: summary.dungeonRunId || null,
    player: { level: intOrNull(summary.player?.level), classId: intOrNull(summary.player?.classId), role: summary.player?.role || "unknown" },
    party: { size: num(summary.party?.size), tank: num(summary.party?.roles?.tank), healer: num(summary.party?.roles?.healer), damage: num(summary.party?.roles?.damage) },
    targets: { max: num(summary.targets?.max), weightedAvg: num(summary.targets?.weightedAvg) },
    rates: { dps: num(summary.rates?.dps), hps: num(summary.rates?.hps), dtps: num(summary.rates?.dtps) },
    totals: {
      damageDone: num(summary.totals?.damageDone), healingDone: num(summary.totals?.healingDone), overhealing: num(summary.totals?.overhealing),
      damageTaken: num(summary.totals?.damageTaken), deaths: num(summary.totals?.deaths), interrupts: num(summary.totals?.interrupts),
      dispels: num(summary.totals?.dispels),
    },
    abilities: abilities.slice(0, LIMITS.abilities).map((entry) => ({
      spellId: num(entry?.spellId), casts: num(entry?.casts), hits: num(entry?.hits), crits: num(entry?.crits), misses: num(entry?.misses),
      damage: num(entry?.damage), healing: num(entry?.healing), pet: entry?.pet === true,
      damageShare: totalDamage ? Math.round((num(entry?.damage) / totalDamage) * 1000) / 1000 : 0,
      data: { name: name(entry?.name) },
    })),
    incoming: list(summary.incoming).slice(0, LIMITS.incoming).map((entry) => ({
      spellId: num(entry?.spellId), npcId: intOrNull(entry?.npcId), hits: num(entry?.hits), damage: num(entry?.damage), max: num(entry?.max),
      avoided: num(entry?.avoided), data: { name: name(entry?.name) },
    })),
    enemies: list(summary.enemies).slice(0, LIMITS.enemies).map((entry) => ({
      npcId: num(entry?.npcId), count: num(entry?.count), level: intOrNull(entry?.level), killed: num(entry?.killed),
      damageTaken: num(entry?.damageTaken), data: { name: name(entry?.name) },
    })),
    auras: list(summary.auras).slice(0, LIMITS.auras).map((entry) => ({
      spellId: num(entry?.spellId), kind: entry?.kind === "debuff" ? "debuff" : "buff", on: entry?.on === "target" ? "target" : "self",
      uptimePct: num(entry?.uptimePct), data: { name: name(entry?.name) },
    })),
    deathEvents: list(summary.deathEvents).slice(0, LIMITS.deaths).map((entry) => ({
      atMs: num(entry?.atMs), killingSpellId: num(entry?.killingSpellId), killerNpcId: intOrNull(entry?.killerNpcId) || null, overkill: num(entry?.overkill),
    })),
    completeness: {
      complete: completeOf(summary.completeness), advanced: summary.completeness?.advanced === true,
      linesParsed: num(summary.completeness?.linesParsed), linesUnparsed: num(summary.completeness?.linesUnparsed),
      truncated: num(summary.completeness?.truncated),
    },
    gameBuild: summary.gameBuild || null,
    observedAt: summary.observedAt || null,
    provenanceByField: { ...PROVENANCE_BY_FIELD },
    data: { encounter: summary.encounter?.name ? name(summary.encounter.name) : null, zone: summary.zone?.name ? name(summary.zone.name) : null },
    provenance: "observed",
  };
}

export function getEncounterCompact(ctx, input = {}) {
  requireScope(ctx, SCOPES.read);
  return compactEncounter(getEncounter(ctx, input));
}

/**
 * "How am I doing": the overview over `days` (rates per kind with p50/p90,
 * sample sizes, confidence, deaths, trend) and, with `encounterKey`, that
 * one encounter. Observed and inferred values are labelled.
 */
export function analyzeCombat(ctx, { characterId, days, encounterKey, now } = {}) {
  requireScope(ctx, SCOPES.read);
  const overview = combatOverview(ctx, { characterId, ...(days === undefined ? {} : { days }), ...(now === undefined ? {} : { now }) });
  const encounter = encounterKey ? compactEncounter(getEncounter(ctx, { characterId, encounterKey })) : null;
  const notes = [];
  if (!overview.encounters) {
    notes.push("No encounters in this window. Combat data comes from the game's combat log, which is off by default: turn on combat logging in the "
      + "game and keep the Guildweaver Bridge running.");
  } else if (overview.confidence === "low") {
    notes.push(`Only ${overview.encounters} encounter${overview.encounters === 1 ? "" : "s"} (or many incomplete ones): treat the rates as anecdotes, not a trend.`);
  }
  notes.push("Rates are per second of combat as the combat log recorded it. Trends compare medians with the window before and are inferred.");
  return {
    characterId: overview.characterId,
    days: overview.days,
    window: overview.window,
    encounters: overview.encounters,
    activeMinutes: overview.activeMinutes,
    deaths: overview.deaths,
    deathsPerHour: overview.deathsPerHour,
    completeRatio: overview.completeRatio,
    confidence: overview.confidence,
    byKind: overview.byKind.map((entry) => ({
      kind: entry.kind, count: entry.count, activeMinutes: entry.activeMinutes, completeRatio: entry.completeRatio, confidence: entry.confidence,
      dps: entry.dps, hps: entry.hps, dtps: entry.dtps, deaths: entry.deaths, deathsPerHour: entry.deathsPerHour,
      trend: { previousCount: entry.trend.previousCount, previousDpsP50: entry.trend.previousDpsP50, dpsP50ChangePct: entry.trend.dpsP50ChangePct,
        direction: entry.trend.direction, confidence: confidenceFor(Math.min(entry.count, entry.trend.previousCount), entry.completeRatio) },
    })),
    topDeaths: overview.topDeaths.map((entry) => ({
      spellId: entry.spellId, npcId: entry.npcId, count: entry.count, kinds: entry.kinds, data: { name: entry.name, npcName: entry.npcName },
    })),
    encounter,
    provenanceByField: { ...PROVENANCE_BY_FIELD },
    notes,
    provenance: "observed",
  };
}
