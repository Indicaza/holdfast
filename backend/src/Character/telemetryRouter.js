import { Router } from "express";

import { publishCharacterChanged } from "../Live/characterChangeEvents.js";
import { publishLiveUpdate } from "../Live/liveUpdateBus.js";
import { publishPlayerChanged } from "../Live/playerChangeEvents.js";
import { authenticateGuildweaverDevice } from "./guildweaverDeviceRepository.js";
import { ingestTelemetry } from "./Telemetry/ingestTelemetry.js";
import { readMarketIngestionControls } from "../Market/marketRepository.js";
import { archiveGateAdmits } from "../Archive/ingestionGate.js";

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

// The storage controller's gate for in-game Auction House scans, checked
// before anything is persisted (Archive/ingestionGate.js). It only ever
// restricts: the administrator's switch is checked in the handler as well.
// While throttled a stable share of uploads (by Idempotency-Key) is
// admitted. A paused scan is never acknowledged; the bridge retries it.
function requireArchiveIngestionGate(req, res, next) {
  if (req.body?.envelope?.eventType !== "auction_scan") return next();
  if (archiveGateAdmits("addon", String(req.get("Idempotency-Key") || "").trim())) return next();
  res.set("Retry-After", "300");
  res.set("Cache-Control", "no-store");
  return res.status(503).json({ error: "auction_ingestion_paused", reason: "storage_controller" });
}

export function createTelemetryRouter() {
  const router = Router();

  router.post("/telemetry", requireGuildweaverDevice, requireArchiveIngestionGate, async (req, res) => {
    try {
      if (req.body?.envelope?.eventType === "auction_scan" && !readMarketIngestionControls().addon) {
        // Check before raw telemetry is persisted. A temporary rejection
        // must never acknowledge a record or create a market observation.
        res.set("Retry-After", "300");
        res.set("Cache-Control", "no-store");
        res.status(503).json({ error: "auction_ingestion_paused" });
        return;
      }
      const idempotencyKey = String(req.get("Idempotency-Key") || "").trim();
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
      });
    } catch (error) {
      console.error("Unable to ingest Guildweaver telemetry", error);
      res.status(500).json({ error: "telemetry_ingest_failed" });
    }
  });

  return router;
}
