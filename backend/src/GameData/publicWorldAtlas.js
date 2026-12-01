import { Router } from "express";

import { withGuildDatabase } from "../Data/database.js";
import { economicSourceKey, slug } from "../Economy/economicObservationModel.js";
import { observedRate } from "../Economy/farmingStatistics.js";
import { publicRead, textInput } from "../PublicApi/publicApi.js";
import { gameInteger, gameText, publishableSql } from "./publicGameDataModel.js";
import { worldAtlasCreatureType } from "./worldAtlasCreatureType.js";

// Observations read per request, shared evenly by the disciplines it covers.
const SAMPLE_LIMIT = 25000;
const SOURCE_LIMIT = 300;
const POINT_LIMIT = 5000;
const OUTPUT_LIMIT = 100;
const GRID = 50;
const SOURCE_KINDS = {
  herbalism: ["herb-node"],
  mining: ["ore-vein"],
  fishing: ["fishing-water", "fishing-pool"],
  skinning: ["creature"],
  loot: ["creature"],
};
const DISCIPLINES = Object.keys(SOURCE_KINDS);
const sourcePattern = /^[a-z0-9-]+(?::[a-z0-9-]+){2,3}$/;
const configured = new WeakSet();

function worldSourceKey(activity, discipline, kind, id, rawName, mapId, rawZone) {
  if (!Object.hasOwn(SOURCE_KINDS, discipline) || !SOURCE_KINDS[discipline].includes(kind)) return null;
  if (discipline === "loot") return activity === "corpse_loot" && id > 0 ? `loot:creature:npc-${id}` : null;
  const name = gameText(rawName);
  if (!name && !id && kind !== "fishing-water") return null;
  return economicSourceKey({ discipline, kind, name, objectId: id, npcId: discipline === "skinning" ? id : null, mapId, zone: gameText(rawZone) });
}

// Thousands of observations share each key, and it is slow to build.
const SOURCE_KEY_CACHE_LIMIT = 10000;
const sourceKeyCache = new Map();

function cachedWorldSourceKey(...identity) {
  const cacheKey = identity.join("\u0000");
  let key = sourceKeyCache.get(cacheKey);
  if (key === undefined) {
    key = worldSourceKey(...identity);
    if (sourceKeyCache.size >= SOURCE_KEY_CACHE_LIMIT) sourceKeyCache.clear();
    sourceKeyCache.set(cacheKey, key);
  }
  return key;
}

function connection(db) {
  if (configured.has(db)) return;
  // SQLite needs the argument count, which a rest parameter does not give.
  db.function("world_atlas_source", { deterministic: true }, (activity, discipline, kind, id, name, mapId, zone) =>
    cachedWorldSourceKey(activity, discipline, kind, id, name, mapId, zone));
  db.function("world_atlas_item_slug", { deterministic: true }, (name) => slug(gameText(name)));
  configured.add(db);
}

// The disciplines a request can have results in.
function requestedDisciplines(discipline, sourceKeys) {
  if (discipline) return [discipline];
  const fromSources = DISCIPLINES.filter((entry) => sourceKeys.some((key) => key.startsWith(`${entry}:`)));
  return fromSources.length ? fromSources : DISCIPLINES;
}

const sampleLimit = (disciplines) => Math.floor(SAMPLE_LIMIT / disciplines.length);

