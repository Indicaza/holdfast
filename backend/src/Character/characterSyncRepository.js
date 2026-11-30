import { withGuildTransaction } from "../Data/database.js";
import { learnGameDataFromSnapshotInDatabase } from "../GameData/gameDataCatalog.js";
import { publishCharacterChanged } from "../Live/characterChangeEvents.js";
import { publishLiveUpdate } from "../Live/liveUpdateBus.js";
import { publishPlayerChanged } from "../Live/playerChangeEvents.js";
import { HOLDFAST_GUILD_ID } from "../Guild/guildScope.js";
import { effectiveCaptureTime, firstSnapshotReceiptSql, isPlausibleCaptureTime } from "./captureTime.js";
import {
  ensureCharacterSnapshotObservabilitySchema,
  recordCharacterSnapshotInDatabase,
} from "./characterSnapshotRepository.js";
import {
  realmCharacterIdInDatabase,
  recordGuildweaverCharacterAliasInDatabase,
  resolveGuildweaverCharacterIdentityInDatabase,
} from "./characterIdentityRepository.js";
import {
  isOlderSnapshot,
  mergeCharacterSnapshot,
  snapshotCapturedAt,
} from "./characterSnapshotIntegrity.js";
import { sectionsFromCharacterSnapshot } from "./ReadModel/projectors.js";
import { applySectionsInDatabase, replayPendingTelemetryInDatabase } from "./ReadModel/readModelWriter.js";
import { readCharacterSectionsInDatabase } from "./ReadModel/sectionStore.js";
import { ensureCharacterReadModelCurrent } from "./ReadModel/rebuildReadModel.js";
import { projectionSnapshot } from "./schemaV3Projection.js";
import { sanitizeTelemetryValue } from "./telemetryRecordRepository.js";
import {
  ensureTelemetryProjectionSchema,
  projectTelemetrySnapshotInDatabase,
} from "./telemetryProjection.js";

const MAX_PROFILE_PROFESSIONS = 6;

function text(value, maxLength) {
  return String(value || "").trim().slice(0, maxLength);
}

function characterNames(snapshot) {
  const firstName = text(snapshot?.firstName ?? snapshot?.name, 40);
  const lastName = text(snapshot?.lastName, 40);
  const reportedFullName = text(snapshot?.fullName, 96);
  const fullName = reportedFullName || [firstName, lastName].filter(Boolean).join(" ");
  return {
    firstName,
    lastName,
    fullName: fullName || firstName,
  };
}

function professionNames(value) {
  if (!Array.isArray(value)) return [];
  const names = [];
  const seen = new Set();

  for (const profession of value) {
    const name = text(profession?.name, 40);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    names.push(name);
    if (names.length >= MAX_PROFILE_PROFESSIONS) break;
  }

  return names;
}

function preferredCharacterId(snapshot) {
  const anonymousCharacterId = text(snapshot?.characterId, 128);
  if (anonymousCharacterId) return `guildweaver-id:${anonymousCharacterId}`;

  const guid = text(snapshot?.guid, 96);
  if (guid) return guid;

  const characterKey = text(snapshot?.characterKey, 160);
  if (characterKey) return `guildweaver:${characterKey}`;

  return "";
}

// The character read model takes the snapshot as captured (not merged): per
// section, the newest capture wins and partial sections only fill gaps.
function projectReadModel(db, { characterId, memberId, rawCharacterId, snapshot, capturedAt, receivedAt }) {
  const changed = applySectionsInDatabase(db, {
    characterId,
    sections: sectionsFromCharacterSnapshot(snapshot),
    capturedAt,
    receivedAt,
    source: "character_snapshot",
  });
  replayPendingTelemetryInDatabase(db, { memberId, rawCharacterId, characterId });
  return changed;
}

function parsePayload(value) {
  try {
    return JSON.parse(value || "{}");
  } catch {
    return {};
  }
}

function readProjectionState(db, characterId) {
  return db
    .prepare(`
      SELECT projection.latest_snapshot_id, projection.last_seen_at, snapshots.payload_json
      FROM telemetry_characters projection
      LEFT JOIN character_snapshots snapshots ON snapshots.id = projection.latest_snapshot_id
      WHERE projection.character_id = ?
      LIMIT 1
    `)
    .get(characterId);
}

// A snapshot's capture time for ordering. A future-dated one counts from when
// it was first received, so sending it again never makes it newer, even once
// its date has passed.
function snapshotOrderTime(db, characterId, reportedCapturedAt, receivedAt) {
  const firstReceipt = db
    .prepare(`SELECT ${firstSnapshotReceiptSql("?", "?")} AS received_at`)
    .get(characterId, reportedCapturedAt);
  return effectiveCaptureTime(reportedCapturedAt, firstReceipt?.received_at || receivedAt);
}

// When the character was last seen. A future time stored before capture times
// were checked is replaced by its newest section's, so older uploads are
// still recognised.
function knownLastSeenAt(db, characterId, storedLastSeenAt, receivedAt) {
  if (isPlausibleCaptureTime(storedLastSeenAt, receivedAt)) return storedLastSeenAt;
  const sections = Object.values(readCharacterSectionsInDatabase(db, characterId));
  return sections.map((section) => section.capturedAt).sort().at(-1) || "";
}

