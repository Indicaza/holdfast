import express, { Router } from "express";

import { authenticateGuildweaverDevice } from "../Character/guildweaverDeviceRepository.js";
import { publishPlayerChanged } from "../Live/playerChangeEvents.js";
import { createRateLimiter } from "../Security/httpSecurity.js";
import { BridgeJobError, claimSimJob, heartbeatSimJob, submitSimResult } from "./services/simulationService.js";

// Mounted at /api/bridge: the Bridge's side of the simulation queue
// (docs/combat-lab/contracts.md, C4). Device bearer auth as every other
// /api/bridge route; app.js adds the X-Guildweaver-Release check and bridge
// admission (backpressure) in front.
//
//   GET  /sim/jobs/next?engines=wowsims-forever@v1.0.38
//        200 { jobId, request: gw.sim.request/1 }  or 204 when idle
//   POST /sim/jobs/:id/heartbeat   {}  → 200 { cancelled, status, leaseExpiresAt }
//   POST /sim/jobs/:id/result      gw.sim.result/1 → 200 { status, duplicate }
//
// A job of another member, or one this device does not hold, is 404.

function bearerToken(req) {
  const authorization = String(req.get("Authorization") || "");
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function requireGuildweaverDevice(req, res, next) {
  try {
    const device = authenticateGuildweaverDevice(bearerToken(req));
    if (!device) {
      res.status(401).json({ error: "invalid_device_token" });
      return;
    }
    req.guildweaverDevice = device;
    next();
  } catch (error) {
    console.error("Unable to authenticate Guildweaver simulation device", error);
    res.status(503).json({ error: "guildweaver_device_auth_unavailable" });
  }
}

// Per device (after authentication), so one member's Bridge cannot starve
// another's. The Bridge polls every 30 s and heartbeats every 30 s.
const byDevice = (req) => req.guildweaverDevice?.id || null;

export function createSimBridgeRouter() {
  const router = Router();
  const claimLimit = createRateLimiter({ name: "bridge-sim-claim", windowMs: 60_000, max: 30, key: byDevice });
  const jobLimit = createRateLimiter({ name: "bridge-sim-job", windowMs: 60_000, max: 60, key: byDevice });

  function handle(run) {
    return (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        run(req, res);
      } catch (error) {
        if (error instanceof BridgeJobError) {
          res.status(error.status).json({ error: error.code, message: error.message });
          return;
        }
        console.error("Simulation job request failed", error);
        res.status(500).json({ error: "sim_jobs_unavailable" });
      }
    };
  }

  router.get("/sim/jobs/next", requireGuildweaverDevice, claimLimit, handle((req, res) => {
    const engines = typeof req.query.engines === "string" ? req.query.engines : "";
    const claimed = claimSimJob({ device: req.guildweaverDevice, engines });
    if (!claimed) {
      res.status(204).end();
      return;
    }
    res.status(200).json(claimed);
  }));

  router.post("/sim/jobs/:jobId/heartbeat", requireGuildweaverDevice, jobLimit, handle((req, res) => {
    res.json(heartbeatSimJob({ device: req.guildweaverDevice, jobId: req.params.jobId }));
  }));

  router.post("/sim/jobs/:jobId/result", requireGuildweaverDevice, jobLimit, handle((req, res) => {
    const outcome = submitSimResult({ device: req.guildweaverDevice, jobId: req.params.jobId, body: req.body });
    // The website shows the result as soon as it lands.
    if (!outcome.duplicate) publishPlayerChanged(req.guildweaverDevice.memberId);
    res.json(outcome);
  }));

  return router;
}

// Body limits for the simulation routes, registered before the app's
// general JSON parser: results are capped at 256 KB (C4), heartbeats carry
// nothing worth more than 4 KB.
export function simBridgeBodyParsers() {
  return [
    ["/api/bridge/sim/jobs/:jobId/heartbeat", express.json({ limit: "4kb" })],
    ["/api/bridge/sim/jobs/:jobId/result", express.json({ limit: "256kb" })],
  ];
}