// The newest open-world observations of each discipline, read through
// game_loot_observations_world_idx. This bounds the work of any request, and
// keeps one busy discipline (creature loot, above all) or dungeon runs from
// using up another's share. Disciplines are ours, never request text.
//
// A herb or vein reported without its name joins the named one with the same
// object, as it does on the signed-in map.
function sampleSql(disciplines) {
  const newest = disciplines.map((discipline) => `SELECT * FROM (
      SELECT id, contributor_key, game_build, locale, activity, discipline, source_kind, source_id,
        source_name, map_id, x, y, position_kind, zone, difficulty_id
      FROM game_loot_observations WHERE discipline = '${discipline}' AND instance_id IS NULL
      ORDER BY id DESC LIMIT ${sampleLimit(disciplines)}
    )`);
  return `
    WITH sample AS MATERIALIZED (${newest.join(" UNION ALL ")}),
    object_names AS MATERIALIZED (
      SELECT source_kind AS kind, source_id AS objectId, locale AS nameLocale, MAX(source_name) AS objectName
      FROM sample WHERE source_kind IN ('herb-node', 'ore-vein') AND source_id > 0 AND source_name <> ''
      GROUP BY source_kind, source_id, locale
    ), named AS (
      SELECT id, contributor_key, game_build, locale, activity, discipline, source_kind, source_id,
        COALESCE(NULLIF(source_name, ''), objectName, '') AS source_name, map_id, x, y, position_kind, zone, difficulty_id
      FROM sample LEFT JOIN object_names
        ON source_name = '' AND kind = source_kind AND objectId = source_id AND nameLocale = locale
    ), world AS MATERIALIZED (
      SELECT named.*, world_atlas_source(activity, discipline, source_kind, source_id, source_name, map_id, zone) AS source_key
      FROM named
    )
  `;
}

const NAMES = `
  SELECT source_key, MAX(source_name) AS name
  FROM (
    SELECT source_key, source_name FROM scoped WHERE source_name <> ''
    GROUP BY source_key, source_name HAVING ${publishableSql("scoped")}
  ) GROUP BY source_key
`;

const optional = (parse, fallback) => (value) => value === undefined ? fallback : parse(value);
const itemId = (value) => {
  const match = /^(?:item:|i:)?(\d{1,10})$/.exec(value);
  return match ? gameInteger(match[1], 1) ?? undefined : undefined;
};
const itemFilter = (value) => itemId(value) ??
  (/^name:[a-z0-9-]{1,160}$/.test(value) ? value.slice(5) : undefined);
const sourceKey = (value) => value.length <= 240 && sourcePattern.test(value) ? value : undefined;
const sourceKeys = (value) => {
  if (value.length > 12049) return undefined;
  const keys = value.split(",");
  return keys.length <= 50 && keys.every(sourceKey) ? [...new Set(keys)] : undefined;
};

