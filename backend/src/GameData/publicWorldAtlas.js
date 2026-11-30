import { Router } from "express";

import { withGuildDatabase } from "../Data/database.js";
import { economicSourceKey, slug } from "../Economy/economicObservationModel.js";
import { observedRate } from "../Economy/farmingStatistics.js";
import { publicRead, textInput } from "../PublicApi/publicApi.js";
import { gameInteger, gameText } from "./publicGameDataModel.js";

const SAMPLE_LIMIT = 25000;
const SOURCE_LIMIT = 150;
const POINT_LIMIT = 2500;
const OUTPUT_LIMIT = 100;
const GRID = 50;
const MIN_CONTRIBUTORS = 3;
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

function connection(db) {
  if (configured.has(db)) return;
  db.function("world_atlas_source", { deterministic: true }, (activity, discipline, kind, id, rawName, mapId, rawZone) => {
    const name = gameText(rawName);
    const zone = gameText(rawZone);
    if (!Object.hasOwn(SOURCE_KINDS, discipline) || !SOURCE_KINDS[discipline].includes(kind)) return null;
    if (discipline === "loot") return activity === "corpse_loot" && id > 0 ? `loot:creature:npc-${id}` : null;
    if (!name && !id && kind !== "fishing-water") return null;
    return economicSourceKey({ discipline, kind, name, objectId: id, npcId: discipline === "skinning" ? id : null, mapId, zone });
  });
  db.function("world_atlas_item_slug", { deterministic: true }, (name) => slug(gameText(name)));
  configured.add(db);
}

// Sample the public game-fact projection by row ID before filtering. This
// bounds work even for a world-wide query or a source with no observations.
const SAMPLE = `
  WITH sample AS MATERIALIZED (
    SELECT id, contributor_key, game_build, locale, activity, discipline, source_kind, source_id,
      source_name, map_id, x, y, position_kind, zone, instance_id, difficulty_id
    FROM game_loot_observations ORDER BY id DESC LIMIT ${SAMPLE_LIMIT}
  ), world AS MATERIALIZED (
    SELECT s.*, world_atlas_source(activity, discipline, source_kind, source_id, source_name, map_id, zone) AS source_key
    FROM sample s WHERE instance_id IS NULL AND discipline IN (${DISCIPLINES.map((discipline) => `'${discipline}'`).join(', ')})
  )
`;

const NAMES = `
  SELECT source_key, MAX(source_name) AS name
  FROM (
    SELECT source_key, source_name FROM scoped WHERE source_name <> ''
    GROUP BY source_key, source_name HAVING COUNT(DISTINCT contributor_key) >= ${MIN_CONTRIBUTORS}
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
    const scoped = `${SAMPLE}, scoped AS MATERIALIZED (SELECT * FROM world WHERE ${clauses.join(" AND ")})`;
    const rows = db.prepare(`${scoped}, names AS (${NAMES}), sources AS (
      SELECT source_key, MAX(discipline) AS discipline, MAX(source_id) AS sourceId, COUNT(*) AS observations
      FROM scoped GROUP BY source_key HAVING COUNT(DISTINCT contributor_key) >= ${MIN_CONTRIBUTORS}
      ORDER BY observations DESC, source_key LIMIT ${SOURCE_LIMIT + 1}
    )
      SELECT s.source_key AS sourceKey, s.discipline, s.sourceId, s.observations, names.name
      FROM sources s LEFT JOIN names ON names.source_key = s.source_key
      ORDER BY s.observations DESC, s.source_key
    `).all(...params);
    const sources = rows.slice(0, SOURCE_LIMIT).map(({ sourceId, ...row }) => ({
      ...row, name: gameText(row.name) || (row.discipline === "loot" ? `Creature ${sourceId}` : "Unknown resource"), zones: 0, icon: null,
    }));
    const points = sources.length ? db.prepare(`${scoped}
      SELECT source_key AS sourceKey, map_id AS mapId, position_kind,
        MIN(${GRID - 1}, CAST(x * ${GRID} AS INTEGER)) AS cellX,
        MIN(${GRID - 1}, CAST(y * ${GRID} AS INTEGER)) AS cellY, zone, COUNT(*) AS observations
      FROM scoped WHERE source_key IN (${sources.map(() => "?").join(",")})
        AND map_id > 0 AND x BETWEEN 0 AND 1 AND y BETWEEN 0 AND 1
      GROUP BY source_key, map_id, position_kind, difficulty_id, cellX, cellY, zone
      HAVING COUNT(DISTINCT contributor_key) >= ${MIN_CONTRIBUTORS}
      ORDER BY observations DESC, mapId, sourceKey, cellX, cellY, position_kind, difficulty_id, zone LIMIT ${POINT_LIMIT + 1}
    `).all(...params, ...sources.map(({ sourceKey }) => sourceKey)) : [];
    const zones = new Map();
    const sourceZones = new Map(sources.map((entry) => [entry.sourceKey, new Set()]));
    const publishedPoints = new Map();
    for (const { sourceKey, mapId, cellX, cellY, zone, observations } of points.slice(0, POINT_LIMIT)) {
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
      truncated: rows.length > SOURCE_LIMIT || points.length > POINT_LIMIT,
      zones: [...zones.values()].map((zone) => ({ ...zone, sources: zone.sources.size })),
      sources, points: [...publishedPoints.values()],
    };
  });
}

function readSource({ key, map }) {
  return withGuildDatabase((db) => {
    connection(db);
    const scoped = `${SAMPLE}, scoped AS MATERIALIZED (
      SELECT * FROM world WHERE source_key = ? AND (? IS NULL OR map_id = ?)
    )`;
    const params = [key, map, map];
    const summary = db.prepare(`${scoped}
      SELECT COUNT(*) AS observations, (SELECT name FROM (${NAMES})) AS name, MAX(source_id) AS sourceId,
        MAX(discipline) AS discipline, MAX(source_kind) AS kind FROM scoped
      HAVING COUNT(DISTINCT contributor_key) >= ${MIN_CONTRIBUTORS}
    `).get(...params);
    if (!summary) return null;
    const rows = db.prepare(`${scoped}
      SELECT out.item_id AS itemId, MAX(i.name) AS name, MAX(i.quality_id) AS qualityId,
        MAX(i.icon_file_id) AS iconFileDataId, COUNT(*) AS drops, SUM(out.quantity) AS quantity
      FROM scoped JOIN game_loot_outputs out ON out.observation_id = scoped.id
      LEFT JOIN public_game_items i ON i.item_id = out.item_id AND i.game_build = scoped.game_build AND i.locale = scoped.locale
      GROUP BY out.item_id HAVING COUNT(DISTINCT scoped.contributor_key) >= ${MIN_CONTRIBUTORS}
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
