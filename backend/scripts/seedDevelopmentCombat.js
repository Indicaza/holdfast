// Seeds Combat Lab encounters for the development "commander" persona
// (Casey, level 60 Night Elf Protection Warrior) so the dashboard's Combat
// Lab section renders with data locally.
//
// Encounters go through the same telemetry ingest as the Guildweaver
// Bridge's uploads: one combat_encounter_batch (docs/combat-lab/contracts.md,
// C1). Spell, creature and instance IDs are real Classic IDs; every number
// is invented. Dated relative to the start of today, so the 30-day overview
// has a previous window to compare with and a re-run stores nothing new.
//
// It also records a few auction listings on Casey's own faction house
// (prices invented, item IDs real level 45-60 dungeon gear) so "What should
// I buy" has something to plan with, for Casey and the level 48 Caseyheals.
//
// Run after `npm run dev:seed:characters` (`npm run dev:seed` runs both).

import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

import dotenv from "dotenv";

import { readGuildweaverDevices } from "../src/Character/guildweaverDeviceRepository.js";
import { ingestTelemetry } from "../src/Character/Telemetry/ingestTelemetry.js";
import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { initializeGuildData } from "../src/Data/initializeData.js";
import { ensureRuntimeDataDirectory } from "../src/Data/runtimeData.js";
import { clientMarketKey } from "../src/Market/marketModel.js";
import { recordMarketSnapshotInDatabase } from "../src/Market/marketRepository.js";

const MEMBER = "dev-commander";
const CHARACTER = "Casey";
const DAY_MS = 86_400_000;

const STRAT = { instanceId: 329, uiMapId: 317, name: "Stratholme" };
const SCHOLO = { instanceId: 289, uiMapId: 306, name: "Scholomance" };
const LBRS = { instanceId: 229, uiMapId: 250, name: "Blackrock Spire" };
const EPL = { instanceId: null, uiMapId: 23, name: "Eastern Plaguelands" };

// Own abilities: [spellId, name, share of damage, average hit].
const ROTATION = [
  [6603, "Melee", 0.34, 180],
  [23925, "Shield Slam", 0.2, 420],
  [11601, "Revenge", 0.16, 260],
  [11567, "Heroic Strike", 0.14, 300],
  [11597, "Sunder Armor", 0.06, 90],
  [11581, "Thunder Clap", 0.06, 110],
  [20569, "Cleave", 0.04, 210],
];
const AURAS = [
  [71, "Defensive Stance", "buff", "self", 100],
  [2565, "Shield Block", "buff", "self", 38],
  [25289, "Battle Shout", "buff", "self", 96],
  [11597, "Sunder Armor", "debuff", "target", 88],
  [11556, "Demoralizing Shout", "debuff", "target", 74],
];

// [daysAgo, hour, kind, outcome, zone, encounter|null, enemies, seconds, dps, dtps, hps, deaths, tags, extras]
// enemies: [npcId, name, level, count, maxHp, [[spellId, name, share]]]
const RIVENDARE = [10440, "Baron Rivendare", 62, 1, 72000, [[0, "Melee", 0.7], [15708, "Mortal Strike", 0.2], [17467, "Unholy Aura", 0.1]]];
const RAMSTEIN = [10439, "Ramstein the Gorger", 61, 1, 58000, [[0, "Melee", 0.85], [17307, "Knockout", 0.15]]];
const GANDLING = [1853, "Darkmaster Gandling", 61, 1, 60000, [[0, "Melee", 0.4], [18702, "Curse of the Darkmaster", 0.25], [17950, "Shadow Portal", 0.35]]];
const RAS = [10508, "Ras Frostwhisper", 62, 1, 52000, [[0, "Melee", 0.45], [18099, "Chill Nova", 0.3], [8398, "Frostbolt Volley", 0.25]]];
const WYRMTHALAK = [9568, "Overlord Wyrmthalak", 62, 1, 50000, [[0, "Melee", 0.8], [15284, "Cleave", 0.2]]];
const SKELETONS = [10390, "Skeletal Guardian", 59, 6, 4200, [[0, "Melee", 0.75], [16249, "Arcane Bolt", 0.25]]];
const ACOLYTES = [10391, "Skeletal Berserker", 59, 5, 4400, [[0, "Melee", 1]]];
const NECROMANCERS = [10478, "Splintered Skeleton", 59, 4, 3900, [[0, "Melee", 0.6], [12739, "Shadow Bolt", 0.4]]];
const SPIRE_ORCS = [9583, "Bloodaxe Veteran", 60, 4, 6200, [[0, "Melee", 0.8], [15496, "Cleave", 0.2]]];
const GHOULS = [8531, "Gibbering Ghoul", 56, 2, 3400, [[0, "Melee", 1]]];
const SKULLS = [8521, "Blighted Horror", 57, 1, 3800, [[0, "Melee", 0.7], [12541, "Ghoul Rot", 0.3]]];

