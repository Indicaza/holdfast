import { withGuildDatabase } from "../Data/database.js";
import { lootSlotsByInstanceInDatabase, readLootDungeons } from "../Loot/lootCatalogRepository.js";
import { withAtlasList } from "./atlasRepository.js";
import { withEditorialSummary } from "./Editorial/editorialOverlay.js";
import { publishedViewsInDatabase } from "./Editorial/editorialPreview.js";

// The dungeon list: the observed loot catalog with the static atlas joined
// in. The catalog and its item slots only enrich the atlas, so when either
// cannot be read the atlas list is still served, the error is logged, and
// `degraded` names what is missing. The atlas itself failing still throws.
export function readDungeonList({ readCatalog = readLootDungeons, readSlots = () => withGuildDatabase((db) => lootSlotsByInstanceInDatabase(db)),
  readEditorial = () => withGuildDatabase((db) => publishedViewsInDatabase(db)) } = {}) {
  const degraded = [];
  let catalog = { schemaVersion: 1, revision: 0, dungeons: [] };
  try {
    catalog = readCatalog();
  } catch (error) {
    console.error("Unable to read the loot catalog; serving the dungeon atlas without it", error);
    degraded.push("catalog");
  }
  let slots = new Map();
  try {
    slots = readSlots();
  } catch (error) {
    console.error("Unable to read loot slots; serving the dungeon atlas without them", error);
    degraded.push("lootSlots");
  }
  // Published Dungeon Content Studio content (names, levels, card art).
  let editorial = new Map();
  try {
    editorial = readEditorial();
  } catch (error) {
    console.error("Unable to read published editorial content; serving the dungeon atlas without it", error);
    degraded.push("editorial");
  }
  const atlasList = withAtlasList(catalog, slots);
  const overlay = (entry) => withEditorialSummary(entry, editorial.get(Number(entry.instanceId)) || null);
  const list = { ...atlasList, dungeons: (atlasList.dungeons || []).map(overlay),
    ...(atlasList.atlasDungeons ? { atlasDungeons: atlasList.atlasDungeons.map(overlay) } : {}) };
  return degraded.length ? { ...list, degraded } : list;
}
