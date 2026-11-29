import { Router } from "express";
import { readMarketArchiveHold, setMarketArchiveHold } from "../Market/marketArchiveHold.js";

import { requirePermission } from "../Auth/permissions.js";
import { readArchiveDevices, setArchiveDevice } from "./archiveRepository.js";
import { grantArchiveReplica, readArchiveReplicaAdmin, revokeArchiveReplica } from "../Archive/ledgerAdmin.js";
import { readStorageControllerStatus } from "../Archive/storageControllerStatus.js";
import { readMarketIngestionControls, writeMarketIngestionControls } from "../Market/marketRepository.js";
import { blizzardAuctionConfig } from "../Market/blizzardAuctionProvider.js";
import { readMarketCollectionStatus } from "../Market/marketCollectionStatus.js";
import { readMarketIngestionState } from "../Market/marketIngestionState.js";
import {
  readGuildweaverAdminSummary,
  readGuildweaverSnapshot,
  readGuildweaverSnapshotHistory,
} from "./guildweaverAdminRepository.js";
import {
  readTelemetryCharacters,
  readTelemetryHistory,
  readTelemetryRecord,
  readTelemetrySummary,
} from "./telemetryRecordRepository.js";

// The controls as saved, what each source is effectively doing (controls
// AND archive hold AND the storage gate) and when each last observed.
function ingestionAnswer(controls) {
  const state = readMarketIngestionState();
  return { controls, blizzardConfigured: blizzardAuctionConfig().configured,
    effective: { gate: state.gate, hold: Boolean(state.hold) }, collection: readMarketCollectionStatus({ state }) };
}

