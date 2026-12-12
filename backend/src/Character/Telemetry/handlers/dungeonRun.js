import { validDungeonRun } from "../../../Dungeon/dungeonRunModel.js";
import { recordDungeonRunInDatabase } from "../../../Dungeon/dungeonRunRepository.js";
import { linkCombatEncountersToDungeonRunInDatabase } from "../../../CombatLab/combatEncounterRepository.js";

// dungeon_run: one dungeon or raid run, sent as an open checkpoint at
// /reload or logout and once more when it ends. Personal data: it is stored
// against the uploading account only.
export const dungeonRunTelemetryHandler = {
  eventType: "dungeon_run",
  validate(record) {
    return validDungeonRun(record) ? { ok: true } : { ok: false, error: "invalid_dungeon_run" };
  },
  canonicalize({ envelope }) {
    return envelope.payload;
  },
  recordEvent(db, event) {
    const result = recordDungeonRunInDatabase(db, event);
    // Combat encounters that arrived before their run (Combat Lab).
    if (result.runChanged) linkCombatEncountersToDungeonRunInDatabase(db, event);
    return result;
  },
};
