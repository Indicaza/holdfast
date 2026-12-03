import { withGuildDatabase } from "../Data/database.js";
import { referenceItem as referenceRecord, referenceItemFacts, referenceSourcesOf } from "../Atlas/referenceLoot.js";
import { pick } from "../PublicApi/publicApi.js";
import { CATALOG_FROM, catalogOrder, catalogWhere, categoryLabels, readCatalogFacets } from "./publicCatalog.js";
import { richerLines, tooltipRichness } from "../Items/tooltipRows.js";
import { gameInteger, gameText, publicItemDefinition, publishableSql } from "./publicGameDataModel.js";

function itemFromRow(row) {
  let detail;
  try { detail = publicItemDefinition(JSON.parse(row.definition_json), { base: row.definition_json !== "{}" }); } catch { detail = null; }
  const name = gameText(row.name) || `Item ${row.item_id}`;
  return { ...detail, itemId: row.item_id, name, qualityId: row.quality_id,
    iconFileDataId: row.icon_file_id, gameBuild: row.game_build, locale: row.locale };
}

// A batch lookup for base-item definitions uploaded by Forever clients.
// The Journal must not depend on the independently refreshed AH index.
// Each item comes from one capture: never merge lines from different builds.
export function observedItemDefinitionsInDatabase(db, itemIds) {
  const ids = [...new Set(itemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  const definitions = new Map();
  for (let start = 0; start < ids.length; start += 200) {
    const chunk = ids.slice(start, start + 200);
    const sql = "SELECT item_id, game_build, locale, definition_json FROM public_game_items WHERE item_id IN (" +
      chunk.map(() => "?").join(",") + ") AND definition_json <> '{}' ORDER BY (locale = 'en_US') DESC, captured_at DESC";
    // The newest capture in the best locale, unless an older one of that
    // locale describes more: a render cut short or still waiting for the
    // item's data never hides a complete one.
    for (const row of db.prepare(sql).all(...chunk)) {
      const known = definitions.get(row.item_id);
      if (known && known.locale !== row.locale) continue;
      let parsed;
      try { parsed = JSON.parse(row.definition_json); } catch { continue; }
      const item = publicItemDefinition(parsed, { base: true });
      if (!item || (known && richerLines(known.tooltipLines, item.tooltipLines) === known.tooltipLines)) continue;
      definitions.set(row.item_id, { ...item, gameBuild: row.game_build, locale: row.locale });
    }
  }
  return definitions;
}

export function publicGameScopes() {
  return withGuildDatabase((db) => ({ schemaVersion: 1, scopes: db.prepare(`SELECT game_build AS gameBuild, locale, COUNT(*) AS itemCount
    FROM public_game_items GROUP BY game_build, locale ORDER BY MAX(captured_at) DESC, game_build DESC, locale LIMIT 100`).all() }));
}

export function searchPublicItems({ gameBuild, locale, q = "", after = 0, limit = 40, quality = null, category = "", slot = "",
  minLevel = null, maxLevel = null, profession = null, records = "all", sort = "id" }) {
  return withGuildDatabase((db) => {
    const where = catalogWhere({ gameBuild, locale, q, quality, category, slot, minLevel, maxLevel, profession, records });
    const from = catalogOrder(db, { sort, q, after, gameBuild, locale });
    const rows = db.prepare(`SELECT p.*, m.item_class_id AS class_id, m.item_subclass_id AS subclass_id, m.inventory_type
      FROM ${CATALOG_FROM} WHERE ${where.sql} AND ${from.sql} ORDER BY ${from.order.sql} LIMIT ?`)
      .all(...where.params, ...from.params, ...from.order.params, limit + 1);
    const { total } = db.prepare(`SELECT COUNT(*) AS total FROM ${CATALOG_FROM} WHERE ${where.sql}`).get(...where.params);
    return { schemaVersion: 1, gameBuild, locale, total,
      items: rows.slice(0, limit).map((row) => ({ ...itemFromRow(row), category: categoryLabels(row) })),
      nextAfter: rows.length > limit ? rows[limit - 1].item_id : null };
  });
}

export function publicCatalogFacets({ gameBuild, locale }) {
  return withGuildDatabase((db) => {
    const { professions, ...facets } = readCatalogFacets(db, { gameBuild, locale });
    return { schemaVersion: 1, gameBuild, locale, ...facets,
      professions: professions.map(({ id, name }) => ({ id: gameInteger(id, 1), name: gameText(name, 80) }))
        .filter((entry) => entry.id && entry.name).sort((a, b) => a.name.localeCompare(b.name)) };
  });
}

function recipeFromRow(row) {
  let raw;
  try { raw = JSON.parse(row.definition_json); } catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return { recipeId: gameInteger(raw.recipeId, 1), name: gameText(raw.name) || `Recipe ${row.recipe_id}`, professionId: gameInteger(raw.professionId, 1),
    professionName: gameText(raw.professionName), craftedItemId: gameInteger(raw.craftedItemId, 1),
    minQuantity: gameInteger(raw.minQuantity, 1), maxQuantity: gameInteger(raw.maxQuantity, 1), requiredLevel: gameInteger(raw.requiredLevel),
    reagents: (Array.isArray(raw.reagents) ? raw.reagents : []).slice(0, 16).map((entry) => ({ itemId: gameInteger(entry?.itemId, 1),
      quantity: gameInteger(entry?.quantity, 1), optional: entry?.optional === true })).filter((entry) => entry.itemId && entry.quantity) };
}

function sourcesForItem(db, itemId, gameBuild, locale) {
  return db.prepare(`SELECT o.activity, o.discipline, o.source_kind AS kind, o.source_id AS sourceId,
    MAX(o.source_name) AS name, o.instance_id AS instanceId, MAX(o.instance_name) AS instanceName, o.difficulty_id AS difficultyId,
    o.map_id AS mapId, MAX(o.zone) AS zone, COUNT(*) AS observations, SUM(out.quantity) AS observedQuantity,
    MAX(out.is_quest_item) AS questLootObserved
    FROM game_loot_outputs out JOIN game_loot_observations o ON o.id = out.observation_id
    WHERE out.item_id = ? AND o.game_build = ? AND o.locale = ?
    GROUP BY o.activity, o.discipline, o.source_kind, o.source_id, CASE WHEN o.source_id IS NULL THEN o.source_name ELSE '' END,
      o.instance_id, o.difficulty_id, o.map_id
    ORDER BY observations DESC, sourceId, name LIMIT 51`).all(itemId, gameBuild, locale);
}

function locationsForItem(db, itemId, gameBuild, locale) {
  return db.prepare(`SELECT o.activity, o.discipline, o.source_kind AS kind, o.source_id AS sourceId,
    o.map_id AS mapId, o.instance_id AS instanceId, o.difficulty_id AS difficultyId, o.position_kind AS positionKind,
    MIN(49, CAST(o.x * 50 AS INTEGER)) AS cellX, MIN(49, CAST(o.y * 50 AS INTEGER)) AS cellY
    FROM game_loot_outputs out JOIN game_loot_observations o ON o.id = out.observation_id
    WHERE out.item_id = ? AND o.game_build = ? AND o.locale = ? AND o.map_id IS NOT NULL AND o.x IS NOT NULL AND o.y IS NOT NULL
    GROUP BY o.activity, o.discipline, o.source_kind, o.source_id, o.instance_id, o.difficulty_id, o.map_id, o.position_kind, cellX, cellY
    HAVING ${publishableSql("o")}
    ORDER BY COUNT(*) DESC, mapId, cellX, cellY LIMIT 100`).all(itemId, gameBuild, locale)
    .map(({ cellX, cellY, ...row }) => ({ ...row, x: (cellX + 0.5) / 50, y: (cellY + 0.5) / 50, cellSize: 0.02, coordinateSystem: "ui_map_normalized" }));
}

const REFERENCE_FACTS = ["slot", "itemLevel", "requiredLevel", "itemSubclass", "bindType", "classes", "armor", "weapon", "stats", "setName", "kind", "factSources"];

export function readPublicItem(itemId, { gameBuild, locale }) {
  return withGuildDatabase((db) => {
    const row = db.prepare("SELECT * FROM public_game_items WHERE item_id = ? AND game_build = ? AND locale = ?").get(itemId, gameBuild, locale);
    const referenceItem = row ? null : referenceItemFacts(itemId);
    if (!row && !referenceItem) return null;
    const item = row ? itemFromRow(row) : {
      itemId, gameBuild, locale, referenceOnly: true,
      ...pick(referenceItem, ["name", "qualityId", "iconFileDataId"]),
    };
    // No render of this item says anything yet: the reference record's facts,
    // marked as such, as the Dungeon Atlas shows them (never as the game's).
    const record = tooltipRichness(item.tooltipLines) > 1 ? null : referenceRecord(itemId);
    if (record) item.reference = pick(record, REFERENCE_FACTS);
    const createdBy = db.prepare("SELECT * FROM public_game_recipes WHERE crafted_item_id = ? AND game_build = ? AND locale = ? ORDER BY recipe_id LIMIT 51").all(itemId, gameBuild, locale);
    const usedBy = db.prepare(`SELECT DISTINCT r.* FROM public_game_recipes r JOIN public_game_recipe_reagents reagent
      ON reagent.recipe_id = r.recipe_id AND reagent.game_build = r.game_build AND reagent.locale = r.locale
      WHERE reagent.item_id = ? AND r.game_build = ? AND r.locale = ? ORDER BY r.recipe_id LIMIT 51`).all(itemId, gameBuild, locale);
    const sourceRows = sourcesForItem(db, itemId, gameBuild, locale);
    const sources = sourceRows.slice(0, 50).map((source) => ({ ...source, name: gameText(source.name), zone: gameText(source.zone),
      instanceName: gameText(source.instanceName), questLootObserved: Boolean(source.questLootObserved) }));
    const createdRecipes = createdBy.slice(0, 50).map(recipeFromRow).filter((recipe) => recipe?.recipeId && recipe.craftedItemId);
    const usedRecipes = usedBy.slice(0, 50).map(recipeFromRow).filter((recipe) => recipe?.recipeId && recipe.craftedItemId);
    const recipes = [...createdRecipes, ...usedRecipes];
    const referencedIds = [...new Set(recipes.flatMap((recipe) => [recipe.craftedItemId, ...recipe.reagents.map((entry) => entry.itemId)]))];
    const names = new Map(referencedIds.length ? db.prepare(`SELECT item_id, name FROM public_game_items
      WHERE game_build = ? AND locale = ? AND item_id IN (${referencedIds.map(() => "?").join(",")})`)
      .all(gameBuild, locale, ...referencedIds).map((entry) => [entry.item_id, gameText(entry.name)]) : []);
    const references = referencedIds.map((id) => ({ itemId: id, name: names.get(id) || `Item ${id}` }));
    const reference = referenceSourcesOf(itemId).filter((source) => source.sourceType !== "quest");
    const referenceSources = reference.slice(0, 50).map((source) => pick(source, ["instanceId", "dungeonName", "bossName", "npcId", "sourceType"]));
    return { schemaVersion: 1, item, sources, referenceSources, locations: locationsForItem(db, itemId, gameBuild, locale),
      createdBy: createdRecipes, usedBy: usedRecipes, references,
      truncated: { sources: sourceRows.length > 50, createdBy: createdBy.length > 50, usedBy: usedBy.length > 50, ...(reference.length > 50 ? { referenceSources: true } : {}) },
      evidence: { basis: "observed_loot_windows", dropRatesAvailable: false, verified: false,
        note: "These are client-reported sightings, not a complete drop table. Loot visibility and quest eligibility vary; missing items are not zero drops. Quantities describe loot offered, not items acquired." } };
  });
}
