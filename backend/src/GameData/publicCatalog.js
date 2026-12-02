import { CATEGORY_TREE, categoryPath, categorySql, categoryTree, resolveCategory } from "../Market/marketCategories.js";

// How the public item catalog is organized: the Auction House's categories,
// and filters over the facts the website has. Rows are public_game_items `p`,
// joined to the website's item index, market_item_meta `m`, for their class,
// slot and required level. An item whose class, slot or level is unknown
// never matches a filter on it.

export const CATALOG_FROM = "public_game_items p LEFT JOIN market_item_meta m ON m.item_id = p.item_id";
export const CATALOG_SORTS = Object.freeze(["id", "name", "quality"]);
export const CATALOG_RECORDS = Object.freeze(["all", "resolved"]);
export const UNCLASSIFIED = "unclassified";

// Equipment slots by the game's Enum.InventoryType ids.
export const CATALOG_SLOTS = Object.freeze([
  ["head", "Head", [1]], ["neck", "Neck", [2]], ["shoulder", "Shoulder", [3]], ["back", "Back", [16]], ["chest", "Chest", [5, 20]],
  ["shirt", "Shirt", [4]], ["tabard", "Tabard", [19]], ["wrist", "Wrist", [9]], ["hands", "Hands", [10]], ["waist", "Waist", [6]],
  ["legs", "Legs", [7]], ["feet", "Feet", [8]], ["finger", "Finger", [11]], ["trinket", "Trinket", [12]], ["one-hand", "One-Hand", [13]],
  ["main-hand", "Main Hand", [21]], ["off-hand", "Off Hand", [14, 22, 23]], ["two-hand", "Two-Hand", [17]],
  ["ranged", "Ranged", [15, 25, 26]], ["relic", "Relic", [28]], ["ammo", "Ammo", [24]],
].map(([key, label, types]) => Object.freeze({ key, label, types })));

// "Item 12345" is stored for an item whose name nobody has reported.
const NAMED = "(p.name <> '' AND p.name <> 'Item ' || p.item_id)";
const RESOLVED = `(${NAMED} AND p.icon_file_id IS NOT NULL)`;
const ANY_CATEGORY = categorySql({ node: { rules: CATEGORY_TREE.flatMap((root) => root.rules) } });
// 1 for an item no category takes, or whose class is unknown; otherwise 0.
const UNCLASSIFIED_ROW = { sql: `NOT COALESCE(${ANY_CATEGORY.sql}, 0)`, params: ANY_CATEGORY.params };

// "armor/mail/chest", exactly as the tree's keys have it, or undefined.
export function catalogCategory(value = "") {
  if (value === "" || value === UNCLASSIFIED) return value;
  const keys = value.split("/");
  const resolved = keys.length <= 3 ? resolveCategory(...keys) : null;
  return resolved && !resolved.unknown && resolved.keys.join("/") === value ? value : undefined;
}

// The labels down an item's category path (["Armor", "Mail", "Chest"]), or [].
export function categoryLabels(row) {
  let level = CATEGORY_TREE;
  return categoryPath(row.class_id, row.subclass_id, row.inventory_type).map((key) => {
    const entry = level.find((candidate) => candidate.key === key);
    level = entry.children;
    return entry.label;
  });
}

// Recipes' professions come from stored JSON: one broken row must not fail
// the page.
const RECIPE_JSON = "CASE WHEN json_valid(r.definition_json) THEN r.definition_json ELSE '{}' END";
const PROFESSION_ID = `json_extract(${RECIPE_JSON}, '$.professionId')`;

