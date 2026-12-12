// search_quest_rewards: item rewards of dungeon quests, from the quest
// catalog (Atlas/data/quest-catalog.json, classic reference data). Not
// verified on Forever: every row is provenance "reference".

import { loadAtlas, loadQuestCatalog } from "../../Atlas/atlasData.js";
import { referenceItem } from "../../Atlas/referenceLoot.js";
import { searchKey } from "../../Market/marketCategories.js";
import { SCOPES, invalidInput, requireScope } from "./context.js";
import { findDungeon } from "./dungeonLootService.js";
import { cursorScope, integerOrNull, pageOfList, selectFields, textOrNull } from "./paging.js";

export const QUEST_REWARD_FIELDS = Object.freeze(["questId", "instanceId", "questLevel", "minLevel", "faction", "choice", "qualityId", "itemLevel",
  "requiredLevel", "slot", "data"]);
const FACTIONS = new Set(["alliance", "horde"]);

let rowsCache = null;

// One row per (quest, reward item), built once from the static catalog.
function rewardRows() {
  if (rowsCache) return rowsCache;
  const names = new Map(loadAtlas().atlas.dungeons.map((dungeon) => [dungeon.instanceId, dungeon.name]));
  const rows = [];
  for (const dungeon of loadQuestCatalog().catalog.dungeons) {
    for (const quest of Array.isArray(dungeon.quests) ? dungeon.quests : []) {
      for (const reward of Array.isArray(quest.rewards) ? quest.rewards : []) {
        const item = referenceItem(reward.itemId);
        if (!item) continue;
        rows.push({
          itemId: item.itemId, itemKey: `i:${item.itemId}`, questId: integerOrNull(quest.questId), instanceId: dungeon.instanceId,
          questLevel: integerOrNull(quest.level), minLevel: integerOrNull(quest.minLevel), faction: FACTIONS.has(quest.faction) ? quest.faction : "both",
          choice: Boolean(reward.choice), qualityId: integerOrNull(item.qualityId), itemLevel: integerOrNull(item.itemLevel),
          requiredLevel: integerOrNull(item.requiredLevel), slot: textOrNull(item.slot, 40),
          data: { itemName: textOrNull(item.name, 120) || "", questName: textOrNull(quest.name, 120) || "", dungeonName: textOrNull(names.get(dungeon.instanceId) || dungeon.name, 120) },
          search: searchKey(`${item.name} ${quest.name}`),
        });
      }
    }
  }
  rowsCache = rows;
  return rows;
}

export function searchQuestRewards(ctx, { query, itemId, dungeon, faction, slot, maxMinLevel, limit, cursor, fields } = {}) {
  requireScope(ctx, SCOPES.read);
  const tokens = searchKey(query ?? "").split(" ").filter(Boolean).slice(0, 8);
  const id = integerOrNull(itemId);
  const instanceId = dungeon ? findDungeon(dungeon).instanceId : null;
  const side = faction ? String(faction).toLowerCase() : "";
  if (side && !FACTIONS.has(side)) throw invalidInput("faction must be alliance or horde");
  const slotKey = slot ? searchKey(slot) : "";
  const level = integerOrNull(maxMinLevel);
  if (!tokens.length && !id && !instanceId && !slotKey) throw invalidInput("give a query, an itemId, a dungeon or a slot");
  const rows = rewardRows().filter((row) => tokens.every((token) => row.search.includes(token))
    && (!id || row.itemId === id) && (!instanceId || row.instanceId === instanceId)
    && (!side || row.faction === side || row.faction === "both")
    && (!slotKey || searchKey(row.slot).includes(slotKey))
    && (level === null || (row.minLevel ?? 0) <= level));
  const page = pageOfList(rows, { cursor, limit, scope: cursorScope("search_quest_rewards", [tokens, id, instanceId, side, slotKey, level]) });
  return {
    items: selectFields(page.items.map(({ search, ...row }) => row), fields, ["itemId", "itemKey"]),
    total: page.total,
    nextCursor: page.nextCursor,
    provenance: "reference",
    note: "Dungeon quest rewards from classic reference data; not yet verified on Forever. choice: the reward is one of several to pick from.",
  };
}
