import { Router } from "express";

import { readCharacterQuestStateInDatabase } from "../Character/characterQuestStateRepository.js";
import { withGuildDatabase } from "../Data/database.js";
import { ownedCharacterInDatabase, rawCharacterIdsInDatabase } from "../Loot/wishlistRepository.js";
import { MAX_GROUP_MEMBERS } from "./atlasGroupQuestPlan.js";
import { atlasGroupQuestPlan } from "./atlasQuestPlanRepository.js";

// The group quest plan (docs/dungeon-quest-planner.md, "Group plan"), mounted
// inside /api/player after its sign-in check.
//
// Privacy: a character's synced quest state is personal and read only for
// the account that owns it (characterQuestStateRepository.js). So the
// synced members are only the caller's own characters (?characters= ids;
// anyone else's answers 404 like a missing one), and every other member is
// added by hand with what the caller knows of them (faction, race, class,
// level): their quests show as not known. Nothing is stored.
export function createGroupQuestPlanRouter() {
  const router = Router();
  router.post("/loot/dungeons/:instanceId/group-plan", (req, res) => {
    try {
      const memberId = req.auth.user.id;
      const ids = Array.isArray(req.body?.characters) ? [...new Set(req.body.characters.map(String))] : [];
      const entered = req.body?.members ?? [];
      if (ids.length + (Array.isArray(entered) ? entered.length : 0) > MAX_GROUP_MEMBERS) {
        res.status(400).json({ error: "invalid_group", problems: [`at most ${MAX_GROUP_MEMBERS} members`] });
        return;
      }
      const outcome = withGuildDatabase((db) => {
        const synced = [];
        for (const id of ids) {
          const character = ownedCharacterInDatabase(db, memberId, id);
          if (!character) return { status: "not-found" };
          const stored = readCharacterQuestStateInDatabase(db, { memberId, characterId: character.id,
            rawCharacterIds: rawCharacterIdsInDatabase(db, memberId, character.id) });
          synced.push({ key: character.id, name: character.name, stored });
        }
        return atlasGroupQuestPlan(req.params.instanceId, { synced, entered });
      });
      if (!outcome || outcome.status === "not-found") { res.status(404).json({ error: "dungeon_group_plan_not_found" }); return; }
      if (outcome.status === "invalid") { res.status(400).json({ error: "invalid_group", problems: outcome.problems }); return; }
      res.json(outcome.result);
    } catch (error) {
      console.error("Unable to build the group quest plan", error);
      res.status(500).json({ error: "dungeon_group_plan_failed" });
    }
  });
  return router;
}
