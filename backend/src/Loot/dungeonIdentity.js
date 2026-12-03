// The dungeon an observation names, as the loot catalog needs it (instance
// id, type, name, difficulty), shared by live ingestion and the recovery of
// stored telemetry so both read an observation the same way.
//
// What the add-on said wins. A party or raid instance whose name the client
// hid (a secret value) takes the atlas's name. An instance id the add-on did
// not label with a type (older versions) is a dungeon only when the atlas
// knows that id as one; an instance labelled anything else (an open-world
// continent, a battleground) never is. No instance id: no dungeon.

import { loadAtlas } from "../Atlas/atlasData.js";
import { gameInteger, gameText } from "../GameData/publicGameDataModel.js";
import { dungeonInstance } from "./lootModel.js";

function atlasDungeon(instanceId) {
  const dungeon = loadAtlas().byId.get(instanceId);
  return dungeon ? { name: dungeon.name, type: dungeon.kind === "raid" ? "raid" : "party" } : null;
}

// { instance, inferred } or null outside dungeons. `inferred`: the type came
// from the atlas, not from the add-on.
export function observedDungeon(raw) {
  const said = dungeonInstance(raw);
  if (said) return { instance: said.name ? said : { ...said, name: atlasDungeon(said.instanceId)?.name || "" }, inferred: false };
  const instanceId = gameInteger(raw?.instanceId, 1);
  const known = instanceId ? atlasDungeon(instanceId) : null;
  if (!known || (raw?.type && raw.type !== "party" && raw.type !== "raid")) return null;
  return { instance: { instanceId, type: known.type, name: gameText(raw?.name, 120) || known.name, difficultyId: gameInteger(raw?.difficultyId) ?? 0 }, inferred: true };
}
