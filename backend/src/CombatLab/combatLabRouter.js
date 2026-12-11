import { Router } from "express";

import { requireAuthenticated } from "../Auth/permissions.js";
import { createRateLimiter } from "../Security/httpSecurity.js";
import { combatOverview, getEncounter, listEncounters, listMembersCharacters } from "./services/combatService.js";
import { ServiceError, createActorContext } from "./services/context.js";

// Mounted at /api/combat-lab: the signed-in player's own combat data. Thin
// wrappers over the Combat Lab services (services/combatService.js), which
// check ownership; the account always comes from the session.
export function createCombatLabRouter() {
  const router = Router();

  router.use(requireAuthenticated, createRateLimiter({ name: "combat-lab", windowMs: 60_000, max: 120 }), (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  function handle(service, input = () => ({})) {
    return (req, res) => {
      try {
        const ctx = createActorContext({ memberId: req.auth?.user?.id, via: "session" });
        res.json(service(ctx, input(req)));
      } catch (error) {
        if (error instanceof ServiceError) {
          res.status(error.status).json({ error: { code: error.code, message: error.message } });
          return;
        }
        console.error("Combat Lab request failed", error);
        res.status(500).json({ error: { code: "internal_error", message: "Combat Lab is unavailable" } });
      }
    };
  }

  const one = (value) => (typeof value === "string" ? value : undefined);

  router.get("/characters", handle((ctx) => listMembersCharacters(ctx)));
  router.get("/characters/:characterId/encounters", handle(listEncounters, (req) => ({
    characterId: req.params.characterId,
    kind: one(req.query.kind),
    since: one(req.query.since),
    limit: one(req.query.limit),
    cursor: one(req.query.cursor),
  })));
  router.get("/characters/:characterId/encounters/:encounterKey", handle(getEncounter, (req) => ({
    characterId: req.params.characterId,
    encounterKey: req.params.encounterKey,
  })));
  router.get("/characters/:characterId/overview", handle(combatOverview, (req) => {
    const days = one(req.query.days);
    return { characterId: req.params.characterId, ...(days === undefined ? {} : { days: /^\d{1,4}$/.test(days) ? Number(days) : NaN }) };
  }));

  return router;
}
