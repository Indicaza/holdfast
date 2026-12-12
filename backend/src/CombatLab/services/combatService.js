// Combat services (docs/combat-lab/contracts.md, C2). Plain functions
// `(ctx, input) => result`; REST (combatLabRouter.js) and MCP tools are thin
// adapters over them. Every read checks ownership itself: another account's
// character answers not_found, exactly like one that does not exist.

import { decodeSummary } from "../combatEncounterRepository.js";
import { ENCOUNTER_KINDS } from "../combatEncounterModel.js";
import {
  confidenceFor,
  decodeCursor,
  encodeCursor,
  invalidInput,
  notFound,
  pageLimit,
  requireOwnedCharacter,
  useDatabase,
} from "./context.js";

const ENCOUNTER_KEY = /^ce-[0-9a-f]{24}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS = 365;
const TOP_DEATHS = 5;
// A change in median DPS smaller than this is "flat".
const FLAT_TREND_PCT = 5;
// Fewer fights than this on either side of the comparison is no trend.
const MIN_TREND_SAMPLES = 3;

const ROW_COLUMNS = `id, encounter_key, started_at, ended_at, duration_ms, kind, outcome, tags, encounter_id, encounter_name,
  zone_instance_id, zone_name, dungeon_run_id, player_level, class_id, role, dps, hps, dtps, damage_done, healing_done,
  damage_taken, deaths, lines_parsed, lines_unparsed, truncated, missing_start, missing_end, advanced, player_identified,
  game_build, realm, observed_at, received_at`;

function parseTags(value) {
  try {
    const tags = JSON.parse(value);
    return Array.isArray(tags) ? tags : [];
  } catch {
    return [];
  }
}

function encounterRow(row) {
  return {
    encounterKey: row.encounter_key,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: Number(row.duration_ms),
    kind: row.kind,
    outcome: row.outcome,
    tags: parseTags(row.tags),
    encounter: row.encounter_id !== null || row.encounter_name ? { encounterId: row.encounter_id, name: row.encounter_name || null } : null,
    zone: row.zone_instance_id !== null || row.zone_name ? { instanceId: row.zone_instance_id, name: row.zone_name || null } : null,
    dungeonRunId: row.dungeon_run_id || null,
    player: { level: row.player_level, classId: row.class_id, role: row.role },
    rates: { dps: Number(row.dps), hps: Number(row.hps), dtps: Number(row.dtps) },
    totals: { damageDone: Number(row.damage_done), healingDone: Number(row.healing_done), damageTaken: Number(row.damage_taken), deaths: Number(row.deaths) },
    completeness: {
      missingStart: row.missing_start === 1, missingEnd: row.missing_end === 1, advanced: row.advanced === 1,
      playerIdentified: row.player_identified === 1, linesParsed: Number(row.lines_parsed),
      linesUnparsed: Number(row.lines_unparsed), truncated: Number(row.truncated),
    },
    gameBuild: row.game_build || null,
    realm: row.realm || null,
    observedAt: row.observed_at,
    receivedAt: row.received_at,
    provenance: "observed",
  };
}

function optionalKind(kind) {
  if (kind === undefined || kind === null || kind === "") return null;
  if (!ENCOUNTER_KINDS.includes(kind)) throw invalidInput(`kind must be one of ${ENCOUNTER_KINDS.join(", ")}`);
  return kind;
}

function optionalTime(value, field) {
  if (value === undefined || value === null || value === "") return null;
  const ms = Date.parse(String(value));
  if (!Number.isFinite(ms)) throw invalidInput(`${field} must be an ISO-8601 time`);
  return new Date(ms).toISOString();
}

/**
 * The character's encounters, newest first. `{ items, nextCursor }`; the
 * cursor is opaque and carries the last row's position.
 */
export function listEncounters(ctx, { characterId, kind, since, limit, cursor } = {}) {
  return useDatabase(ctx, (db) => {
    const character = requireOwnedCharacter(db, ctx, characterId);
    const wantKind = optionalKind(kind);
    const sinceIso = optionalTime(since, "since");
    const size = pageLimit(limit, { fallback: 10, max: 100 });
    const after = decodeCursor(cursor);
    if (after && (typeof after.s !== "string" || !Number.isSafeInteger(after.i))) throw invalidInput("cursor is not valid");

    const where = ["character_id = ?"];
    const params = [character.id];
    if (wantKind) { where.push("kind = ?"); params.push(wantKind); }
    if (sinceIso) { where.push("started_at >= ?"); params.push(sinceIso); }
    if (after) { where.push("(started_at < ? OR (started_at = ? AND id < ?))"); params.push(after.s, after.s, after.i); }
    const rows = db.prepare(`SELECT ${ROW_COLUMNS} FROM combat_encounters WHERE ${where.join(" AND ")}
      ORDER BY started_at DESC, id DESC LIMIT ?`).all(...params, size + 1);
    const page = rows.slice(0, size);
    const last = page.at(-1);
    return {
      items: page.map(encounterRow),
      nextCursor: rows.length > size && last ? encodeCursor({ s: last.started_at, i: Number(last.id) }) : null,
    };
  });
}