function readMap({ discipline, source, item, q }) {
  return withGuildDatabase((db) => {
    connection(db);
    const clauses = ["source_key IS NOT NULL"];
    const params = [];
    if (discipline) { clauses.push("discipline = ?"); params.push(discipline); }
    if (source.length) {
      clauses.push(`source_key IN (${source.map(() => "?").join(",")})`);
      params.push(...source);
    }
    if (item) {
      clauses.push(typeof item === "number"
        ? "EXISTS (SELECT 1 FROM game_loot_outputs out WHERE out.observation_id = world.id AND out.item_id = ?)"
        : `EXISTS (SELECT 1 FROM game_loot_outputs out JOIN public_game_items i
            ON i.item_id = out.item_id AND i.game_build = world.game_build AND i.locale = world.locale
          WHERE out.observation_id = world.id AND world_atlas_item_slug(i.name) = ?)`);
      params.push(item);
    }
    if (q) {
      clauses.push(`(instr(lower(source_name), lower(?)) > 0 OR EXISTS (
        SELECT 1 FROM game_loot_outputs out JOIN public_game_items i
          ON i.item_id = out.item_id AND i.game_build = world.game_build AND i.locale = world.locale
        WHERE out.observation_id = world.id AND instr(lower(i.name), lower(?)) > 0
      ))`);
      params.push(q, q);
    }
    const disciplines = requestedDisciplines(discipline, source);
    const scoped = `${sampleSql(disciplines)}, scoped AS MATERIALIZED (SELECT * FROM world WHERE ${clauses.join(" AND ")})`;
    // Sources and their cells come from one statement, so the sample is read
    // once. Every discipline's busiest sources come first, then their next
    // ones, so the many creatures never crowd out herbs and veins. Likewise
    // every source's busiest cells, so a common resource never uses up a rare
    // one's.
    const rows = db.prepare(`${scoped}, names AS (${NAMES}), publishable AS (
      SELECT source_key, MAX(discipline) AS discipline, MAX(source_id) AS sourceId, COUNT(*) AS observations
      FROM scoped GROUP BY source_key HAVING ${publishableSql("scoped")}
    ), ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY discipline ORDER BY observations DESC, source_key) AS disciplineRank FROM publishable
    ), sources AS MATERIALIZED (
      SELECT *, ROW_NUMBER() OVER (ORDER BY disciplineRank, observations DESC, source_key) AS position
      FROM ranked ORDER BY position LIMIT ${SOURCE_LIMIT + 1}
    ), cells AS (
      SELECT source_key, map_id, position_kind, difficulty_id,
        MIN(${GRID - 1}, CAST(x * ${GRID} AS INTEGER)) AS cellX,
        MIN(${GRID - 1}, CAST(y * ${GRID} AS INTEGER)) AS cellY, zone, COUNT(*) AS observations
      FROM scoped WHERE source_key IN (SELECT source_key FROM sources WHERE position <= ${SOURCE_LIMIT})
        AND map_id > 0 AND x BETWEEN 0 AND 1 AND y BETWEEN 0 AND 1
      GROUP BY source_key, map_id, position_kind, difficulty_id, cellX, cellY, zone
      HAVING ${publishableSql("scoped")}
    ), ranked_cells AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY source_key
        ORDER BY observations DESC, map_id, cellX, cellY, position_kind, difficulty_id, zone) AS sourceRank FROM cells
    ), points AS (
      SELECT * FROM ranked_cells ORDER BY sourceRank, observations DESC, source_key LIMIT ${POINT_LIMIT + 1}
    )
      SELECT 'source' AS kind, position, sources.source_key AS sourceKey, observations, discipline, sourceId, name,
        NULL AS mapId, NULL AS cellX, NULL AS cellY, NULL AS zone
      FROM sources LEFT JOIN names ON names.source_key = sources.source_key
      UNION ALL
      SELECT 'point', ROW_NUMBER() OVER (ORDER BY sourceRank, observations DESC, source_key), source_key, observations, NULL, NULL, NULL, map_id, cellX, cellY, zone FROM points
    `).all(...params);
    const sourceRows = rows.filter((row) => row.kind === "source");
    const pointRows = rows.filter((row) => row.kind === "point");
    const points = pointRows.filter((row) => row.position <= POINT_LIMIT);
    const sources = sourceRows.filter((row) => row.position <= SOURCE_LIMIT).map(({ sourceKey, discipline: sourceDiscipline, observations, sourceId, name }) => ({
      sourceKey, discipline: sourceDiscipline, observations,
      name: gameText(name) || (sourceDiscipline === "loot" ? `Creature ${sourceId}` : "Unknown resource"), zones: 0, icon: null,
      ...(sourceDiscipline === "loot" ? { creatureType: worldAtlasCreatureType(sourceId, gameText(name) || "") } : {}),
    })).sort((left, right) => right.observations - left.observations || (left.sourceKey < right.sourceKey ? -1 : 1));
    const zones = new Map();
    const sourceZones = new Map(sources.map((entry) => [entry.sourceKey, new Set()]));
    const publishedPoints = new Map();
    for (const { sourceKey, mapId, cellX, cellY, zone, observations } of points) {
      const zoneEntry = zones.get(mapId) || { mapId, zone: gameText(zone) || null, observations: 0, sources: new Set() };
      zoneEntry.observations += observations;
      zoneEntry.sources.add(sourceKey);
      zones.set(mapId, zoneEntry);
      sourceZones.get(sourceKey).add(mapId);
      const key = `${sourceKey}/${mapId}/${cellX}/${cellY}`;
      const point = publishedPoints.get(key) || { sourceKey, mapId, x: (cellX + 0.5) / GRID, y: (cellY + 0.5) / GRID, observations: 0 };
      point.observations += observations;
      publishedPoints.set(key, point);
    }
    for (const entry of sources) entry.zones = sourceZones.get(entry.sourceKey).size;
    return {
      schemaVersion: 1, coordinateSystem: "ui_map_normalized", grid: 1 / GRID,
      truncated: sourceRows.length > SOURCE_LIMIT || pointRows.length > POINT_LIMIT,
      zones: [...zones.values()].map((zone) => ({ ...zone, sources: zone.sources.size })),
      sources, points: [...publishedPoints.values()],
    };
  });
}

