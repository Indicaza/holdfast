import { projectPublicGameDataInDatabase } from "../../GameData/publicGameDataProjection.js";
import { withGuildDatabase, withGuildTransaction } from "../../Data/database.js";
import { projectTelemetryStateInDatabase } from "../ReadModel/readModelWriter.js";
import { ensureCharacterReadModelCurrent } from "../ReadModel/rebuildReadModel.js";
import { isPlausibleCaptureTime } from "../captureTime.js";
import { associateTelemetryRecordCharacter } from "../telemetryCharacterAssociation.js";
import { recordTelemetry } from "../telemetryRecordRepository.js";
import { canonicalTelemetryPayload, validateTelemetryDomain } from "./handlerRegistry.js";
import { validateTelemetryTransport } from "./envelope.js";
import {
  advanceTelemetryStreamHead,
  pruneRawTelemetryHistory,
  storeLatestTelemetryState,
} from "./telemetryStateRepository.js";

export function ingestTelemetry({
  deviceId,
  memberId,
  body,
  idempotencyKey,
  receivedAt = new Date().toISOString(),
}) {
  const validation = validateTelemetryTransport(body, idempotencyKey);
  if (!validation.ok) {
    return { status: "invalid", error: validation.error };
  }

  const incoming = validation.record;
  const domainValidation = validateTelemetryDomain(incoming);
  if (!domainValidation.ok) {
    return { status: "invalid", error: domainValidation.error };
  }

  // Raw record, latest state, read model and stream head commit together, so
  // a failure part way leaves nothing to reconcile.
  return withGuildTransaction(() => storeTelemetry({ deviceId, memberId, incoming, domainValidation, receivedAt }));
}

function storeTelemetry({ deviceId, memberId, incoming, domainValidation, receivedAt }) {
  const recordResult = recordTelemetry({
    deviceId,
    memberId,
    idempotencyKey: incoming.idempotencyKey,
    streamKey: incoming.streamKey,
    kind: incoming.kind,
    revision: incoming.revision,
    envelope: incoming.envelope,
    receivedAt,
  });

  if (recordResult.status === "invalid") {
    return { status: "invalid", error: "invalid_telemetry_record" };
  }

  if (recordResult.status === "conflict" || recordResult.replacementDeviceReceipt) return recordResult;

  const persistedEnvelope = recordResult.record?.envelope || incoming.envelope;
  const eventType = String(persistedEnvelope?.eventType || incoming.eventType);
  const handlerName = domainValidation.handler?.eventType || "opaque";
  const rawCharacterId = String(persistedEnvelope?.characterId || "").trim();
  let canonicalCharacterId = associateTelemetryRecordCharacter({
    recordId: recordResult.record?.id,
    memberId,
    deviceId,
    rawCharacterId,
  });
  let changedSections = [];

  if (incoming.kind === "state" && recordResult.record) {
    const persistedRecord = {
      ...incoming,
      envelope: persistedEnvelope,
      eventType,
    };
    // A resent upload keeps its record's first receipt time, so sending a
    // future-dated one again never makes it newer.
    const { record } = recordResult;
    const capturedAt = isPlausibleCaptureTime(record.capturedAt, record.receivedAt)
      ? persistedEnvelope.capturedAt
      : record.receivedAt;
    const canonicalPayload = canonicalTelemetryPayload(persistedRecord);
    const latestState = storeLatestTelemetryState({
      memberId,
      deviceId,
      rawCharacterId,
      canonicalCharacterId,
      eventType,
      handlerName,
      streamKey: incoming.streamKey,
      revision: incoming.revision,
      envelopeSchemaVersion: persistedEnvelope.schemaVersion,
      payloadSchemaVersion: incoming.payloadSchemaVersion,
      capturedAt,
      receivedAt,
      recordId: recordResult.record.id,
      envelope: persistedEnvelope,
      payload: canonicalPayload,
    });

    if (latestState?.recordId === recordResult.record.id) {
      withGuildDatabase((db) => projectPublicGameDataInDatabase(db, {
        eventType,
        envelope: persistedEnvelope,
        payload: canonicalPayload,
      }));
    }

    // The character read model the website renders from (ReadModel/).
    ensureCharacterReadModelCurrent();
    const readModelResult = withGuildDatabase((db) => projectTelemetryStateInDatabase(db, {
      memberId,
      deviceId,
      rawCharacterId,
      eventType,
      payload: canonicalPayload,
      capturedAt,
      receivedAt,
      recordId: recordResult.record.id,
      revision: incoming.revision,
      installationId: persistedEnvelope.installationId || "",
    }));
    canonicalCharacterId = canonicalCharacterId || readModelResult.characterId;
    changedSections = readModelResult.changed;
  }

  // Events a handler analyses (economic observations) are recorded by that
  // handler; the transport stays unaware of what they mean.
  let recordedEvent = null;
  if (incoming.kind === "event" && recordResult.record && domainValidation.handler?.recordEvent) {
    recordedEvent = withGuildDatabase((db) => domainValidation.handler.recordEvent(db, {
      eventType,
      envelope: persistedEnvelope,
      memberId,
      deviceId,
      rawCharacterId,
      canonicalCharacterId: canonicalCharacterId || "",
      recordId: recordResult.record.id,
      streamKey: incoming.streamKey,
      receivedAt,
    }));
  }

  advanceTelemetryStreamHead({
    deviceId,
    streamKey: incoming.streamKey,
    revision: incoming.revision,
    idempotencyKey: incoming.idempotencyKey,
    receivedAt,
  });
  pruneRawTelemetryHistory({ deviceId, streamKey: incoming.streamKey });

  return {
    status: recordResult.status,
    record: recordResult.record,
    receiptKey: recordResult.receiptKey,
    canonicalCharacterId,
    rawCharacterId,
    changedSections,
    recordedEvent,
    handlerName,
  };
}
