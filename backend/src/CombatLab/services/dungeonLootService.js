// get_dungeon_loot: what one dungeon drops, from two kinds of evidence kept
// apart. "observed": items players' games saw in loot windows, rolls and
// the encounter journal (aggregates only, no player named). "reference":
// classic reference data (the atlas), which may differ on Forever.

import { loadAtlas } from "../../Atlas/atlasData.js";
import { resolveDungeonId, withAtlasDetail } from "../../Atlas/atlasRepository.js";
import { lootCatalogRevisionInDatabase, readLootDungeonInDatabase } from "../../Loot/lootCatalogRepository.js";
import { SCOPES, invalidInput, notFound, requireScope, useDatabase } from "./context.js";
import { cursorScope, integerOrNull, pageOfList, selectFields, textOrNull } from "./paging.js";

export const LOOT_FIELDS = Object.freeze(["qualityId", "itemLevel", "requiredLevel", "slot", "sourceKind", "npcId", "provenance", "confidence", "sightings",
  "lastSeenAt", "data"]);

const nameKey = (value) => String(value ?? "").toLowerCase().replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, "");

// An instance id, an atlas key ("deadmines", "scarlet-monastery:library")
// or a dungeon's name ("The Deadmines").
export function findDungeon(value) {
  const text = String(value ?? "").trim();
  if (!text || text.length > 80) throw invalidInput("dungeon is required: an instance id, a key such as \"deadmines\", or a name");
  const direct = resolveDungeonId(text.toLowerCase().replace(/\s+/g, "-"));
  if (direct) return direct;
  const wanted = nameKey(text);
  const match = loadAtlas().atlas.dungeons.find((dungeon) => nameKey(dungeon.name) === wanted);
  if (match) return { instanceId: match.instanceId, wingKey: null };
  throw notFound("dungeon");
}

function observedItems(detail) {
  const items = [];
  for (const source of Array.isArray(detail.sources) ? detail.sources : []) {
    for (const item of Array.isArray(source.items) ? source.items : []) {
      const last = (Array.isArray(item.evidence) ? item.evidence : []).map((line) => line.lastSeenAt).filter(Boolean).sort().at(-1) || null;
      const sightings = (Array.isArray(item.evidence) ? item.evidence : []).reduce((sum, line) => sum + (Number(line.evidenceCount) || 0), 0);
      items.push({
        itemId: item.itemId, itemKey: `i:${item.itemId}`, qualityId: integerOrNull(item.qualityId), itemLevel: integerOrNull(item.itemLevel),
        requiredLevel: integerOrNull(item.requiredLevel), slot: textOrNull(item.slot, 40),
        sourceKind: source.kind === "unknown" ? "dungeon" : source.kind, npcId: integerOrNull(source.npcIds?.[0]),
        provenance: "observed", confidence: item.confidence || null, sightings, lastSeenAt: last,
        data: { name: textOrNull(item.name, 120) || "", sourceName: textOrNull(source.name, 120) },
      });
    }
  }
  return items;
}

function referenceItems(atlas, seen) {
  const items = [];
  const add = (list, sourceKind, sourceName, npcId) => {
    for (const item of Array.isArray(list) ? list : []) {
      const id = integerOrNull(item?.itemId);
      if (!id || seen.has(`${id}|${nameKey(sourceName)}`)) continue;
      seen.add(`${id}|${nameKey(sourceName)}`);
      items.push({
        itemId: id, itemKey: `i:${id}`, qualityId: integerOrNull(item.qualityId), itemLevel: integerOrNull(item.itemLevel),
        requiredLevel: integerOrNull(item.requiredLevel), slot: textOrNull(item.slot, 40), sourceKind, npcId: integerOrNull(npcId ?? item.npcId),
        provenance: "reference", confidence: item.verifiedForForever ? "confirmed" : "candidate", sightings: 0, lastSeenAt: null,
        data: { name: textOrNull(item.name, 120) || "", sourceName: textOrNull(sourceName ?? item.sourceName, 120) },
      });
    }
  };
  for (const boss of Array.isArray(atlas?.bosses) ? atlas.bosses : []) add(boss.referenceLoot, "boss", boss.name, boss.npcId);
  for (const rare of Array.isArray(atlas?.rares) ? atlas.rares : []) add(rare.referenceLoot, "rare", rare.name, rare.npcId);
  add(atlas?.dungeonLoot, "dungeon", null, null);
  return items;
}

export function getDungeonLoot(ctx, { dungeon, source, minQuality, provenance, limit, cursor, fields } = {}) {
  requireScope(ctx, SCOPES.read);
  const target = findDungeon(dungeon);
  const detail = useDatabase(ctx, (db) => withAtlasDetail(readLootDungeonInDatabase(db, target.instanceId), target.instanceId, lootCatalogRevisionInDatabase(db)));
  if (!detail) throw notFound("dungeon");
  const observed = observedItems(detail);
  const seen = new Set(observed.map((item) => `${item.itemId}|${nameKey(item.data.sourceName)}`));
  let items = [...observed, ...referenceItems(detail.atlas, seen)];
  const sourceKey = source ? nameKey(source) : "";
  const quality = integerOrNull(minQuality);
  items = items.filter((item) => (!sourceKey || nameKey(item.data.sourceName).includes(sourceKey))
    && (quality === null || (item.qualityId ?? 0) >= quality)
    && (!provenance || item.provenance === provenance));
  const page = pageOfList(items, { cursor, limit, scope: cursorScope("get_dungeon_loot", [target.instanceId, sourceKey, quality, provenance || ""]) });
  const atlas = detail.atlas || {};
  return {
    dungeon: {
      instanceId: detail.instance?.instanceId ?? target.instanceId,
      dungeonKey: atlas.dungeonKey || null,
      levelMin: integerOrNull(atlas.levelMin),
      levelMax: integerOrNull(atlas.levelMax),
      data: { name: textOrNull(detail.instance?.name, 120) || "", zoneName: textOrNull(atlas.zoneName, 120) },
    },
    items: selectFields(page.items, fields, ["itemId", "itemKey"]),
    total: page.total,
    nextCursor: page.nextCursor,
    referenceVersion: textOrNull(atlas.referenceVersion?.revision, 200),
    note: "Observed items were seen in players' loot windows, rolls or the game's journal: offered, not received. Reference items come from classic data "
      + "and are candidates on Forever until observed. Drop chances are not guaranteed.",
  };
}