function readSource({ key, map }) {
  return withGuildDatabase((db) => {
    connection(db);
    const scoped = `${sampleSql(requestedDisciplines("", [key]))}, scoped AS MATERIALIZED (
      SELECT * FROM world WHERE source_key = ? AND (? IS NULL OR map_id = ?)
    )`;
    const params = [key, map, map];
    const summary = db.prepare(`${scoped}
      SELECT COUNT(*) AS observations, (SELECT name FROM (${NAMES})) AS name, MAX(source_id) AS sourceId,
        MAX(discipline) AS discipline, MAX(source_kind) AS kind FROM scoped
      HAVING ${publishableSql("scoped")}
    `).get(...params);
    if (!summary) return null;
    const rows = db.prepare(`${scoped}
      SELECT out.item_id AS itemId, MAX(i.name) AS name, MAX(i.quality_id) AS qualityId,
        MAX(i.icon_file_id) AS iconFileDataId, COUNT(*) AS drops, SUM(out.quantity) AS quantity
      FROM scoped JOIN game_loot_outputs out ON out.observation_id = scoped.id
      LEFT JOIN public_game_items i ON i.item_id = out.item_id AND i.game_build = scoped.game_build AND i.locale = scoped.locale
      GROUP BY out.item_id HAVING ${publishableSql("scoped")}
      ORDER BY drops DESC, out.item_id LIMIT ${OUTPUT_LIMIT + 1}
    `).all(...params);
    const dropRatesAvailable = summary.discipline !== "loot";
    const outputs = rows.slice(0, OUTPUT_LIMIT).map(({ itemId: id, name, ...row }) => ({
      ...row, itemId: id, itemKey: `item:${id}`, name: gameText(name) || `Item ${id}`,
      ...(dropRatesAvailable ? observedRate(row.drops, summary.observations) : {}),
    }));
    return {
      schemaVersion: 1,
      source: { sourceKey: key, name: gameText(summary.name) || (dropRatesAvailable ? "Unknown resource" : `Creature ${summary.sourceId}`),
        discipline: summary.discipline, kind: gameText(summary.kind) },
      summary: { observations: summary.observations },
      evidence: { dropRatesAvailable, basis: "observed_loot_windows" },
      truncated: rows.length > OUTPUT_LIMIT,
      outputs,
    };
  });
}

export function createPublicWorldAtlasRouter() {
  const router = Router();
  router.get("/map", publicRead("world_atlas_map", {
    query: {
      discipline: optional(textInput(new RegExp(`^(?:${DISCIPLINES.join("|")})$`)), ""),
      source: optional(sourceKeys, []),
      item: optional(itemFilter, null),
      q: optional(textInput(/^[^\x00-\x1f\x7f]{0,100}$/), ""),
    },
    read: readMap,
  }));
  router.get("/sources/:key", publicRead("world_atlas_source", {
    params: { key: sourceKey },
    query: { map: optional((value) => /^\d{1,10}$/.test(value) ? gameInteger(value, 1) ?? undefined : undefined, null) },
    read: readSource,
  }));
  return router;
}
