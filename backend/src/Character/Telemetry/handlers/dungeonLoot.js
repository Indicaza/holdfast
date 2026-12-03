import { recordDungeonLootInDatabase } from "../../../Loot/lootCatalogRepository.js";
import { validDungeonLoot } from "../../../Loot/lootModel.js";

// dungeon_loot: items a player saw in a dungeon whose source the client
// could not read (a loot window without corpse GUIDs, or a loot message).
// Public game data once counted: "this item drops in this dungeon", never
// from which creature, never in a drop rate (docs/observed-dungeon-loot.md).
export const dungeonLootTelemetryHandler = {
  eventType: "dungeon_loot",
  validate(record) {
    return validDungeonLoot(record) ? { ok: true } : { ok: false, error: "invalid_dungeon_loot" };
  },
  canonicalize({ envelope }) {
    return envelope.payload;
  },
  recordEvent: recordDungeonLootInDatabase,
};