const PLAN = [
  // The previous 30 days: a little weaker, so the trend has something to show.
  [52, 20, "dungeon_trash", "victory", STRAT, null, [SKELETONS], 48, 318, 402, 12, 0, ["multi_target", "tanking"]],
  [49, 21, "boss", "kill", STRAT, ["Ramstein the Gorger", 478], [RAMSTEIN], 96, 296, 520, 18, 0, ["single_target", "tanking"]],
  [44, 19, "boss", "wipe", STRAT, ["Baron Rivendare", 484], [RIVENDARE], 71, 281, 688, 0, 1, ["single_target", "tanking"]],
  [41, 22, "solo", "victory", EPL, null, [GHOULS], 22, 241, 96, 0, 0, ["multi_target", "farming"]],
  [36, 20, "boss", "kill", SCHOLO, ["Ras Frostwhisper", 456], [RAS], 88, 302, 548, 24, 0, ["single_target", "tanking"]],
  // The last 30 days.
  [27, 20, "dungeon_trash", "victory", SCHOLO, null, [NECROMANCERS], 41, 344, 386, 0, 0, ["multi_target", "tanking"]],
  [27, 21, "boss", "kill", SCHOLO, ["Darkmaster Gandling", 463], [GANDLING], 112, 331, 497, 30, 0, ["single_target", "tanking"]],
  [22, 19, "solo", "victory", EPL, null, [SKULLS], 14, 262, 78, 0, 0, ["single_target", "farming"]],
  [19, 20, "dungeon_trash", "victory", LBRS, null, [SPIRE_ORCS], 53, 351, 441, 0, 0, ["multi_target", "tanking"]],
  [19, 21, "boss", "kill", LBRS, ["Overlord Wyrmthalak", 270], [WYRMTHALAK], 79, 338, 506, 0, 0, ["single_target", "tanking"]],
  [14, 20, "dungeon_trash", "death", STRAT, null, [ACOLYTES], 37, 329, 712, 0, 1, ["multi_target", "tanking"]],
  [14, 21, "boss", "kill", STRAT, ["Ramstein the Gorger", 478], [RAMSTEIN], 89, 347, 488, 0, 0, ["single_target", "tanking"]],
  [9, 19, "boss", "wipe", STRAT, ["Baron Rivendare", 484], [RIVENDARE], 64, 322, 731, 0, 1, ["single_target", "tanking"], { missingEnd: true }],
  [9, 20, "boss", "kill", STRAT, ["Baron Rivendare", 484], [RIVENDARE], 118, 356, 563, 21, 0, ["single_target", "tanking"]],
  [5, 21, "dungeon_trash", "victory", SCHOLO, null, [SKELETONS], 45, 372, 395, 0, 0, ["multi_target", "tanking"]],
  [4, 22, "solo", "victory", EPL, null, [GHOULS], 19, 268, 104, 0, 0, ["multi_target", "farming"]],
  [2, 20, "boss", "kill", SCHOLO, ["Ras Frostwhisper", 456], [RAS], 81, 361, 529, 0, 0, ["single_target", "tanking"]],
  [1, 21, "dungeon_trash", "victory", LBRS, null, [SPIRE_ORCS], 49, 366, 428, 0, 0, ["multi_target", "tanking"]],
];

// [itemId, unit buyout in copper]: weapons for Casey, leveling gear for
// Caseyheals. The last three were seen a day and a half ago (stale prices).
const LISTINGS = [
  [13361, 1_850_000], [18683, 1_200_000], [13372, 950_000], [13163, 2_400_000], [12590, 4_500_000],
  [9479, 180_000], [11626, 95_000], [17713, 320_000], [12793, 140_000], [11662, 60_000], [11675, 85_000],
];
const STALE = [[13404, 210_000], [17780, 3_800_000], [12592, 6_200_000]];

