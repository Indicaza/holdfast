import { Router } from "express";

import { publishCharacterChanged } from "../Live/characterChangeEvents.js";
import { publishLiveUpdate } from "../Live/liveUpdateBus.js";
import { publishPlayerChanged } from "../Live/playerChangeEvents.js";
import { authenticateGuildweaverDevice } from "./guildweaverDeviceRepository.js";
import { ingestTelemetry } from "./Telemetry/ingestTelemetry.js";
import { AUCTION_PAUSED_RETRY_SECONDS, auctionScanAdmission } from "./Telemetry/handlers/auctionScan.js";
import { COMBAT_PAUSED_RETRY_SECONDS, combatEncounterAdmission } from "./Telemetry/handlers/combatEncounterBatch.js";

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
    console.error("Unable to authenticate Guildweaver telemetry device", error);
    res.status(503).json({ error: "guildweaver_device_auth_unavailable" });
  }
}

export function createTelemetryRouter() {
  const router = Router();

  router.post("/telemetry", requireGuildweaverDevice, async (req, res) => {
    try {
      const idempotencyKey = String(req.get("Idempotency-Key") || "").trim();
      if (req.body?.envelope?.eventType === "auction_scan") {
        // Checked before raw telemetry is persisted: a paused scan is never
        // acknowledged, stored or turned into a market observation. 423 is
        // a 4xx the bridge holds (per stream and content) without keeping
        // the SavedVariables file "outstanding", so a paused website does
        // not make it re-parse the save every poll as the old 503 did; it
        // retries on its reconcile pass. docs/AUCTION_HOUSE.md, "Ingestion
        // controls".
        const admission = auctionScanAdmission(req.body, { admissionKey: idempotencyKey });
        if (!admission.allowed) {
          res.set("Retry-After", String(AUCTION_PAUSED_RETRY_SECONDS));
          res.set("Cache-Control", "no-store");
          res.status(423).json({ error: "auction_ingestion_paused", outcome: "paused", source: "addon_scan",
            state: admission.state, reason: admission.reason, retryAfterSeconds: AUCTION_PAUSED_RETRY_SECONDS });
          return;
        }
      }
      if (req.body?.envelope?.eventType === "combat_encounter_batch") {
        // Same answer as a paused auction scan, before anything is stored:
        // the disk is low, so the Bridge keeps the batch and retries later.
        const admission = combatEncounterAdmission();
        if (!admission.allowed) {
          res.set("Retry-After", String(COMBAT_PAUSED_RETRY_SECONDS));
          res.set("Cache-Control", "no-store");
          res.status(423).json({ error: "combat_ingestion_paused", outcome: "paused", source: "combat",
            state: admission.state, reason: admission.reason, retryAfterSeconds: COMBAT_PAUSED_RETRY_SECONDS });
          return;
        }
      }
      const result = ingestTelemetry({
        deviceId: req.guildweaverDevice.id,
        memberId: req.guildweaverDevice.memberId,
        body: req.body,
        idempotencyKey,
        receivedAt: new Date().toISOString(),
      });

      if (result.status === "invalid") {
        res.status(400).json({ error: result.error || "invalid_telemetry_record" });
        return;
      }

      if (result.status === "conflict") {
        res.status(409).json({ error: result.error });
        return;
      }

      const kind = req.body?.kind === "event" ? "event" : "state";
      const canonicalCharacterId = result.canonicalCharacterId;

      if (result.status === "created") {
        // The uploader's dashboard (sync freshness, farming, characters).
        publishPlayerChanged(req.guildweaverDevice.memberId);
        publishLiveUpdate({
          topics: ["guildweaver"],
          source: "guildweaver.telemetry.persisted",
          entityId: result.record?.id,
          permission: "site.admin",
        });
      }
      // A new farming observation refreshes the farming browser and the
      // window of the source it belongs to.
      if (result.recordedEvent?.status === "created" && result.recordedEvent.sourceKey) {
        publishLiveUpdate({
          topics: ["farming"],
          source: "farming.observation",
          entityId: result.recordedEvent.sourceKey,
          detail: { sourceKey: result.recordedEvent.sourceKey, discipline: result.recordedEvent.discipline },
        });
      }
      if (result.recordedEvent?.sessionChanged) {
        publishLiveUpdate({ topics: ["farming", "player"], source: "farming.session", memberId: req.guildweaverDevice.memberId });
      }
      if (kind === "state" && !result.replacementDeviceReceipt) {
        publishCharacterChanged({ characterId: canonicalCharacterId, memberId: req.guildweaverDevice.memberId, sections: result.changedSections });
      }

      res.set("Cache-Control", "no-store");
      res.status(result.status === "created" ? 201 : 200).json({
        status: result.status,
        recordId: result.record?.id || null,
        receiptKey: result.receiptKey,
        streamKey: result.record?.streamKey || String(req.body?.streamKey || "").trim(),
        revision: result.record?.revision || Number(req.body?.revision) || null,
        telemetryHandler: result.handlerName,
        characterStatus: canonicalCharacterId ? "associated" : null,
        characterId: canonicalCharacterId || result.rawCharacterId || null,
        // What a combat_encounter_batch did with each encounter (Combat Lab).
        ...(result.recordedEvent?.combat ? { combat: result.recordedEvent.combat } : {}),
      });
    } catch (error) {
      console.error("Unable to ingest Guildweaver telemetry", error);
      res.status(500).json({ error: "telemetry_ingest_failed" });
    }
  });

  return router;
}
