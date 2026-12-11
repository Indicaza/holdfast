// Combat and simulation MCP tools (contracts C5), registered in tools.js.
// Thin adapters over backend/src/CombatLab/services: combat reads
// (combatAnalysisService.js) and simulation jobs (simulationService.js).

import { z } from "zod";

import { ENCOUNTER_KINDS, ENCOUNTER_OUTCOMES, ENCOUNTER_ROLES, ENCOUNTER_TAGS } from "../CombatLab/combatEncounterModel.js";
import { BUFF_PRESETS, ENCOUNTER_PRESETS, ITERATIONS, MAX_CHANGES, MAX_SEED } from "../CombatLab/sim/requestBuilder.js";
import { UNSUPPORTED_KINDS } from "../CombatLab/sim/simResult.js";
import { analyzeCombat, getEncounterCompact, listEncountersCompact } from "../CombatLab/services/combatAnalysisService.js";
import { SCOPES } from "../CombatLab/services/context.js";
import { MAX_COMPARE_VARIANTS, cancelSimulation, compareBuilds, getSimulationStatus, runSimulation } from "../CombatLab/services/simulationService.js";

const str = z.string();
const nstr = z.string().nullable();
const nint = z.number().int().nullable();
const num = z.number();
const nnum = z.number().nullable();
const confidence = z.enum(["low", "medium", "high"]);
const provenance = z.enum(["observed", "inferred", "simulated", "estimated", "reference"]);
const characterId = z.string().min(1).max(200).describe("One of your characters' ids, from list_characters.");

const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
// Queues work on the player's own Bridge; repeating it may queue again.
const ENQUEUE = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
const CANCEL = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });

// ---- Combat ----------------------------------------------------------------

const rates = z.strictObject({ dps: num, hps: num, dtps: num });
const percentiles = z.strictObject({ p50: nint, p90: nint });
const provenanceByField = z.record(z.string(), provenance);
const names = z.strictObject({ encounter: nstr, zone: nstr });

const encounterListItem = z.strictObject({
  encounterKey: str, startedAt: str, durationMs: num, kind: z.enum(ENCOUNTER_KINDS), outcome: z.enum(ENCOUNTER_OUTCOMES),
  tags: z.array(z.enum(ENCOUNTER_TAGS)), role: z.enum(ENCOUNTER_ROLES), level: nint, rates, deaths: num, complete: z.boolean(), data: names,
});

const encounterDetail = z.strictObject({
  encounterKey: str, characterId: str, startedAt: nstr, endedAt: nstr, durationMs: num, kind: z.enum(ENCOUNTER_KINDS), outcome: z.enum(ENCOUNTER_OUTCOMES),
  tags: z.array(z.enum(ENCOUNTER_TAGS)), encounterId: nint, instanceId: nint, dungeonRunId: nstr,
  player: z.strictObject({ level: nint, classId: nint, role: z.enum(ENCOUNTER_ROLES) }),
  party: z.strictObject({ size: num, tank: num, healer: num, damage: num }),
  targets: z.strictObject({ max: num, weightedAvg: num }),
  rates,
  totals: z.strictObject({ damageDone: num, healingDone: num, overhealing: num, damageTaken: num, deaths: num, interrupts: num, dispels: num }),
  abilities: z.array(z.strictObject({ spellId: num, casts: num, hits: num, crits: num, misses: num, damage: num, healing: num, pet: z.boolean(),
    damageShare: num, data: z.strictObject({ name: str }) })),
  incoming: z.array(z.strictObject({ spellId: num, npcId: nint, hits: num, damage: num, max: num, avoided: num, data: z.strictObject({ name: str }) })),
  enemies: z.array(z.strictObject({ npcId: num, count: num, level: nint, killed: num, damageTaken: num, data: z.strictObject({ name: str }) })),
  auras: z.array(z.strictObject({ spellId: num, kind: z.enum(["buff", "debuff"]), on: z.enum(["self", "target"]), uptimePct: num, data: z.strictObject({ name: str }) })),
  deathEvents: z.array(z.strictObject({ atMs: num, killingSpellId: num, killerNpcId: nint, overkill: num })),
  completeness: z.strictObject({ complete: z.boolean(), advanced: z.boolean(), linesParsed: num, linesUnparsed: num, truncated: num }),
  gameBuild: nstr, observedAt: nstr, provenanceByField, data: names, provenance,
});