function seedMarket(db, character, nowSeconds) {
  const marketKey = clientMarketKey({ region: character.region, realm: character.realm, faction: "alliance" });
  if (!marketKey) return 0;
  const market = { marketKey, kind: "client_house", region: marketKey.split(":")[1], realm: character.realm, faction: "alliance", name: `${character.realm} Alliance (in-game)` };
  const listing = ([itemId, unit]) => ({ itemKey: `i:${itemId}`, itemId, minUnitBuyout: unit, typicalUnitBuyout: Math.round(unit * 1.1), maxUnitBuyout: unit * 2,
    minUnitBid: null, quantity: 1, listings: 1, bidOnlyListings: 0 });
  recordMarketSnapshotInDatabase(db, { market, sourceType: "addon_scan", sourceId: "dev-combat-seed-old", coverage: "items", observedAt: nowSeconds - 36 * 3600, now: nowSeconds,
    items: STALE.map(listing) });
  recordMarketSnapshotInDatabase(db, { market, sourceType: "addon_scan", sourceId: "dev-combat-seed", coverage: "items", observedAt: nowSeconds - 3 * 3600, now: nowSeconds,
    items: LISTINGS.map(listing) });
  return LISTINGS.length + STALE.length;
}

function hex(value, length) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, length);
}

function encounterFor(plan, index, character, dayStartMs) {
  const [daysAgo, hour, kind, outcome, zone, boss, enemies, seconds, dps, dtps, hps, deaths, tags, extras = {}] = plan;
  const startMs = dayStartMs - daysAgo * DAY_MS + hour * 3_600_000 + (Number.parseInt(hex(`m${index}`, 4), 16) % 3_000_000);
  const durationMs = seconds * 1000 + (index * 137) % 1000;
  const damageDone = Math.round(dps * durationMs / 1000);
  const damageTaken = Math.round(dtps * durationMs / 1000);
  const healingDone = Math.round(hps * durationMs / 1000);
  const abilities = ROTATION.map(([spellId, name, share, avg]) => {
    const damage = Math.round(damageDone * share);
    const hits = Math.max(1, Math.round(damage / avg));
    const crits = Math.round(hits * 0.14);
    const misses = Math.round(hits * 0.06);
    return { spellId, name, casts: spellId === 6603 ? 0 : hits + misses, hits, crits, misses, damage, healing: 0, pet: false };
  });
  if (healingDone) abilities.push({ spellId: 17534, name: "Major Healing Potion", casts: 1, hits: 1, crits: 0, misses: 0, damage: 0, healing: healingDone, pet: false });
  const incoming = enemies.flatMap(([npcId, , , , , spells]) => spells.map(([spellId, name, share]) => {
    const damage = Math.round(damageTaken * share / enemies.length);
    const hits = Math.max(1, Math.round(damage / (spellId === 0 ? 420 : 900)));
    return { spellId, name, npcId, hits, damage, max: Math.round((damage / hits) * 1.6), avoided: spellId === 0 ? Math.round(hits * 0.35) : 0, crushing: 0 };
  })).sort((a, b) => b.damage - a.damage);
  const deathEvents = deaths ? [{ atMs: Math.round(durationMs * 0.9), killingSpellId: incoming[0].spellId === 0 && incoming[1] ? incoming[1].spellId : incoming[0].spellId,
    killerNpcId: enemies[0][0], overkill: 640 + index * 11 }] : [];
  const missingEnd = Boolean(extras.missingEnd);
  return {
    encounterKey: `ce-${hex(`${character.raw_character_id}|${startMs}`, 24)}`,
    startedAt: new Date(startMs).toISOString(),
    endedAt: new Date(startMs + durationMs).toISOString(),
    durationMs,
    kind,
    tags,
    outcome,
    encounter: boss ? { encounterId: boss[1], name: boss[0], difficultyId: 1, groupSize: 5 } : null,
    zone,
    dungeonRunId: null,
    player: { level: 60, classId: 1, specId: null, role: "tank", gear: [], talentsDigest: null },
    party: kind === "solo" ? { size: 1, roles: { tank: 1, healer: 0, damage: 0 }, classIds: [1] }
      : { size: 5, roles: { tank: 1, healer: 1, damage: 3 }, classIds: [1, 5, 8, 4, 9] },
    targets: { max: enemies.reduce((sum, enemy) => sum + enemy[3], 0), weightedAvg: kind === "dungeon_trash" ? 3.4 : 1 },
    totals: {
      damageDone, healingDone, overhealing: 0, absorbsDone: 0, damageTaken,
      mitigated: { absorbed: 0, blocked: Math.round(damageTaken * 0.08), resisted: Math.round(damageTaken * 0.02) },
      avoided: { dodge: 9 + (index % 5), parry: 7 + (index % 4), miss: 4, block: 11 + (index % 6), immune: 0 },
      deaths, interrupts: kind === "boss" ? 2 : 0, dispels: 0,
    },
    rates: { dps, hps, dtps },
    abilities,
    incoming,
    enemies: enemies.map(([npcId, name, level, count, maxHp, spells]) => ({
      npcId, name, count, level, maxHp, killed: outcome === "wipe" || outcome === "death" ? 0 : count,
      damageTaken: Math.round(damageDone / enemies.length),
      casts: spells.filter(([spellId]) => spellId).map(([spellId]) => ({ spellId, count: 3 + (index % 4), interrupted: kind === "boss" ? 1 : 0 })),
    })),
    auras: AURAS.map(([spellId, name, auraKind, on, uptimePct]) => ({ spellId, name, kind: auraKind, on, uptimePct: Math.max(0, uptimePct - (index % 7)), applications: 1 + (index % 3) })),
    resources: [{ powerType: 1, gained: Math.round(seconds * 6.5), spent: Math.round(seconds * 6.1), wasted: Math.round(seconds * 0.3) }],
    sequence: { opener: [2565, 11597, 23925, 11601, 11597, 11567], bigrams: [[23925, 11601, 6], [11601, 11597, 5], [11597, 23925, 4]], gapMs: { p50: 1500, p90: 2600 } },
    deathEvents,
    completeness: { missingStart: false, missingEnd, advanced: true, playerIdentified: true, linesParsed: 1800 + seconds * 40, linesUnparsed: index % 3, truncated: 0 },
    provenance: "observed",
  };
}