export function createGuildweaverAdminRouter() {
  const router = Router();

  router.use(requirePermission("site.admin"));

  router.get("/archive/hold", (_req, res) => {
    res.set("Cache-Control", "no-store");
    try { res.json({ hold: readMarketArchiveHold() }); } catch { res.status(503).json({ error: "archive_hold_unavailable" }); }
  });
  router.put("/archive/hold", (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const result = setMarketArchiveHold(req.body?.enabled, req.auth.user.id);
      return res.status(result.status === "ok" ? 200 : result.status === "invalid" ? 400 : 409).json(result);
    } catch { res.status(503).json({ error: "archive_hold_unavailable" }); }
  });

  router.get("/archive/devices", (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json({ devices: readArchiveDevices(req.auth.user.id) });
    } catch (error) {
      console.error("Archive device list unavailable", error);
      res.status(503).json({ error: "archive_unavailable" });
    }
  });
  router.put("/archive/devices/:id", (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const device = setArchiveDevice(req.auth.user.id, req.params.id, req.body?.enabled);
      if (!device) return res.status(400).json({ error: "invalid_archive_device" });
      return res.json({ device });
    } catch (error) {
      console.error("Archive device update unavailable", error);
      return res.status(503).json({ error: "archive_unavailable" });
    }
  });

  // The storage controller: state, reason, thresholds, metrics, backlog,
  // protected rows and the last prune (docs/DATA_RETENTION.md). Read-only.
  router.get("/archive/storage", (_req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json({ controller: readStorageControllerStatus() });
    } catch (error) {
      console.error("Storage controller status unavailable", error);
      res.status(503).json({ error: "archive_unavailable" });
    }
  });

  // gw-archive/2 research replicas (docs/ARCHIVE_PROTOCOL.md): any paired
  // device may be granted; the grant, not the owner's role, is what counts.
  router.get("/archive/replicas", (_req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json(readArchiveReplicaAdmin());
    } catch (error) {
      console.error("Archive replica list unavailable", error);
      res.status(503).json({ error: "archive_unavailable" });
    }
  });
  router.put("/archive/replicas/:deviceId", (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const result = grantArchiveReplica({ deviceId: req.params.deviceId, required: req.body?.required, label: req.body?.label, actor: req.auth.user.id });
      if (result.error === "device_unknown") return res.status(404).json({ error: "device_unknown" });
      if (result.error === "replica_slots_exhausted") return res.status(409).json({ error: result.error });
      if (result.error) return res.status(400).json({ error: result.error });
      return res.json({ replica: result });
    } catch (error) {
      console.error("Archive replica grant unavailable", error);
      return res.status(503).json({ error: "archive_unavailable" });
    }
  });
  router.delete("/archive/replicas/:deviceId", (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const result = revokeArchiveReplica({ deviceId: req.params.deviceId, actor: req.auth.user.id });
      if (!result) return res.status(404).json({ error: "replica_unknown" });
      return res.json({ replica: result });
    } catch (error) {
      console.error("Archive replica revoke unavailable", error);
      return res.status(503).json({ error: "archive_unavailable" });
    }
  });

  router.get("/ingestion", (_req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json(ingestionAnswer(readMarketIngestionControls()));
    } catch (error) {
      console.error("Unable to read ingestion controls", error);
      res.status(503).json({ error: "ingestion_controls_unavailable" });
    }
  });

  router.put("/ingestion", (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      const controls = writeMarketIngestionControls(req.body, req.auth.user.id);
      if (!controls) return res.status(400).json({ error: "invalid_ingestion_controls" });
      console.info(JSON.stringify({ event: "market_ingestion_controls", ...controls }));
      return res.json(ingestionAnswer(controls));
    } catch (error) {
      console.error("Unable to save ingestion controls", error);
      return res.status(503).json({ error: "ingestion_controls_unavailable" });
    }
  });

  router.get("/summary", (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json({ summary: readGuildweaverAdminSummary() });
    } catch (error) {
      console.error("Unable to read Guildweaver admin summary", error);
      res.status(500).json({ error: "guildweaver_admin_summary_unavailable" });
    }
  });

  router.get("/telemetry/summary", (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json({ summary: readTelemetrySummary() });
    } catch (error) {
      console.error("Unable to read Guildweaver telemetry summary", error);
      res.status(500).json({ error: "guildweaver_telemetry_summary_unavailable" });
    }
  });

  router.get("/telemetry/characters", (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json(readTelemetryCharacters({ q: req.query.q, limit: req.query.limit }));
    } catch (error) {
      console.error("Unable to read Guildweaver telemetry characters", error);
      res.status(500).json({ error: "guildweaver_telemetry_characters_unavailable" });
    }
  });

  router.get("/telemetry", (req, res) => {
    try {
      const result = readTelemetryHistory({
        q: req.query.q,
        domain: req.query.domain,
        kind: req.query.kind,
        eventType: req.query.eventType,
        characterId: req.query.characterId,
        character: req.query.character,
        payloadType: req.query.payloadType,
        since: req.query.since,
        limit: req.query.limit,
        offset: req.query.offset,
      });
      res.set("Cache-Control", "no-store");
      res.json(result);
    } catch (error) {
      console.error("Unable to read Guildweaver telemetry history", error);
      res.status(500).json({ error: "guildweaver_telemetry_history_unavailable" });
    }
  });

  router.get("/telemetry/:id", (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) {
        res.status(400).json({ error: "invalid_telemetry_id" });
        return;
      }

      const record = readTelemetryRecord(id);
      if (!record) {
        res.status(404).json({ error: "telemetry_not_found" });
        return;
      }

      res.set("Cache-Control", "no-store");
      res.json({ record });
    } catch (error) {
      console.error("Unable to read Guildweaver telemetry record", error);
      res.status(500).json({ error: "guildweaver_telemetry_unavailable" });
    }
  });

  router.get("/snapshots", (req, res) => {
    try {
      const result = readGuildweaverSnapshotHistory({
        q: req.query.q,
        characterId: req.query.characterId,
        memberId: req.query.memberId,
        source: req.query.source,
        limit: req.query.limit,
        offset: req.query.offset,
      });
      res.set("Cache-Control", "no-store");
      res.json(result);
    } catch (error) {
      console.error("Unable to read Guildweaver snapshot history", error);
      res.status(500).json({ error: "guildweaver_snapshot_history_unavailable" });
    }
  });

  router.get("/snapshots/:id", (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) {
        res.status(400).json({ error: "invalid_snapshot_id" });
        return;
      }

      const snapshot = readGuildweaverSnapshot(id);
      if (!snapshot) {
        res.status(404).json({ error: "snapshot_not_found" });
        return;
      }

      res.set("Cache-Control", "no-store");
      res.json({ snapshot });
    } catch (error) {
      console.error("Unable to read Guildweaver snapshot", error);
      res.status(500).json({ error: "guildweaver_snapshot_unavailable" });
    }
  });

  return router;
}
