// The Dungeon Atlas for anyone (docs/PUBLIC_GAME_DATA.md): the private
// responses' shapes (docs/dungeon-atlas-contract.md), so the same interface
// draws both, built only from public sources.
//
// The catalog is narrowed to public fields before the atlas is joined to it,
// so nothing private can reach the atlas through the join. Left out on
// purpose: anything about a player or character, players' runs, drop rates
// Guildweaver measured, capture times, the change log, and editors' notes
// on their own work.

import { Router } from "express";

import { withGuildDatabase } from "../Data/database.js";
import { gameText } from "../GameData/publicGameDataModel.js";
import { lootCatalogRevisionInDatabase, lootSlotsByInstanceInDatabase, readLootDungeonInDatabase, readLootDungeons } from "../Loot/lootCatalogRepository.js";
import { choiceInput, pick, publicRead, textInput } from "../PublicApi/publicApi.js";
import { atlasQuests, resolveDungeonId, withAtlasDetail, withAtlasWingDetail } from "./atlasRepository.js";
import { withBossPortraits } from "./bossPortraits.js";
import { readDungeonList } from "./dungeonList.js";
import { withEditorialDetail } from "./Editorial/editorialOverlay.js";
import { publishedViewInDatabase } from "./Editorial/editorialPreview.js";
import { withJournalMap } from "./journalMaps.js";

export const MAX_PUBLIC_SOURCES = 200;
export const MAX_PUBLIC_SOURCE_ITEMS = 200;

const LIST_FIELDS = ["schemaVersion", "revision", "dungeons", "atlasDungeons", "atlasWings", "degraded"];
const ENTRY_FIELDS = ["instanceId", "dungeonKey", "parentKey", "wing", "name", "instanceName", "type", "itemCount", "sourceCount"];
const SUMMARY_FIELDS = ["dungeonKey", "parentKey", "instanceId", "wing", "name", "wingEntries", "levelMin", "levelMax", "levelSource", "recommendedLevel",
  "zoneName", "zoneMapId", "entrance", "artworkUrl", "artFocus", "subtitle", "bossCount", "rareCount", "questCount", "sharedQuestCount", "kind",
  "origin", "coverage", "floorNames", "referenceLootCount", "referenceItemIds", "referenceSlots", "lootSlots", "bossNpcIds", "bossNames"];
const DETAIL_FIELDS = ["schemaVersion", "revision", "difficulties", "sources", "changes", "evidence", "wing", "truncated"];
const ATLAS_FIELDS = ["dungeonKey", "parentKey", "wing", "wingEntries", "wings", "name", "subtitle", "description", "kind", "origin", "coverage", "floorNames",
  "levelMin", "levelMax", "levelSource", "recommendedLevel", "zoneName", "zoneMapId", "entrance", "entrances", "entrancesShared", "artworkUrl",
  "maps", "floors", "unassigned", "creatures", "rares", "dungeonLoot", "unresolvedLoot", "quests", "referenceVersion", "provenance"];
const BOSS_FIELDS = ["encounterId", "npcId", "name", "atlasName", "catalogName", "order", "portraitUrl", "floorId", "mapPosition", "abilities", "strategy",
  "provenance", "loot", "referenceLoot", "foreverLoot", "unresolvedLoot", "description", "positioning", "interrupts", "dispels", "mechanics", "lootNotes"];
const EDITORIAL_FIELDS = ["revision", "tips", "preparation", "warnings", "groupComposition", "questNotes", "routeNotes", "attribution", "art"];
const MAP_FLOOR_FIELDS = ["floorId", "index", "name", "wing", "imageUrl", "width", "height", "attribution", "license"];
const ITEM_FIELDS = ["itemId", "itemKey", "name", "nameKnown", "qualityId", "iconFileDataId", "itemLevel", "requiredLevel", "itemClass", "itemSubclass",
  "slot", "equippable", "bindType", "sellPrice", "classes", "itemDefinition", "tooltip", "reference", "confidence", "difficultyIds"];
// How often and in which builds, never when.
const EVIDENCE_FIELDS = ["provenance", "status", "evidenceCount", "firstBuild", "lastBuild"];

const publicName = (entry) => gameText(entry.name) || `Instance ${entry.instanceId}`;
const publicInstance = (instance) => ({ ...pick(instance, ["instanceId", "type", "journalInstanceId"]), name: publicName(instance) });