export function seedDevelopmentCombat({ now = Date.now(), logger = console } = {}) {
  if (process.env.NODE_ENV === "production") throw new Error("Development combat data cannot be seeded in production.");
  const character = withGuildDatabase((db) => db.prepare(`SELECT raw_character_id, installation_id, realm, region FROM guildweaver_character_aliases
    WHERE member_id = ? AND character_name = ? ORDER BY last_seen_at DESC LIMIT 1`).get(MEMBER, CHARACTER));
  if (!character) {
    logger.log(`No ${CHARACTER} for ${MEMBER} yet: run npm run dev:seed (or dev:seed:characters) first.`);
    return { encounters: 0 };
  }
  const deviceId = readGuildweaverDevices(MEMBER).find((device) => !device.revokedAt)?.id;
  const dayStartMs = Math.floor(now / DAY_MS) * DAY_MS;
  const encounters = PLAN.map((plan, index) => encounterFor(plan, index, character, dayStartMs));
  const batchId = `cb-${hex(`${character.raw_character_id}|${encounters.map((entry) => entry.encounterKey).sort().join(",")}`, 16)}`;
  const envelope = {
    schemaVersion: 1, eventType: "combat_encounter_batch", payloadSchemaVersion: 1, capturedAt: Math.floor(now / 1000),
    characterId: character.raw_character_id, installationId: character.installation_id, realm: character.realm, region: character.region, locale: "enUS",
    gameBuild: { version: "1.60.1", build: "71139" }, addon: { name: "guildweaver-bridge", version: "0.10.0" },
    payload: { batchId, log: { combatLogVersion: 22, advanced: true, buildVersion: "1.60.1", projectId: 0 }, encounters },
  };
  const result = ingestTelemetry({ deviceId, memberId: MEMBER, idempotencyKey: `dev-combat:${batchId}`,
    body: { streamKey: `combat:${character.raw_character_id}:${batchId}`, kind: "event", revision: 1, envelope },
    receivedAt: new Date(now).toISOString() });
  if (result.status === "invalid") throw new Error(`Seed combat batch is invalid: ${result.error}`);
  // Anchored to today's start, so a re-run records the same snapshots again.
  const listed = withGuildTransaction((db) => seedMarket(db, character, Math.floor(dayStartMs / 1000)));
  logger.log(`Combat seed: ${result.status} (${encounters.length} encounters in the batch) and ${listed} auction prices for ${CHARACTER} (${MEMBER}).`);
  return { status: result.status, encounters: encounters.length, listed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  dotenv.config();
  try {
    if (process.env.NODE_ENV === "production") throw new Error("Development seed data cannot run in production.");
    await ensureRuntimeDataDirectory();
    initializeGuildData();
    seedDevelopmentCombat();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
