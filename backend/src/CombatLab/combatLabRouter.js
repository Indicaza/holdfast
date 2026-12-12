import { Router } from "express";

import { requireAuthenticated } from "../Auth/permissions.js";
import { createRateLimiter, requireTrustedMutationOrigin } from "../Security/httpSecurity.js";
import { combatOverview, getEncounter, listEncounters, listMembersCharacters } from "./services/combatService.js";
import { ServiceError, createActorContext } from "./services/context.js";
import { cancelSimulation, compareBuilds, getSimulationStatus, runSimulation } from "./services/simulationService.js";

// Mounted at /api/combat-lab: the signed-in player's own combat data. Thin
// wrappers over the Combat Lab services (services/combatService.js), which
// check ownership; the account always comes from the session.
export function createCombatLabRouter() {
  const router = Router();

  router.use(requireAuthenticated, createRateLimiter({ name: "combat-lab", windowMs: 60_000, max: 120 }), (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  function handle(service, input = () => ({}), statusOf = () => 200) {
    return (req, res) => {
      try {
        const ctx = createActorContext({ memberId: req.auth?.user?.id, via: "session" });
        const result = service(ctx, input(req));
        res.status(statusOf(result)).json(result);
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

  // Simulations (contracts C4): queued here, run by the player's own Bridge.
  // A queued job answers 202; a cached or unsupported one 200.
  const body = (req) => (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {});
  const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));
  const SIM_KEYS = ["preset", "encounter", "buffs", "iterations", "seed"];
  const queued = (service, input) => handle(service, input, (result) => (Number.isFinite(result?.pollAfterMs) ? 202 : 200));
  router.post("/characters/:characterId/simulations", requireTrustedMutationOrigin, queued(runSimulation, (req) => ({
    characterId: req.params.characterId,
    ...pick(body(req), [...SIM_KEYS, "changes", "label"]),
  })));
  router.post("/characters/:characterId/simulations/compare", requireTrustedMutationOrigin, queued(compareBuilds, (req) => ({
    characterId: req.params.characterId,
    ...pick(body(req), [...SIM_KEYS, "variants"]),
  })));
  router.get("/simulations/:jobId", handle(getSimulationStatus, (req) => ({ jobId: req.params.jobId })));
  router.post("/simulations/:jobId/cancel", requireTrustedMutationOrigin, handle(cancelSimulation, (req) => ({ jobId: req.params.jobId })));

  return router;
}