/** The full stored EncounterSummary, with the verified dungeonRunId. */
export function getEncounter(ctx, { characterId, encounterKey } = {}) {
  return useDatabase(ctx, (db) => {
    const character = requireOwnedCharacter(db, ctx, characterId);
    if (typeof encounterKey !== "string" || !ENCOUNTER_KEY.test(encounterKey)) throw notFound("encounter");
    const row = db.prepare(`SELECT ${ROW_COLUMNS}, summary_json FROM combat_encounters WHERE character_id = ? AND encounter_key = ?`)
      .get(character.id, encounterKey);
    if (!row) throw notFound("encounter");
    const summary = decodeSummary(row.summary_json) || {};
    return {
      ...summary,
      // Holdfast's checked link, never the Bridge's hint.
      dungeonRunId: row.dungeon_run_id || null,
      characterId: character.id,
      gameBuild: row.game_build || null,
      realm: row.realm || null,
      observedAt: row.observed_at,
      receivedAt: row.received_at,
      provenance: "observed",
    };
  });
}

// Linear interpolation between closest ranks (the usual definition), rounded
// to whole points per second, which is what the Bridge's rates carry.
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  return Math.round(sorted[low] + (sorted[high] - sorted[low]) * (rank - low));
}

function round(value, digits) {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function isComplete(row) {
  return row.missing_start === 0 && row.missing_end === 0 && row.player_identified === 1;
}

function rateSummary(rows, column) {
  const values = rows.map((row) => Number(row[column]));
  return { p50: percentile(values, 50), p90: percentile(values, 90) };
}

function trendFor(current, previous) {
  const now = percentile(current.map((row) => Number(row.dps)), 50);
  const before = percentile(previous.map((row) => Number(row.dps)), 50);
  if (now === null || before === null || before === 0 || current.length < MIN_TREND_SAMPLES || previous.length < MIN_TREND_SAMPLES) {
    return { previousCount: previous.length, previousDpsP50: before, dpsP50ChangePct: null, direction: null };
  }
  const change = Math.round(((now - before) / before) * 100);
  const direction = Math.abs(change) < FLAT_TREND_PCT ? "flat" : change > 0 ? "up" : "down";
  return { previousCount: previous.length, previousDpsP50: before, dpsP50ChangePct: change, direction };
}

function perHour(count, activeMs) {
  // Under a minute of combat says nothing about an hourly rate.
  return activeMs >= 60_000 ? round(count / (activeMs / 3_600_000), 2) : null;
}

// What killed the character: own deathEvents from each stored summary,
// grouped by spell and creature. Names come from the summary's incoming list.
function topDeaths(rows) {
  const counts = new Map();
  for (const row of rows) {
    if (!(Number(row.deaths) > 0)) continue;
    const summary = decodeSummary(row.summary_json);
    if (!summary) continue;
    const names = new Map((summary.incoming || []).map((entry) => [entry.spellId, entry.name]));
    const enemies = new Map((summary.enemies || []).map((entry) => [entry.npcId, entry.name]));
    for (const death of summary.deathEvents || []) {
      const key = `${death.killingSpellId}:${death.killerNpcId}`;
      const entry = counts.get(key) || {
        spellId: death.killingSpellId, name: names.get(death.killingSpellId) || null,
        npcId: death.killerNpcId || null, npcName: enemies.get(death.killerNpcId) || null, count: 0, kinds: new Set(),
      };
      entry.count += 1;
      entry.kinds.add(row.kind);
      counts.set(key, entry);
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || a.spellId - b.spellId)
    .slice(0, TOP_DEATHS)
    .map(({ kinds, ...entry }) => ({ ...entry, kinds: [...kinds].sort() }));
}

/**
 * How the character is doing over the last `days`: per encounter kind, the
 * sample size, median and 90th percentile rates, deaths per hour, a
 * confidence label and the median DPS trend against the window before.
 */
export function combatOverview(ctx, { characterId, days = 30, now = Date.now() } = {}) {
  const span = Number(days ?? 30);
  if (!Number.isInteger(span) || span < 1 || span > MAX_DAYS) throw invalidInput(`days must be a whole number from 1 to ${MAX_DAYS}`);
  return useDatabase(ctx, (db) => {
    const character = requireOwnedCharacter(db, ctx, characterId);
    const to = new Date(now).toISOString();
    const from = new Date(now - span * DAY_MS).toISOString();
    const previousFrom = new Date(now - 2 * span * DAY_MS).toISOString();
    const rows = db.prepare(`SELECT kind, started_at, duration_ms, dps, hps, dtps, deaths, missing_start, missing_end, player_identified,
        CASE WHEN deaths > 0 THEN summary_json END AS summary_json
      FROM combat_encounters WHERE character_id = ? AND started_at >= ? AND started_at < ?`).all(character.id, previousFrom, to);
    const current = rows.filter((row) => row.started_at >= from);
    const previous = rows.filter((row) => row.started_at < from);

    const byKind = ENCOUNTER_KINDS.map((kind) => {
      const sample = current.filter((row) => row.kind === kind);
      if (!sample.length) return null;
      const activeMs = sample.reduce((sum, row) => sum + Number(row.duration_ms), 0);
      const deaths = sample.reduce((sum, row) => sum + Number(row.deaths), 0);
      const completeRatio = sample.filter(isComplete).length / sample.length;
      return {
        kind,
        count: sample.length,
        activeMinutes: round(activeMs / 60_000, 1),
        completeRatio: round(completeRatio, 2),
        confidence: confidenceFor(sample.length, completeRatio),
        dps: rateSummary(sample, "dps"),
        hps: rateSummary(sample, "hps"),
        dtps: rateSummary(sample, "dtps"),
        deaths,
        deathsPerHour: perHour(deaths, activeMs),
        trend: trendFor(sample, previous.filter((row) => row.kind === kind)),
      };
    }).filter(Boolean);

    const activeMs = current.reduce((sum, row) => sum + Number(row.duration_ms), 0);
    const deaths = current.reduce((sum, row) => sum + Number(row.deaths), 0);
    const completeRatio = current.length ? current.filter(isComplete).length / current.length : 0;
    return {
      characterId: character.id,
      days: span,
      window: { from, to },
      encounters: current.length,
      activeMinutes: round(activeMs / 60_000, 1),
      deaths,
      deathsPerHour: perHour(deaths, activeMs),
      completeRatio: round(completeRatio, 2),
      confidence: confidenceFor(current.length, completeRatio),
      byKind,
      topDeaths: topDeaths(current),
      provenance: "observed",
    };
  });
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/** The actor's own characters, compact, with how many encounters each has. */
export function listMembersCharacters(ctx) {
  return useDatabase(ctx, (db) => {
    const cards = tableExists(db, "character_cards");
    const rows = db.prepare(`
      SELECT c.id, c.name AS character_name, c.class_name AS character_class, c.is_main,
        ${cards ? "k.name AS card_name, k.class_name AS card_class, k.level, k.realm, k.region, k.last_seen_at" : "NULL AS card_name, NULL AS card_class, NULL AS level, NULL AS realm, NULL AS region, NULL AS last_seen_at"},
        (SELECT COUNT(*) FROM combat_encounters e WHERE e.character_id = c.id) AS encounters,
        (SELECT MAX(e.started_at) FROM combat_encounters e WHERE e.character_id = c.id) AS last_encounter_at
      FROM characters c ${cards ? "LEFT JOIN character_cards k ON k.character_id = c.id" : ""}
      WHERE c.member_id = ?
      ORDER BY c.is_main DESC, last_encounter_at IS NULL, last_encounter_at DESC, ${cards ? "COALESCE(k.last_seen_at, '') DESC," : ""}
        c.name COLLATE NOCASE, c.id
    `).all(ctx.actor.memberId);
    return {
      items: rows.map((row) => ({
        characterId: row.id,
        name: row.card_name || row.character_name,
        className: row.card_class || row.character_class || null,
        level: Number(row.level) || null,
        realm: row.realm || null,
        region: row.region || null,
        isMain: row.is_main === 1,
        encounters: Number(row.encounters),
        lastEncounterAt: row.last_encounter_at || null,
      })),
    };
  });
}