function publicItem(item) {
  return { ...pick(item, ITEM_FIELDS), evidence: (item.evidence || []).map((line) => pick(line, EVIDENCE_FIELDS)) };
}

// A source's name is what a player's client reported, and a boss's key holds
// it too: game text, or neither.
function publicSource(source, index) {
  const name = source.name === null ? null : gameText(source.name);
  return {
    ...pick(source, ["kind", "boss", "npcIds", "encounterIds"]),
    key: name === "" ? `source:${index}` : source.key,
    name: name === "" ? "Unknown source" : name,
    items: source.items.slice(0, MAX_PUBLIC_SOURCE_ITEMS).map(publicItem),
  };
}

// A catalog detail's public fields, or null when the catalog has no such dungeon.
function publicCatalogDetail(detail) {
  if (!detail) return null;
  const truncated = detail.sources.length > MAX_PUBLIC_SOURCES || detail.sources.some((source) => source.items.length > MAX_PUBLIC_SOURCE_ITEMS);
  return {
    ...pick(detail, ["schemaVersion", "revision", "evidence"]),
    instance: publicInstance(detail.instance),
    difficulties: {},
    changes: [],
    truncated,
    sources: detail.sources.slice(0, MAX_PUBLIC_SOURCES).map(publicSource),
  };
}

function publicAtlas(atlas) {
  if (!atlas) return null;
  return {
    ...pick(atlas, ATLAS_FIELDS),
    bosses: atlas.bosses.map((boss) => pick(boss, BOSS_FIELDS)),
    ...(atlas.editorial ? { editorial: pick(atlas.editorial, EDITORIAL_FIELDS) } : {}),
    ...(atlas.journalMap ? { journalMap: { floors: atlas.journalMap.floors.map((floor) => pick(floor, MAP_FLOOR_FIELDS)),
      pins: atlas.journalMap.pins.map((pin) => pick(pin, ["bossKey", "name", "floorId", "x", "y"])) } } : {}),
  };
}

export function readPublicDungeons() {
  const list = readDungeonList({
    readCatalog: readLootDungeons,
    readSlots: () => withGuildDatabase((db) => lootSlotsByInstanceInDatabase(db, { publicOnly: true })),
  });
  const entry = (dungeon) => ({ ...pick(dungeon, ENTRY_FIELDS), name: publicName(dungeon),
    atlas: dungeon.atlas ? pick(dungeon.atlas, SUMMARY_FIELDS) : null });
  return pick({ ...list, ...Object.fromEntries(["dungeons", "atlasDungeons", "atlasWings"].map((key) => [key, (list[key] || []).map(entry)])) }, LIST_FIELDS);
}

export function readPublicDungeon({ dungeonId }) {
  const target = resolveDungeonId(dungeonId);
  if (!target) return null;
  return withGuildDatabase((db) => {
    const catalog = publicCatalogDetail(readLootDungeonInDatabase(db, target.instanceId, { publicOnly: true }));
    const revision = lootCatalogRevisionInDatabase(db);
    const served = target.wingKey ? withAtlasWingDetail(catalog, target.wingKey, revision) : withAtlasDetail(catalog, target.instanceId, revision);
    if (!served) return null;
    const edited = target.wingKey ? served : withEditorialDetail(served, publishedViewInDatabase(db, target.instanceId));
    const detail = withBossPortraits(db, withJournalMap(db, edited, target.instanceId));
    return { truncated: false, ...pick(detail, DETAIL_FIELDS), instance: publicInstance(detail.instance), atlas: publicAtlas(detail.atlas) };
  });
}

// An instance ID, a dungeon key, or a wing key (resolveDungeonId).
const dungeonId = textInput(/^(?:\d{1,9}|[a-z0-9-]{1,80}(?::[a-z0-9-]{1,40})?)$/);

export function createPublicAtlasRouter() {
  const router = Router();
  router.get("/", publicRead("dungeons", { read: readPublicDungeons }));
  router.get("/:dungeonId", publicRead("dungeon", { params: { dungeonId }, read: readPublicDungeon }));
  // Checked-in reference data only; readiness and plans stay private.
  router.get("/:dungeonId/quests", publicRead("dungeon_quests", {
    params: { dungeonId },
    query: { include: choiceInput(["default", "all"], "default") },
    read: ({ dungeonId: id, include }) => atlasQuests(id, { include }),
  }));
  return router;
}