function findDuplicateSnapshot(db, characterId, capturedAt, payload) {
  return db
    .prepare(`
      SELECT snapshots.id, snapshots.captured_at, ingests.received_at, ingests.bridge_revision
      FROM character_snapshots snapshots
      LEFT JOIN character_snapshot_ingests ingests ON ingests.snapshot_id = snapshots.id
      WHERE snapshots.character_id = ? AND snapshots.captured_at = ? AND snapshots.payload_json = ?
      ORDER BY snapshots.id DESC
      LIMIT 1
    `)
    .get(characterId, capturedAt, JSON.stringify(payload ?? {}));
}

function snapshotFromDuplicate(duplicate, characterId, source, payload) {
  return {
    id: Number(duplicate.id),
    characterId,
    source,
    capturedAt: duplicate.captured_at,
    receivedAt: duplicate.received_at || duplicate.captured_at,
    bridgeRevision:
      duplicate.bridge_revision === null || duplicate.bridge_revision === undefined
        ? null
        : Number(duplicate.bridge_revision),
    payload,
  };
}

function currentCharacterResult(db, characterId, incomingNames) {
  const row = db
    .prepare(`
      SELECT name, race, class_name, spec, professions_json, is_main
      FROM characters
      WHERE id = ?
      LIMIT 1
    `)
    .get(characterId);
  if (!row) return null;

  let professions = [];
  try {
    professions = JSON.parse(row.professions_json || "[]");
  } catch {
    professions = [];
  }

  return {
    id: characterId,
    name: row.name,
    firstName: incomingNames.firstName,
    lastName: incomingNames.lastName,
    fullName: row.name,
    race: row.race,
    className: row.class_name,
    spec: row.spec,
    professions: Array.isArray(professions) ? professions : [],
    isMain: Boolean(row.is_main),
  };
}

