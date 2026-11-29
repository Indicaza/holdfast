// Mount point for gw-archive/2 (`/api/bridge/archive/v2`). The ledger and the
// scheduler each fill their own route file; neither edits this one.
// docs/ARCHIVE_PROTOCOL.md lists which routes belong to whom.
import express from "express";
import { ledgerRoutes } from "./ledgerRoutes.js";
import { schedulerRoutes } from "./schedulerRoutes.js";

export function createArchiveV2Router(deps = {}) {
  const router = express.Router();
  ledgerRoutes(router, deps);
  schedulerRoutes(router, deps);
  // Unknown v2 routes answer in protocol form, never with the SPA.
  router.use((_req, res) => res.status(404).json({ error: "invalid_request" }));
  return router;
}