export function catalogWhere({ gameBuild, locale, q, quality, category, slot, minLevel, maxLevel, profession, records }) {
  const clauses = ["p.game_build = ?", "p.locale = ?"];
  const params = [gameBuild, locale];
  const add = (sql, ...values) => { clauses.push(sql); params.push(...values); };
  if (quality !== null) add("p.quality_id = ?", quality);
  if (q) add("(p.name LIKE ? ESCAPE '\\' OR CAST(p.item_id AS TEXT) = ?)", `%${q.replace(/[\\%_]/g, "\\$&")}%`, q);
  // Browsing shows items with a name and an icon. A search also finds named
  // items without an icon, and an exact id finds any item.
  if (records === "resolved") {
    if (q) add(`(${NAMED} OR CAST(p.item_id AS TEXT) = ?)`, q);
    else add(RESOLVED);
  }
  if (category === UNCLASSIFIED) {
    add(UNCLASSIFIED_ROW.sql, ...UNCLASSIFIED_ROW.params);
  } else if (category) {
    const within = categorySql(resolveCategory(...category.split("/")));
    add(within.sql, ...within.params);
  }
  if (slot) {
    const { types } = CATALOG_SLOTS.find((entry) => entry.key === slot);
    add(`m.inventory_type IN (${types.map(() => "?").join(",")})`, ...types);
  }
  if (minLevel !== null) add("m.required_level >= ?", minLevel);
  if (maxLevel !== null) add("m.required_level <= ?", maxLevel);
  // Items a profession makes or uses, in this game version's recipes.
  if (profession !== null) {
    add(`p.item_id IN (
      SELECT r.crafted_item_id FROM public_game_recipes r WHERE r.game_build = ? AND r.locale = ? AND ${PROFESSION_ID} = ?
      UNION SELECT g.item_id FROM public_game_recipes r JOIN public_game_recipe_reagents g
        ON g.recipe_id = r.recipe_id AND g.game_build = r.game_build AND g.locale = r.locale
        WHERE r.game_build = ? AND r.locale = ? AND ${PROFESSION_ID} = ?)`,
    gameBuild, locale, profession, gameBuild, locale, profession);
  }
  return { sql: clauses.join(" AND "), params };
}

// Each sort ends in the item id, so a page can continue after any item.
const SORT_KEYS = {
  id: ["p.item_id"],
  name: ["p.name COLLATE NOCASE", "p.item_id"],
  quality: ["-COALESCE(p.quality_id, -1)", "p.name COLLATE NOCASE", "p.item_id"],
};

// The order, and the rows after item `after`, which need not match the
// filters itself. Browsing by name or rarity lists unclassified items last,
// so they never crowd out the rest; a search ranks them like any other item.
// An item this game version does not have starts over, except by id, where
// its place is known anyway.
export function catalogOrder(db, { sort, q, after, gameBuild, locale }) {
  const unclassifiedLast = !q && sort !== "id" ? [UNCLASSIFIED_ROW.sql] : [];
  const keyParams = unclassifiedLast.length ? UNCLASSIFIED_ROW.params : [];
  const keys = [...unclassifiedLast, ...SORT_KEYS[sort]];
  const order = { sql: keys.join(", "), params: keyParams };
  if (!after) return { order, sql: "1", params: [] };
  if (sort === "id") return { order, sql: "p.item_id > ?", params: [after] };
  const anchor = db.prepare(`SELECT ${keys.map((key, index) => `${key} AS k${index}`).join(", ")} FROM ${CATALOG_FROM}
    WHERE p.item_id = ? AND p.game_build = ? AND p.locale = ?`).get(...keyParams, after, gameBuild, locale);
  if (!anchor) return { order, sql: "1", params: [] };
  return { order, sql: `(${order.sql}) > (${keys.map(() => "?").join(", ")})`,
    params: [...keyParams, ...keys.map((_, index) => anchor[`k${index}`])] };
}

// What a game version's catalog can be filtered by. Category and slot counts
// are of resolved items, as browsing shows them.
export function readCatalogFacets(db, { gameBuild, locale }) {
  const scope = [gameBuild, locale];
  const totals = db.prepare(`SELECT COUNT(*) AS items, COALESCE(SUM(${RESOLVED}), 0) AS resolved
    FROM public_game_items p WHERE p.game_build = ? AND p.locale = ?`).get(...scope);
  const rows = db.prepare(`SELECT m.item_class_id AS classId, m.item_subclass_id AS subclassId, m.inventory_type AS inventoryType,
      COUNT(*) AS items, MIN(m.required_level) AS minLevel, MAX(m.required_level) AS maxLevel
    FROM ${CATALOG_FROM} WHERE p.game_build = ? AND p.locale = ? AND ${RESOLVED} GROUP BY 1, 2, 3`).all(...scope);
  const categories = categoryTree(rows);
  const levels = rows.filter((row) => row.maxLevel > 0);
  const professions = db.prepare(`SELECT ${PROFESSION_ID} AS id, MAX(json_extract(${RECIPE_JSON}, '$.professionName')) AS name
    FROM public_game_recipes r WHERE r.game_build = ? AND r.locale = ? GROUP BY 1`).all(...scope);
  return {
    items: totals.items,
    incomplete: totals.items - totals.resolved,
    categories,
    unclassified: totals.resolved - categories.reduce((sum, entry) => sum + entry.items, 0),
    slots: CATALOG_SLOTS.map(({ key, label, types }) => ({ key, label,
      items: rows.filter((row) => types.includes(row.inventoryType)).reduce((sum, row) => sum + row.items, 0) })).filter((entry) => entry.items),
    levels: levels.length ? { max: Math.max(...levels.map((row) => row.maxLevel)) } : null,
    professions,
  };
}