export async function syncGuildweaverCharacter({
  memberId,
  snapshot: uploadedSnapshot,
  source = "guildweaver",
  deviceId = "",
  bridgeRevision = null,
  receivedAt = new Date().toISOString(),
}) {
  // Everything stored comes from the sanitized copy. Only the ids that find
  // the character use the upload: redacting a GUID would merge every
  // character identified by one.
  const snapshot = sanitizeTelemetryValue(uploadedSnapshot);
  const normalizedMemberId = text(memberId, 96);
  const incomingNames = characterNames(snapshot);
  const incomingName = incomingNames.fullName;

  if (!normalizedMemberId || !incomingName) {
    return { status: "invalid", character: null, snapshot: null };
  }

  ensureCharacterReadModelCurrent();
  const result = withGuildTransaction((db) => {
    const member = db
      .prepare("SELECT id FROM members WHERE id = ?")
      .get(normalizedMemberId);
    if (!member) {
      return { status: "member-not-found", character: null, snapshot: null };
    }

    ensureTelemetryProjectionSchema(db);
    ensureCharacterSnapshotObservabilitySchema(db);

    const preferredId = preferredCharacterId(uploadedSnapshot);
    const rawCharacterId = text(uploadedSnapshot?.characterId, 200);
    const realm = text(snapshot?.realm ?? snapshot?.realmName, 120);
    const region = text(snapshot?.region, 32);
    const existingCharacter = resolveGuildweaverCharacterIdentityInDatabase({
      db,
      memberId: normalizedMemberId,
      deviceId,
      rawCharacterId,
      preferredCharacterId: preferredId,
      characterName: incomingName,
      realm,
      region,
    });

    const existingCount = Number(
      db
        .prepare("SELECT COUNT(*) AS count FROM characters WHERE member_id = ?")
        .get(normalizedMemberId)?.count || 0,
    );
    const nextSortOrder = Number(
      db
        .prepare(
          "SELECT COALESCE(MAX(sort_order), -1) + 1 AS sort_order FROM characters WHERE member_id = ?",
        )
        .get(normalizedMemberId)?.sort_order || 0,
    );
    const characterId = existingCharacter?.id || realmCharacterIdInDatabase(db, normalizedMemberId, preferredId, { realm, region });
    if (!characterId) {
      return { status: "invalid", character: null, snapshot: null };
    }

    const isMain = existingCharacter ? Boolean(existingCharacter.is_main) : existingCount === 0;
    const sortOrder = existingCharacter ? Number(existingCharacter.sort_order) : nextSortOrder;
    const reportedCapturedAt = snapshotCapturedAt(snapshot);
    const capturedAt = snapshotOrderTime(db, characterId, reportedCapturedAt, receivedAt);
    const readModelUpdate = {
      characterId,
      memberId: normalizedMemberId,
      rawCharacterId,
      snapshot,
      capturedAt,
      receivedAt,
    };
    const currentProjection = existingCharacter ? readProjectionState(db, characterId) : null;

    const lastSeenAt = currentProjection?.last_seen_at
      ? knownLastSeenAt(db, characterId, currentProjection.last_seen_at, receivedAt)
      : "";

    if (existingCharacter && isOlderSnapshot(capturedAt, lastSeenAt)) {
      const staleSnapshot = recordCharacterSnapshotInDatabase({
        db,
        characterId,
        source,
        capturedAt: reportedCapturedAt,
        receivedAt,
        deviceId,
        bridgeRevision,
        payload: snapshot,
      });

      recordGuildweaverCharacterAliasInDatabase({
        db,
        memberId: normalizedMemberId,
        deviceId,
        installationId: snapshot?.installationId,
        rawCharacterId,
        characterId,
        characterName: incomingName,
        realm,
        region,
        observedAt: receivedAt,
      });
      const changedSections = projectReadModel(db, readModelUpdate);

      return {
        status: "stale",
        changedSections,
        character: currentCharacterResult(db, characterId, incomingNames),
        snapshot: staleSnapshot,
        preservedSections: [],
      };
    }

    // Snapshots stored before this was sanitized can still hold private fields,
    // and merging keeps fields the new one does not have.
    const previousPayload = sanitizeTelemetryValue(parsePayload(currentProjection?.payload_json));
    const mergeResult = mergeCharacterSnapshot(previousPayload, snapshot);
    const materializedSnapshot = mergeResult.snapshot;
    const names = characterNames(materializedSnapshot);
    const name = names.fullName || incomingName;
    const race = text(materializedSnapshot?.race?.name ?? materializedSnapshot?.race, 32);
    const className = text(materializedSnapshot?.class?.name ?? materializedSnapshot?.class, 32);
    const spec = text(
      materializedSnapshot?.specialization?.name ??
        materializedSnapshot?.spec?.name ??
        materializedSnapshot?.spec,
      48,
    );
    const professions = professionNames(materializedSnapshot?.professions);

    db.prepare(`
      INSERT INTO characters (
        id, member_id, name, race, class_name, spec, professions_json, is_main, sort_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        member_id = excluded.member_id,
        name = excluded.name,
        race = excluded.race,
        class_name = excluded.class_name,
        spec = excluded.spec,
        professions_json = excluded.professions_json,
        is_main = excluded.is_main,
        sort_order = excluded.sort_order
      WHERE characters.member_id = excluded.member_id
    `).run(
      characterId,
      normalizedMemberId,
      name,
      race,
      className,
      spec,
      JSON.stringify(professions),
      isMain ? 1 : 0,
      sortOrder,
    );

    recordGuildweaverCharacterAliasInDatabase({
      db,
      memberId: normalizedMemberId,
      deviceId,
      installationId: materializedSnapshot?.installationId,
      rawCharacterId,
      characterId,
      characterName: name,
      realm: text(materializedSnapshot?.realm ?? materializedSnapshot?.realmName, 120),
      region: text(materializedSnapshot?.region, 32),
      observedAt: receivedAt,
    });

    const updatedAt = new Date().toISOString();
    db.prepare(`
      UPDATE members
      SET profile_updated_at = ?, updated_at = ?
      WHERE id = ?
    `).run(updatedAt, updatedAt, normalizedMemberId);

    const duplicate = findDuplicateSnapshot(db, characterId, reportedCapturedAt, materializedSnapshot);
    let storedSnapshot;
    let status = existingCharacter ? "updated" : "created";

    if (duplicate) {
      storedSnapshot = snapshotFromDuplicate(duplicate, characterId, source, materializedSnapshot);
      status = "unchanged";
    } else {
      storedSnapshot = recordCharacterSnapshotInDatabase({
        db,
        characterId,
        source,
        capturedAt: reportedCapturedAt,
        receivedAt,
        deviceId,
        bridgeRevision,
        payload: materializedSnapshot,
      });
    }

    const projectedSnapshot = projectionSnapshot(materializedSnapshot);
    projectTelemetrySnapshotInDatabase({
      db,
      characterId,
      snapshotId: storedSnapshot.id,
      snapshot: projectedSnapshot,
      capturedAt,
    });

    learnGameDataFromSnapshotInDatabase(db, projectedSnapshot, {
      source: "telemetry",
      observedAt: capturedAt,
    });
    const changedSections = projectReadModel(db, readModelUpdate);

    return {
      status,
      character: {
        id: characterId,
        name,
        firstName: names.firstName,
        lastName: names.lastName,
        fullName: names.fullName,
        race,
        className,
        spec,
        professions,
        isMain,
      },
      snapshot: storedSnapshot,
      preservedSections: mergeResult.preservedSections,
      changedSections,
    };
  });

  if (result.character?.id) {
    publishCharacterChanged({
      characterId: result.character.id,
      memberId: normalizedMemberId,
      sections: result.changedSections || [],
    });
  }
  if (result.status === "created" || result.status === "updated") {
    publishPlayerChanged(normalizedMemberId);
    // Holdfast's roster shows members' characters; only its members hear.
    publishLiveUpdate({
      topics: ["members"],
      source: "guildweaver.character",
      entityId: result.character.id,
      guildId: HOLDFAST_GUILD_ID,
    });
    publishLiveUpdate({
      topics: ["guildweaver"],
      source: "guildweaver.character",
      entityId: result.character.id,
      permission: "site.admin",
    });
  }

  return result;
}