const kindSummary = z.strictObject({
  kind: z.enum(ENCOUNTER_KINDS), count: z.number().int(), activeMinutes: num, completeRatio: num, confidence,
  dps: percentiles, hps: percentiles, dtps: percentiles, deaths: num, deathsPerHour: nnum,
  trend: z.strictObject({ previousCount: z.number().int(), previousDpsP50: nint, dpsP50ChangePct: nint, direction: z.enum(["up", "down", "flat"]).nullable(), confidence }),
});

export const COMBAT_TOOLS = Object.freeze([
  {
    name: "list_encounters",
    title: "List combat encounters",
    description: "One of your characters' recorded fights, newest first: kind (boss, dungeon_trash, solo, pvp), outcome, duration, DPS/HPS/damage taken "
      + "per second, deaths and whether the record is complete. Fights come from the game's combat log, read on the player's computer by the "
      + "Guildweaver Bridge; combat logging is off in the game by default. Encounter and zone names are game text under data.",
    inputSchema: z.strictObject({
      characterId,
      kind: z.enum(ENCOUNTER_KINDS).optional(),
      since: z.string().max(40).optional().describe("Only fights that started at or after this ISO-8601 time."),
      limit: z.number().int().min(1).max(50).optional().describe("Items per page: default 10, at most 50."),
      cursor: z.string().max(400).optional().describe("nextCursor from the previous page of the same query."),
    }),
    outputSchema: z.strictObject({ characterId: str, items: z.array(encounterListItem), nextCursor: nstr, provenance }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: listEncountersCompact,
  },
  {
    name: "get_encounter",
    title: "One combat encounter",
    description: "One recorded fight in detail: rates and totals, the top abilities with their share of damage, what hit the character, the enemies, "
      + "auras with uptime, the character's deaths and how complete the record is. Values are observed; role, kind and tags are inferred. "
      + "Ability, creature, aura, encounter and zone names are game text under data.",
    inputSchema: z.strictObject({ characterId, encounterKey: z.string().max(40).describe("encounterKey from list_encounters (ce-…).") }),
    outputSchema: encounterDetail,
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: getEncounterCompact,
  },
  {
    name: "analyze_combat",
    title: "How is this character doing in combat",
    description: "A summary of one of your characters' recorded fights over the last days (default 30): per encounter kind the number of fights, median "
      + "and 90th-percentile DPS/HPS/damage taken per second, deaths per hour, a confidence from the sample size and completeness, the trend "
      + "against the window before, and what killed the character most. Pass encounterKey to include one fight in detail. Small samples are "
      + "labelled low confidence: do not present them as a trend.",
    inputSchema: z.strictObject({
      characterId,
      days: z.number().int().min(1).max(365).optional().describe("Window length in days, default 30."),
      encounterKey: z.string().max(40).optional().describe("Also return this fight in detail."),
    }),
    outputSchema: z.strictObject({
      characterId: str, days: z.number().int(), window: z.strictObject({ from: str, to: str }), encounters: z.number().int(), activeMinutes: num,
      deaths: num, deathsPerHour: nnum, completeRatio: num, confidence, byKind: z.array(kindSummary),
      topDeaths: z.array(z.strictObject({ spellId: num, npcId: nint, count: z.number().int(), kinds: z.array(str), data: z.strictObject({ name: nstr, npcName: nstr }) })),
      encounter: encounterDetail.nullable(), provenanceByField, notes: z.array(str), provenance,
    }),
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: analyzeCombat,
  },
]);

// ---- Simulation ----------------------------------------------------------------

const change = z.strictObject({
  kind: z.enum(["item", "talent"]).describe("item: put itemId (0 = empty) with enchantId into slotId. talent: set the talent at tree/row/col to rank (0 removes it)."),
  slotId: z.number().int().min(1).max(19).optional().describe("Inventory slot: 1 head, 2 neck, 3 shoulder, 5 chest, 6 waist, 7 legs, 8 feet, 9 wrist, 10 hands, "
    + "11-12 fingers, 13-14 trinkets, 15 back, 16 main hand, 17 off hand, 18 ranged."),
  itemId: z.number().int().min(0).max(10_000_000).optional(),
  enchantId: z.number().int().min(0).max(1_000_000).optional().describe("Enchant id; default none."),
  tree: z.number().int().min(0).max(2).optional().describe("Talent tree: 0 Arms, 1 Fury, 2 Protection."),
  row: z.number().int().min(0).max(8).optional().describe("Talent tier, 0 = top."),
  col: z.number().int().min(0).max(3).optional().describe("Talent column, 0 = left."),
  rank: z.number().int().min(0).max(5).optional(),
});
const changes = z.array(change).max(MAX_CHANGES);
const simSettings = {
  encounter: z.enum(ENCOUNTER_PRESETS).optional().describe("single_target (3 min, one level 63 boss; default), cleave (2 targets), aoe (4 targets), tanking_boss (the boss attacks you)."),
  buffs: z.enum(BUFF_PRESETS).optional().describe("solo (none), party (a dungeon group's usual buffs; default) or raid."),
  iterations: z.number().int().min(ITERATIONS.min).max(ITERATIONS.max).optional().describe(`Simulated fights, default ${ITERATIONS.fallback}. More is more precise and slower.`),
  seed: z.number().int().min(1).max(MAX_SEED).optional().describe("Random seed, default 1. The same request and seed give the same numbers."),
};

const distribution = z.strictObject({ mean: num, stdev: num, min: num, max: num });
const caveat = z.strictObject({ kind: z.enum(UNSUPPORTED_KINDS), id: str, reason: str });
const delta = z.strictObject({
  metric: z.enum(["dps", "threat", "dtps", "tmi"]), baselineMean: num, mean: num, delta: nnum, deltaPct: nnum, uncertainty95: nnum,
  verdict: z.enum(["higher", "lower", "no_clear_difference", "unknown"]),
});
const comparison = z.strictObject({
  comparisonId: str, baselineJobId: str, complete: z.boolean(),
  variants: z.array(z.strictObject({ jobId: str, status: str, baseline: z.boolean(), deltas: z.array(delta), data: z.strictObject({ label: str }) })),
  note: str,
}).nullable();
const simJobShape = {
  jobId: nstr,
  status: z.enum(["queued", "claimed", "running", "completed", "failed", "unsupported", "timeout", "cancelled", "expired"]),
  cached: z.boolean(),
  characterId: str,
  comparisonId: nstr,
  variant: z.strictObject({ kind: z.enum(["current", "candidate"]), changes: z.array(z.record(z.string(), z.union([z.string(), z.number()]))) }),
  settings: z.strictObject({ encounter: nstr, buffs: nstr, iterations: nint, seed: nint, spec: nstr, metrics: z.array(str) }),
  createdAt: nstr, startedAt: nstr, finishedAt: nstr,
  pollAfterMs: nint,
  engine: z.strictObject({ id: str, version: nstr }),
  result: z.strictObject({
    metrics: z.strictObject({ dps: distribution.optional(), threat: distribution.optional(), dtps: distribution.optional(), tmi: distribution.optional() }),
    iterations: z.number().int(), seed: nint, errorPct: nnum, confidence: confidence.nullable(), chanceOfDeath: nnum, runtimeMs: nnum,
    abilities: z.array(z.strictObject({ spellId: nint, itemId: nint, damageShare: num, casts: num, data: z.strictObject({ name: str }) })),
  }).nullable(),
  caveats: z.array(caveat),
  warnings: z.array(str),
  error: z.strictObject({ code: str, message: str }).nullable(),
  explanation: str,
  data: z.strictObject({ label: str }),
  provenance,
  attribution: str,
};
const simJob = z.strictObject({ ...simJobShape, comparison });

const POLLING = "Simulations run on the player's own computer through the Guildweaver Bridge, never on the server. The result is not immediate: "
  + "call get_simulation_status with the jobId after pollAfterMs. If the job expires with bridge_offline, the Bridge was not running (or the "
  + "engine is not installed: `gw sim install`); tell the player in plain words.";

export const SIMULATION_TOOLS = Object.freeze([
  {
    name: "run_simulation",
    title: "Simulate a character's damage",
    description: "Queues a combat simulation (wowsims/forever) of one of your characters as synced: level 60 Warrior (Arms, Fury, Protection) only; other "
      + "classes and levels answer unsupported at once, without queueing. Optional changes try other gear or talents. An identical simulation from the "
      + `last 7 days is returned at once with cached: true. ${POLLING} At most 5 open and 100 per day.`,
    inputSchema: z.strictObject({ characterId, ...simSettings, changes: changes.optional().describe("Gear or talent changes to simulate instead of the current build."),
      label: z.string().max(60).optional().describe("A short name for this build.") }),
    outputSchema: simJob,
    annotations: ENQUEUE,
    requiredScope: SCOPES.simRun,
    handler: runSimulation,
  },
  {
    name: "compare_builds",
    title: "Compare builds by simulation",
    description: `Simulates the current build and 1 to ${MAX_COMPARE_VARIANTS} candidate builds (gear or talent changes) of one of your characters with the same `
      + "settings and seed, then reports each candidate's difference from the current build with a 95% uncertainty. A difference inside the "
      + `uncertainty is no_clear_difference: never call it better or worse. ${POLLING} Poll any of the jobIds; the comparison comes with each.`,
    inputSchema: z.strictObject({
      characterId,
      variants: z.array(z.strictObject({ label: z.string().max(60).optional(), changes })).min(1).max(MAX_COMPARE_VARIANTS),
      ...simSettings,
    }),
    outputSchema: z.strictObject({ comparisonId: nstr, baselineJobId: nstr, pollAfterMs: nint, jobs: z.array(z.strictObject(simJobShape)), comparison }),
    annotations: ENQUEUE,
    requiredScope: SCOPES.simRun,
    handler: compareBuilds,
  },
  {
    name: "get_simulation_status",
    title: "Simulation status and result",
    description: "The state of a simulation (queued, running, completed, failed, unsupported, timeout, cancelled, expired) and, once completed, the "
      + "simulated DPS (and threat, damage taken and TMI for tanks) with standard deviation, margin of error, a confidence, the top abilities and "
      + "caveats (what the engine could not model). For a comparison, each candidate's delta with its uncertainty. explanation says in plain words "
      + "what happened and what the player can do. Values are simulated, not observed.",
    inputSchema: z.strictObject({ jobId: z.string().max(64).describe("jobId from run_simulation or compare_builds.") }),
    outputSchema: simJob,
    annotations: READ,
    requiredScope: SCOPES.read,
    handler: getSimulationStatus,
  },
  {
    name: "cancel_simulation",
    title: "Cancel a simulation",
    description: "Cancels a simulation that is still waiting or running; the Bridge stops it at its next check-in. A finished simulation is left as it is.",
    inputSchema: z.strictObject({ jobId: z.string().max(64) }),
    outputSchema: simJob,
    annotations: CANCEL,
    requiredScope: SCOPES.simRun,
    handler: cancelSimulation,
  },
]);
