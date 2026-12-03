// The dungeon loot catalog: Dungeon → Boss/Source → Items, reconciled from
// three kinds of evidence (see lootModel.js) and versioned.
//
// Rules the reconciliation keeps:
// - A loot window or a roll proves an item was offered there. It adds or
//   refreshes an entry. Not seeing an item never changes anything.
// - The journal's list for a boss is what the client advertises. An item is
//   marked removed only when a complete, newer list for the same boss and
//   difficulty no longer has it; the old entry and every snapshot stay.
// - Every change of what the catalog claims gets a revision and a row in
//   dungeon_loot_changes. Refreshing evidence of a known claim does not.

import { createHash } from "node:crypto";

import { withGuildDatabase } from "../Data/database.js";
import { gameBuildKey } from "../GameData/gameDataCatalog.js";
import { gameContext, gameInteger, gameText } from "../GameData/publicGameDataModel.js";
import { learnPublicItemInDatabase } from "../GameData/publicGameDataProjection.js";
import { observedItemDefinitionsInDatabase } from "../GameData/publicGameDataRepository.js";
import { itemsInDatabase } from "../Market/marketRepository.js";
import { richerLines, tooltipRichness } from "../Items/tooltipRows.js";
import { inventoryTypeIndex } from "../Market/marketCategories.js";
import { referenceItemFacts, referenceSourcesOf } from "../Atlas/referenceLoot.js";
import { outputsByAttribution } from "./lootAttribution.js";
import { observedDungeon } from "./dungeonIdentity.js";
import { bestConfidence, compareBuilds, CONFIDENCE_ORDER, dungeonInstance, isObject, listOf, normalizedName, pinnedRollSource, slotLabel, sourceConfidence,
  wishlistItemKey } from "./lootModel.js";

const REVISION_KEY = "dungeon_loot_revision";

function hash(values) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function isoTime(value) {
  const parsed = new Date(typeof value === "number" ? value * 1000 : value);
  return Number.isNaN(parsed.getTime()) ? "1970-01-01T00:00:00.000Z" : parsed.toISOString();
}

export function lootCatalogRevisionInDatabase(db) {
  return Number(db.prepare("SELECT value FROM app_meta WHERE key = ?").get(REVISION_KEY)?.value) || 0;
}

// One ingest's changes share one revision, allocated on the first change.
function changeBatch(db, at) {
  let revision = null;
  const insert = db.prepare(`INSERT INTO dungeon_loot_changes (revision, changed_at, kind, instance_id, difficulty_id, source_kind, source_id,
    source_name, item_id, provenance, game_build, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const sources = new Set();
  return {
    revision() {
      if (revision === null) {
        revision = lootCatalogRevisionInDatabase(db) + 1;
        db.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(REVISION_KEY, String(revision), at);
      }
      return revision;
    },
    note(kind, entry, detail = {}) {
      insert.run(this.revision(), at, kind, entry.instanceId, entry.difficultyId, entry.sourceKind, entry.sourceId, entry.sourceName || "",
        entry.itemId ?? null, entry.provenance, entry.build || "", JSON.stringify(detail));
    },
    // A new source is announced once, however many items arrive with it.
    firstOfSource(entry) {
      const key = `${entry.instanceId}:${entry.sourceKind}:${entry.sourceId}`;
      if (sources.has(key)) return false;
      sources.add(key);
      return true;
    },
    get changed() { return revision !== null; },
  };
}

function noteInstance(db, instance, at, journalInstanceId = null) {
  db.prepare(`INSERT INTO dungeon_loot_instances (instance_id, name, instance_type, journal_instance_id, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(instance_id) DO UPDATE SET
      name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE name END,
      instance_type = CASE WHEN excluded.instance_type <> '' THEN excluded.instance_type ELSE instance_type END,
      journal_instance_id = COALESCE(excluded.journal_instance_id, journal_instance_id),
      first_seen_at = MIN(first_seen_at, excluded.first_seen_at), last_seen_at = MAX(last_seen_at, excluded.last_seen_at)`)
    .run(instance.instanceId, instance.name || "", instance.type, journalInstanceId, at, at);
}

// Adds one piece of evidence that `itemId` comes from a source. Returns
// what it did: "created", "refreshed" or "restored".
function touchEntry(db, batch, entry) {
  const existing = db.prepare(`SELECT * FROM dungeon_loot_entries WHERE instance_id = ? AND difficulty_id = ? AND source_kind = ? AND source_id = ?
    AND item_id = ? AND provenance = ?`).get(entry.instanceId, entry.difficultyId, entry.sourceKind, entry.sourceId, entry.itemId, entry.provenance);
  if (existing) {
    const newer = entry.at >= existing.last_seen_at;
    const restored = existing.status === "removed" && entry.provenance === "encounter_journal" && entry.at > (existing.removed_at || "");
    db.prepare(`UPDATE dungeon_loot_entries SET evidence_count = evidence_count + 1,
      first_seen_at = MIN(first_seen_at, ?), last_seen_at = MAX(last_seen_at, ?),
      first_build = CASE WHEN ? < first_seen_at AND ? <> '' THEN ? ELSE first_build END,
      last_build = CASE WHEN ? = 1 AND ? <> '' THEN ? ELSE last_build END,
      source_name = CASE WHEN source_name = '' THEN ? ELSE source_name END,
      status = CASE WHEN ? = 1 THEN 'active' ELSE status END, removed_at = CASE WHEN ? = 1 THEN NULL ELSE removed_at END,
      revision = CASE WHEN ? = 1 THEN ? ELSE revision END WHERE id = ?`)
      .run(entry.at, entry.at, entry.at, entry.build, entry.build, newer ? 1 : 0, entry.build, entry.build, entry.sourceName || "",
        restored ? 1 : 0, restored ? 1 : 0, restored ? 1 : 0, restored ? batch.revision() : 0, existing.id);
    if (restored) {
      // Listed again on the build that dropped it: two lists disagree.
      const removedOn = db.prepare(`SELECT game_build FROM dungeon_loot_changes WHERE kind = 'potentially_removed' AND instance_id = ? AND difficulty_id = ?
        AND source_kind = ? AND source_id = ? AND item_id = ? ORDER BY id DESC LIMIT 1`)
        .get(entry.instanceId, entry.difficultyId, entry.sourceKind, entry.sourceId, entry.itemId)?.game_build || "";
      const sameBuild = compareBuilds(entry.build, removedOn) === 0;
      batch.note(sameBuild ? "conflict" : "restored", entry, { removedAt: existing.removed_at, removedOnBuild: removedOn || null,
        reason: sameBuild ? "listed_again_on_the_build_that_dropped_it" : "listed_again" });
      return "restored";
    }
    return "refreshed";
  }

  const sourceKnown = db.prepare("SELECT 1 FROM dungeon_loot_entries WHERE instance_id = ? AND source_kind = ? AND source_id = ? LIMIT 1")
    .get(entry.instanceId, entry.sourceKind, entry.sourceId);
  const itemRows = db.prepare("SELECT provenance, status FROM dungeon_loot_entries WHERE instance_id = ? AND item_id = ?").all(entry.instanceId, entry.itemId);
  db.prepare(`INSERT INTO dungeon_loot_entries (instance_id, difficulty_id, source_kind, source_id, source_name, item_id, provenance, evidence_count,
    first_seen_at, last_seen_at, first_build, last_build, status, revision) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'active', ?)`)
    .run(entry.instanceId, entry.difficultyId, entry.sourceKind, entry.sourceId, entry.sourceName || "", entry.itemId, entry.provenance,
      entry.at, entry.at, entry.build || "", entry.build || "", batch.revision());
  if (!sourceKnown && entry.sourceKind !== "instance" && batch.firstOfSource(entry)) batch.note("new_source", { ...entry, itemId: null });
  if (!itemRows.length) batch.note("new_item", entry);
  else if (entry.provenance === "encounter_journal") batch.note("advertised_added", entry);
  else batch.note("observed", entry);
  // Seen in the game after the journal stopped listing it.
  if (entry.provenance !== "encounter_journal" && itemRows.some((row) => row.provenance === "encounter_journal" && row.status === "removed")) {
    batch.note("conflict", entry, { reason: "seen_after_the_journal_delisted_it" });
  }
  return "created";
}

// The catalog counts a sighting once: an item on one corpse (its GUID on
// its realm and game build; never the observer's locale or account), under
// the source it is counted for. True the first time (dungeon_loot_sightings).
function firstSighting(db, parts, at) {
  return db.prepare("INSERT OR IGNORE INTO dungeon_loot_sightings (sighting_key, first_seen_at) VALUES (?, ?)").run(hash(parts), at).changes > 0;
}

// One drop, seen by one player's client both in a loot window (or a loot
// message) and in the group roll that followed, is one observation, not
// two. Both carry the client's dungeon run (context.dungeonRun.runId), so a
// run's sightings and rolls of one item are paired one to one: evidence
// whose partner of the other kind is already there pairs with it and adds
// no count. Each piece of evidence registers once (`evidenceId`), however
// often it is re-sent or revised. Without a run id nothing is paired. Two
// players' clients have different runs: their rolls are matched as one roll
// (sameRollSeenByAnother), their identical windows as one window (seenNearby).
const RUN_ID = /^[\w:.-]{1,160}$/;

function runIdOf(payload) {
  const runId = payload?.context?.dungeonRun?.runId;
  return typeof runId === "string" && RUN_ID.test(runId) ? runId : null;
}

function pairedInRun(db, { memberId, runId, itemId, kind, evidenceId, at }) {
  if (!runId || !memberId || !itemId) return false;
  const base = ["run_drop", String(memberId), runId, itemId];
  if (!firstSighting(db, [...base, kind, "evidence", String(evidenceId)], at)) return false;
  const known = db.prepare("SELECT 1 FROM dungeon_loot_sightings WHERE sighting_key = ?");
  const count = (which) => {
    let n = 0;
    while (known.get(hash([...base, which, n]))) n += 1;
    return n;
  };
  const mine = count(kind);
  const theirs = count(kind === "roll" ? "sighting" : "roll");
  firstSighting(db, [...base, kind, mine], at);
  return mine < theirs;
}

// A corpse's loot window inside a dungeon. `itemIds` are the confirmed items
// to count (live ingestion passes the ones the observation had not reported
// before); each becomes one sighting from that creature. Items the window
// did not tie to the corpse (Loot/lootAttribution.js) are sightings in the
// dungeon with no source: never the creature's, never a boss's.
export function projectLootWindowInDatabase(db, { envelope, itemIds = [], includeUnconfirmed = true, memberId = null }) {
  const payload = envelope?.payload;
  const instance = observedDungeon(payload?.context?.instance)?.instance;
  const npcId = gameInteger(payload?.source?.npcId, 1);
  const unconfirmed = includeUnconfirmed ? outputsByAttribution(payload).unconfirmed : [];
  if (!instance || !npcId || (!itemIds.length && !unconfirmed.length)) return { status: "skipped", counted: 0 };
  const at = isoTime(envelope.capturedAt);
  const build = gameBuildKey(envelope.gameBuild);
  const corpse = ["corpse", build, String(envelope.region || ""), String(envelope.realm || ""), String(payload.source.guid || "")];
  const batch = changeBatch(db, at);
  noteInstance(db, instance, at);
  // Quest drops depend on who is on the quest; they are not gear.
  const quest = new Set((listOf(payload.outputs) || []).filter((output) => output?.isQuestItem === true).map((output) => gameInteger(output.itemId, 1)));
  const scope = { instanceId: instance.instanceId, difficultyId: instance.difficultyId, provenance: "loot_window", at, build };
  // The player's run learns what this window showed, for a roll that follows
  // (pairedInRun). A creature's confirmed drop still counts as the
  // creature's: only the dungeon-level duplicate is left out.
  const runId = runIdOf(payload);
  const confirmed = new Set(outputsByAttribution(payload).confirmed.map((output) => gameInteger(output?.itemId, 1)).filter(Boolean));
  for (const itemId of confirmed) if (!quest.has(itemId)) pairedInRun(db, { memberId, runId, itemId, kind: "sighting", evidenceId: payload.source.guid, at });
  let counted = 0;
  for (const itemId of itemIds) {
    if (quest.has(itemId) || !firstSighting(db, [...corpse, itemId, "creature"], at)) continue;
    touchEntry(db, batch, { ...scope, sourceKind: "creature", sourceId: npcId, sourceName: gameText(payload.source.name, 120), itemId });
    counted += 1;
  }
  for (const output of unconfirmed) {
    const itemId = gameInteger(output?.itemId, 1);
    if (!itemId || quest.has(itemId) || !firstSighting(db, [...corpse, itemId, "instance"], at)) continue;
    if (pairedInRun(db, { memberId, runId, itemId, kind: "sighting", evidenceId: payload.source.guid, at })) continue;
    touchEntry(db, batch, { ...scope, sourceKind: "instance", sourceId: 0, sourceName: "", itemId });
    counted += 1;
  }
  return { status: "recorded", counted, revision: batch.changed ? batch.revision() : null };
}

// Live ingestion of a mob_loot event: the items the observation had not
// reported before (GameData/publicGameDataProjection.js), counted once per
// corpse whoever reported them.
export function recordLootWindowInDatabase(db, { envelope, newItemIds = [], memberId = null }) {
  return projectLootWindowInDatabase(db, { envelope, itemIds: newItemIds, memberId });
}

// Two guildmates looking at the same corpse, or reading the same loot
// message, report it within seconds of each other. Without a corpse GUID
// the match is the dungeon, build, realm and what was seen, in the same or
// the neighbouring DUNGEON_LOOT_BUCKET_SECONDS window; merging two real,
// identical sightings that close together only undercounts.
const DUNGEON_LOOT_BUCKET_SECONDS = 120;

function seenNearby(db, parts, seconds, at) {
  const bucket = Math.floor(seconds / DUNGEON_LOOT_BUCKET_SECONDS);
  const keys = [bucket - 1, bucket, bucket + 1].map((value) => hash([...parts, value]));
  const known = db.prepare("SELECT 1 FROM dungeon_loot_sightings WHERE sighting_key = ?");
  if (keys.some((key) => known.get(key))) return true;
  db.prepare("INSERT OR IGNORE INTO dungeon_loot_sightings (sighting_key, first_seen_at) VALUES (?, ?)").run(keys[1], at);
  return false;
}

// dungeon_loot: items seen in a dungeon with no readable source (Forever's
// hidden creature GUIDs, or a loot message). Each item is one sighting in
// the dungeon under no source: never a creature's or a boss's, never in a
// drop rate. A resend of the same observation counts nothing, and a newer
// revision of it only the items it did not hold before; the same window or
// message reported by another guildmate counts nothing; an item the
// player's client also saw rolled for in the same run is that roll's drop
// (pairedInRun).
export function recordDungeonLootInDatabase(db, { envelope, memberId, rawCharacterId }) {
  const payload = envelope?.payload;
  const instance = observedDungeon(payload?.context?.instance)?.instance;
  if (!instance) return { status: "skipped", counted: 0 };
  const build = gameBuildKey(envelope.gameBuild);
  const observedSeconds = gameInteger(payload.capture?.observedAt, 1) ?? gameInteger(envelope.capturedAt, 1) ?? 0;
  const at = isoTime(observedSeconds || envelope.capturedAt);
  const outputs = (listOf(payload.outputs) || []).filter((output) => gameInteger(output?.itemId, 1) && output.isQuestItem !== true);
  const context = gameContext(envelope);
  for (const output of outputs) learnPublicItemInDatabase(db, output, context, { capturedAt: at });
  if (!outputs.length) return { status: "skipped", counted: 0 };
  const observer = ["dungeon_loot", String(memberId), String(rawCharacterId || envelope.characterId || ""), payload.observationId];
  const firstTime = firstSighting(db, observer, at);
  const itemIds = [...new Set(outputs.map((output) => gameInteger(output.itemId, 1)))];
  const itemKey = (itemId) => hash([...observer, "item", itemId]);
  const seenItem = db.prepare("SELECT 1 FROM dungeon_loot_sightings WHERE sighting_key = ?");
  // An observation counted before items were kept one by one: all of it was.
  const legacy = !firstTime && itemIds.every((itemId) => !seenItem.get(itemKey(itemId)));
  const fresh = itemIds.filter((itemId) => firstSighting(db, [...observer, "item", itemId], at));
  if (legacy || !fresh.length) return { status: "duplicate", counted: 0 };
  const runId = runIdOf(payload);
  const paired = new Set(fresh.filter((itemId) => pairedInRun(db, { memberId, runId, itemId, kind: "sighting", evidenceId: payload.observationId, at })));
  if (firstTime) {
    const place = [payload.evidence, build, String(envelope.region || ""), String(envelope.realm || ""), instance.instanceId, instance.difficultyId];
    const contents = outputs.map((output) => `${gameInteger(output.itemId, 1)}x${gameInteger(output.quantity ?? 1, 1) ?? 1}`).sort();
    if (seenNearby(db, [...place, contents.join(",")], observedSeconds, at)) return { status: "seen_by_another", counted: 0 };
  }
  const batch = changeBatch(db, at);
  noteInstance(db, instance, at);
  let counted = 0;
  for (const itemId of fresh.filter((id) => !paired.has(id))) {
    touchEntry(db, batch, { instanceId: instance.instanceId, difficultyId: instance.difficultyId, sourceKind: "instance", sourceId: 0, sourceName: "",
      itemId, provenance: "loot_window", at, build });
    counted += 1;
  }
  return { status: "recorded", counted, revision: batch.changed ? batch.revision() : null };
}

// Two clients in one group start the same roll within a second or two of
// each other; two different rolls of one item in one dungeon this close
// together are rare, and merging them only undercounts.
const ROLL_MATCH_SECONDS = 120;

// The source a client may name for its roll (source_npc_id) is not part of
// the match: the looter's client can name one while the others cannot.
function sameRollSeenByAnother(db, { rowId, memberId, rawCharacterId, itemId, instance, build, startedAt }) {
  return Boolean(db.prepare(`SELECT 1 FROM loot_roll_events WHERE id <> ? AND item_id = ? AND instance_id = ? AND COALESCE(difficulty_id, -1) = ?
    AND game_build = ? AND ABS(started_at - ?) <= ? AND NOT (member_id = ? AND raw_character_id = ?) LIMIT 1`)
    .get(rowId, itemId, instance.instanceId, instance.difficultyId ?? -1, build, startedAt, ROLL_MATCH_SECONDS, String(memberId), rawCharacterId));
}

// A Need/Greed roll one player saw. Private (it names the account); the
// catalog only learns "this item was rolled for in this dungeon", under the
// dungeon itself, never a creature: a roll is not tied to a corpse by the
// loot window's source pairs, so even a single-corpse pin
// (loot_window_single_source) stays the player's own record (source_npc_id).
// Every outcome counts (offered, won, not_won: someone else's win is still
// an offer seen). A resend of the same roll updates its outcome and is never
// a second sighting.
export function recordLootRollInDatabase(db, { envelope, memberId, rawCharacterId }) {
  const payload = envelope.payload;
  const itemId = gameInteger(payload.item.itemId, 1);
  const itemKey = wishlistItemKey(itemId, payload.item.itemKey);
  const rollKey = hash(["roll", String(memberId), String(envelope.installationId || ""), payload.rollKey]);
  const now = Math.floor(Date.now() / 1000);
  const instance = observedDungeon(payload.context?.instance)?.instance;
  const pinned = pinnedRollSource(payload)?.npcId ?? null;
  const acquiredBasis = payload.outcome === "won" ? String(payload.acquired?.basis || "") : "";
  const existing = db.prepare("SELECT id, outcome FROM loot_roll_events WHERE roll_key = ?").get(rollKey);
  if (existing) {
    // "won" is evidence the player received it; a later resend never takes it back.
    if (existing.outcome !== "won" && payload.outcome !== existing.outcome) {
      db.prepare("UPDATE loot_roll_events SET outcome = ?, acquired_basis = ?, updated_at = ? WHERE id = ?").run(payload.outcome, acquiredBasis, now, existing.id);
    }
    return { status: "updated", rollId: existing.id };
  }
  const inserted = db.prepare(`INSERT INTO loot_roll_events (roll_key, member_id, raw_character_id, item_id, item_key, instance_id, difficulty_id,
    source_npc_id, encounter_id, game_build, outcome, acquired_basis, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(rollKey, String(memberId), String(rawCharacterId || envelope.characterId || ""), itemId, itemKey, instance?.instanceId ?? null,
      instance?.difficultyId ?? null, pinned, gameInteger(payload.context?.encounter?.id, 1), gameBuildKey(envelope.gameBuild), payload.outcome,
      acquiredBasis, gameInteger(payload.startedAt, 1), now);
  if (instance) {
    const at = isoTime(payload.startedAt);
    const batch = changeBatch(db, at);
    noteInstance(db, instance, at);
    learnPublicItemInDatabase(db, payload.item, gameContext(envelope), { capturedAt: at });
    // The same roll seen by another character in the group is one roll:
    // each client has its own roll key, so it is matched by item, place,
    // build and start time instead (ROLL_MATCH_SECONDS).
    const character = String(rawCharacterId || envelope.characterId || "");
    // The roll of a drop this player's client already saw in a window (or a
    // loot message) of the same run is that sighting, not a second one.
    const paired = pairedInRun(db, { memberId, runId: runIdOf(payload), itemId, kind: "roll", evidenceId: rollKey, at });
    if (!paired && !sameRollSeenByAnother(db, { rowId: Number(inserted.lastInsertRowid), memberId, rawCharacterId: character, itemId, instance,
      build: gameBuildKey(envelope.gameBuild), startedAt: gameInteger(payload.startedAt, 1) })) {
      touchEntry(db, batch, { instanceId: instance.instanceId, difficultyId: instance.difficultyId, sourceKind: "instance",
        sourceId: 0, sourceName: "", itemId, provenance: "group_roll", at, build: gameBuildKey(envelope.gameBuild) });
    }
  }
  return { status: "created", rollId: Number(inserted.lastInsertRowid) };
}

// The loot a client's Encounter Journal lists for a dungeon's bosses.
// Every boss's list is stored whole; the catalog's advertised entries are
// then brought in line with it.
export function recordLootCatalogSnapshotInDatabase(db, { envelope, memberId, receivedAt = new Date().toISOString() }) {
  const payload = envelope.payload;
  const instance = dungeonInstance({ ...payload.instance, difficultyId: payload.difficultyId });
  const build = gameBuildKey(envelope.gameBuild);
  const at = isoTime(envelope.capturedAt);
  const contributor = hash([memberId]);
  const context = gameContext(envelope);
  // A list filtered to one class or spec says nothing about the rest.
  const unfiltered = !gameInteger(payload.filters?.classId, 1) && !gameInteger(payload.filters?.specId, 1);
  const batch = changeBatch(db, at);
  noteInstance(db, instance, at, gameInteger(payload.instance.journalInstanceId, 1));
  let stored = 0;
  let removed = 0;
  for (const encounter of listOf(payload.encounters)) {
    const encounterId = gameInteger(encounter.journalEncounterId, 1);
    const entries = listOf(encounter.items).map((entry) => (isObject(entry) ? entry : { itemId: entry }));
    const itemIds = [...new Set(entries.map((entry) => gameInteger(entry.itemId, 1)))].sort((a, b) => a - b);
    const complete = payload.complete && encounter.complete && unfiltered;
    const key = hash(["journal", contributor, build, instance.instanceId, instance.difficultyId, encounterId, itemIds, complete]);
    const snapshot = db.prepare(`INSERT OR IGNORE INTO dungeon_loot_snapshots (snapshot_key, contributor_key, instance_id, journal_instance_id, difficulty_id,
      encounter_id, encounter_name, game_build, source_api, complete, item_count, items_json, captured_at, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'encounter_journal', ?, ?, ?, ?, ?)`)
      .run(key, contributor, instance.instanceId, gameInteger(payload.instance.journalInstanceId, 1), instance.difficultyId, encounterId,
        gameText(encounter.name, 120), build, complete ? 1 : 0, itemIds.length, JSON.stringify(itemIds), at, receivedAt);
    // The same list from the same client again: nothing new to learn.
    if (!snapshot.changes) continue;
    stored += 1;
    for (const entry of entries) if (entry.name) learnPublicItemInDatabase(db, entry, context, { capturedAt: at });
    const scope = { instanceId: instance.instanceId, difficultyId: instance.difficultyId, sourceKind: "encounter", sourceId: encounterId,
      sourceName: gameText(encounter.name, 120), provenance: "encounter_journal", at, build };
    const before = db.prepare(`SELECT id, item_id, status, last_seen_at, last_build FROM dungeon_loot_entries WHERE instance_id = ? AND difficulty_id = ?
      AND source_kind = 'encounter' AND source_id = ? AND provenance = 'encounter_journal'`).all(instance.instanceId, instance.difficultyId, encounterId);
    for (const itemId of itemIds) touchEntry(db, batch, { ...scope, itemId });
    // Removal needs a complete list that is not empty (an empty "complete"
    // list is more likely a client that had not loaded the journal), taken
    // later than the entry was last seen, on the same or a newer build.
    if (!complete || !itemIds.length) continue;
    const listed = new Set(itemIds);
    for (const row of before) {
      if (row.status !== "active" || listed.has(row.item_id)) continue;
      const order = compareBuilds(build, row.last_build);
      if (!(at > row.last_seen_at) || order === null || order < 0) continue;
      db.prepare("UPDATE dungeon_loot_entries SET status = 'removed', removed_at = ?, revision = ? WHERE id = ?").run(at, batch.revision(), row.id);
      batch.note("potentially_removed", { ...scope, itemId: row.item_id }, { lastListedOnBuild: row.last_build, missingOnBuild: build, snapshot: key.slice(0, 16) });
      removed += 1;
    }
  }
  return { status: stored ? "recorded" : "duplicate", snapshots: stored, removed, revision: batch.changed ? batch.revision() : null };
}

// Reads -----------------------------------------------------------------------------

// "Classes: Warrior, Paladin" from a tooltip the game rendered. Only what
// the tooltip says: no armor-type or stat rule is ever inferred.
export function classesFromTooltip(lines = []) {
  for (const line of lines) {
    const match = /^Classes:\s*(.+)$/i.exec(String(line?.left || ""));
    if (match) return match[1].split(",").map((name) => name.trim()).filter(Boolean);
  }
  return null;
}

// Item facts for catalog and wishlist rows, by id, from the website's item
// index (the same one the Auction House uses). An item the index does not
// know by name but the Dungeon Atlas's Classic reference loot does gets the
// reference facts, marked `reference` (Atlas/referenceLoot.js); the index,
// fed by what players' clients saw, wins whenever it knows the item.
//
// publicOnly (Atlas/publicAtlas.js): only the public item catalog and the
// reference loot. The index is skipped: reading it writes to it, and its
// tooltips can come from what one player's client captured.
export function lootItemFactsInDatabase(db, itemIds, { publicOnly = false } = {}) {
  const ids = [...new Set(itemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  const facts = new Map();
  const slots = new Map();
  const observedDefinitions = observedItemDefinitionsInDatabase(db, ids);
  for (let start = 0; start < ids.length; start += 200) {
    const chunk = ids.slice(start, start + 200);
    if (publicOnly) {
      for (const row of db.prepare(`SELECT item_id, name, quality_id, icon_file_id FROM public_game_items WHERE item_id IN (${chunk.map(() => "?").join(",")})
        ORDER BY (locale = 'en_US') ASC, captured_at ASC`).all(...chunk)) {
        const name = gameText(row.name);
        facts.set(row.item_id, { name: name || `Item ${row.item_id}`, nameKnown: Boolean(name) && !/^Item [0-9]+$/.test(name),
          qualityId: row.quality_id, iconFileDataId: row.icon_file_id });
      }
      continue;
    }
    const item = itemsInDatabase(db, chunk);
    for (const id of chunk) facts.set(id, item(id));
    for (const row of db.prepare(`SELECT item_id, inventory_type FROM market_item_meta WHERE item_id IN (${chunk.map(() => "?").join(",")})`).all(...chunk)) {
      slots.set(row.item_id, row.inventory_type);
    }
  }
  return (itemId) => {
    const known = facts.get(itemId) || { name: `Item ${itemId}`, nameKnown: false };
    const client = observedDefinitions.get(itemId);
    if (!client && (publicOnly || !known.nameKnown)) {
      const reference = referenceItemFacts(itemId);
      // The curated facts stay; a field they lack (Forever's own items no
      // source grades yet) takes what a player's client reported.
      if (reference) {
        return { ...reference,
          qualityId: reference.qualityId ?? known.qualityId ?? null,
          iconFileDataId: reference.iconFileDataId ?? known.iconFileDataId ?? null };
      }
    }
    const clientName = client?.name && !/^Item [0-9]+$/.test(client.name) ? client.name : null;
    const itemClass = client?.itemClass?.name || known.itemClass || null;
    const itemSubclass = client?.itemSubclass?.name || known.itemSubclass || null;
    const inventoryType = inventoryTypeIndex(client?.equipLocation) ?? slots.get(itemId) ?? null;
    // The client's own render, unless it says nothing (only the name, or
    // still waiting for the item) or the index holds a fuller one.
    const clientLines = tooltipRichness(client?.tooltipLines) > 1 ? client.tooltipLines : [];
    const knownLines = tooltipRichness(known.tooltipLines) > 1 ? known.tooltipLines : [];
    const clientTooltip = clientLines.length > 0 && richerLines(clientLines, knownLines) === clientLines;
    const lines = clientTooltip ? clientLines : knownLines;
    return {
      itemId, itemKey: `i:${itemId}`, name: clientName || known.name, nameKnown: Boolean(clientName || known.nameKnown),
      qualityId: client?.qualityId ?? known.qualityId ?? null,
      iconFileDataId: client?.iconFileDataId ?? known.iconFileDataId ?? null,
      itemLevel: client?.itemLevel ?? known.itemLevel ?? null,
      requiredLevel: client?.requiredLevel ?? known.requiredLevel ?? null,
      itemClass, itemSubclass,
      slot: known.slotName || slotLabel(inventoryType) || null,
      equippable: Boolean(inventoryType) || ["Weapon", "Armor"].includes(itemClass),
      bindType: client?.bindType ?? known.bindType ?? null,
      sellPrice: client?.sellPrice ?? known.sellPrice ?? null,
      classes: classesFromTooltip(lines),
      ...(client ? { itemDefinition: { source: "game_item_definition", gameBuild: client.gameBuild, locale: client.locale } } : {}),
      tooltip: { lines, source: clientTooltip ? "game" : known.tooltipSource || null,
        gameBuild: clientTooltip ? client.gameBuild : known.tooltipBuild || null },
    };
  };
}

// Whether a catalog row belongs to the dungeon itself rather than to a
// creature or boss: rows under the instance, and every group roll (a roll is
// never tied to a corpse). Rolls an older server filed under the creature a
// client pinned them on are read as the dungeon's too; the rows stay as
// they are.
const dungeonLevel = (row) => row.source_kind === "instance" || row.provenance === "group_roll";

function entryFromRow(row) {
  return { provenance: row.provenance, status: row.status, evidenceCount: Number(row.evidence_count), firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at, firstBuild: row.first_build || null, lastBuild: row.last_build || null, removedAt: row.removed_at || null,
    difficultyId: Number(row.difficulty_id), revision: Number(row.revision) };
}

// One provenance's rows (one per difficulty) as one line of evidence.
function evidenceLine(rows) {
  const active = rows.filter((row) => row.status === "active");
  const pool = active.length ? active : rows;
  const last = pool.reduce((a, b) => (a.lastSeenAt >= b.lastSeenAt ? a : b));
  const first = pool.reduce((a, b) => (a.firstSeenAt <= b.firstSeenAt ? a : b));
  return { provenance: rows[0].provenance, status: active.length ? "active" : "removed", evidenceCount: pool.reduce((sum, row) => sum + row.evidenceCount, 0),
    firstSeenAt: first.firstSeenAt, lastSeenAt: last.lastSeenAt, firstBuild: first.firstBuild, lastBuild: last.lastBuild,
    removedAt: active.length ? null : rows.map((row) => row.removedAt).filter(Boolean).sort().at(-1) || null, revision: Math.max(...rows.map((row) => row.revision)) };
}

function itemEvidence(rows, { sourceKind = null } = {}) {
  const byProvenance = new Map();
  for (const row of rows) byProvenance.set(row.provenance, [...(byProvenance.get(row.provenance) || []), row]);
  const evidence = [...byProvenance.values()].map(evidenceLine);
  return { evidence, confidence: sourceConfidence(evidence, { sourceKind }), difficultyIds: [...new Set(rows.filter((row) => row.status === "active").map((row) => row.difficultyId))].sort((a, b) => a - b) };
}

// Bosses the client itself named for this dungeon: kills it reported in
// players' runs. Never a guess from a creature's name or rank.
function verifiedBossNames(db, instanceId) {
  const names = new Set();
  for (const row of db.prepare("SELECT timeline_json, checkpoints_json FROM dungeon_runs WHERE instance_id = ? ORDER BY started_at DESC LIMIT 40").all(instanceId)) {
    let entries = [];
    try { entries = row.checkpoints_json ? JSON.parse(row.checkpoints_json) : JSON.parse(row.timeline_json || "[]"); } catch { entries = []; }
    for (const entry of Array.isArray(entries) ? entries : []) {
      if ((entry.kind === "boss" || entry.kind === "boss_kill") && entry.name && ["encounter_end", "boss_kill"].includes(entry.source)) names.add(normalizedName(entry.name));
    }
  }
  return names;
}

function difficultyNames(db, instanceId) {
  return Object.fromEntries(db.prepare("SELECT DISTINCT difficulty_id, difficulty_name FROM dungeon_runs WHERE instance_id = ? AND difficulty_id IS NOT NULL AND difficulty_name <> ''")
    .all(instanceId).map((row) => [row.difficulty_id, row.difficulty_name]));
}

function instanceFromRow(row) {
  return { instanceId: Number(row.instance_id), name: row.name || `Instance ${row.instance_id}`, type: row.instance_type || null,
    journalInstanceId: row.journal_instance_id ?? null, firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at };
}

export function readLootDungeons() {
  return withGuildDatabase((db) => ({
    schemaVersion: 1,
    revision: lootCatalogRevisionInDatabase(db),
    dungeons: db.prepare(`SELECT i.*, COUNT(DISTINCT e.item_id) AS item_count,
        COUNT(DISTINCT CASE WHEN e.source_kind <> 'instance' AND e.provenance <> 'group_roll' THEN e.source_kind || ':' || e.source_id END) AS source_count,
        MAX(e.last_seen_at) AS evidence_at
      FROM dungeon_loot_instances i LEFT JOIN dungeon_loot_entries e ON e.instance_id = i.instance_id AND e.status = 'active'
      GROUP BY i.instance_id ORDER BY i.name COLLATE NOCASE, i.instance_id`).all()
      .map((row) => ({ ...instanceFromRow(row), itemCount: Number(row.item_count), sourceCount: Number(row.source_count), lastEvidenceAt: row.evidence_at || null })),
  }));
}

function changeFromRow(row, item) {
  let detail = {};
  try { detail = JSON.parse(row.detail_json || "{}"); } catch { detail = {}; }
  const facts = row.item_id ? item(row.item_id) : null;
  return { id: Number(row.id), revision: Number(row.revision), at: row.changed_at, kind: row.kind, instanceId: Number(row.instance_id),
    difficultyId: Number(row.difficulty_id), source: { kind: row.source_kind, id: Number(row.source_id), name: row.source_name || null },
    item: facts ? { itemId: facts.itemId, name: facts.name, qualityId: facts.qualityId, iconFileDataId: facts.iconFileDataId } : null,
    provenance: row.provenance, gameBuild: row.game_build || null, detail };
}

// One dungeon: its sources (bosses first), each with its items and the
// evidence behind every item. `wishlisted` marks the item keys on one
// character's wishlist when the caller passes them. publicOnly: public item
// facts, and players' runs are not read (no boss names or difficulties
// from them).
export function readLootDungeonInDatabase(db, instanceId, { wishlisted = new Set(), publicOnly = false } = {}) {
  const id = gameInteger(instanceId, 1);
  const instanceRow = id ? db.prepare("SELECT * FROM dungeon_loot_instances WHERE instance_id = ?").get(id) : null;
  if (!instanceRow) return null;
  const rows = db.prepare("SELECT * FROM dungeon_loot_entries WHERE instance_id = ? ORDER BY source_kind, source_id, item_id").all(id);
  const item = lootItemFactsInDatabase(db, rows.map((row) => row.item_id), { publicOnly });
  const bossNames = publicOnly ? new Set() : verifiedBossNames(db, id);
  for (const row of rows) if (row.source_kind === "encounter" && row.source_name) bossNames.add(normalizedName(row.source_name));

  // A creature the journal (or a reported kill) names is the same boss as
  // the journal's encounter: one group, with both kinds of evidence.
  const groups = new Map();
  for (const row of rows) {
    const name = normalizedName(row.source_name);
    const dungeon = dungeonLevel(row);
    const boss = !dungeon && Boolean(name) && bossNames.has(name);
    const key = dungeon ? "unknown" : boss ? `boss:${name}` : `${row.source_kind}:${row.source_id}`;
    const group = groups.get(key) || { key, kind: dungeon ? "unknown" : boss ? "boss" : "creature", name: null, npcIds: new Set(),
      encounterIds: new Set(), items: new Map() };
    if (dungeon) {
      group.items.set(row.item_id, [...(group.items.get(row.item_id) || []), entryFromRow(row)]);
      groups.set(key, group);
      continue;
    }
    if (row.source_name && (!group.name || row.source_kind === "encounter")) group.name = row.source_name;
    if (row.source_kind === "creature") group.npcIds.add(Number(row.source_id));
    if (row.source_kind === "encounter") group.encounterIds.add(Number(row.source_id));
    group.items.set(row.item_id, [...(group.items.get(row.item_id) || []), entryFromRow(row)]);
    groups.set(key, group);
  }
  const rank = { boss: 0, creature: 1, unknown: 2 };
  const sources = [...groups.values()].map((group) => ({
    key: group.key, kind: group.kind, boss: group.kind === "boss",
    name: group.kind === "unknown" ? null : group.name || (group.npcIds.size ? `Creature ${[...group.npcIds][0]}` : "Unknown source"),
    npcIds: [...group.npcIds], encounterIds: [...group.encounterIds],
    items: [...group.items.entries()].map(([itemId, entries]) => ({ ...item(itemId),
      ...itemEvidence(entries, { sourceKind: group.kind === "unknown" ? "instance" : null }), wishlisted: wishlisted.has(`i:${itemId}`) }))
      .sort((a, b) => (b.qualityId ?? 0) - (a.qualityId ?? 0) || (b.itemLevel ?? 0) - (a.itemLevel ?? 0) || a.name.localeCompare(b.name)),
  })).sort((a, b) => rank[a.kind] - rank[b.kind] || b.items.length - a.items.length || String(a.name).localeCompare(String(b.name)));

  const changes = publicOnly ? [] : db.prepare("SELECT * FROM dungeon_loot_changes WHERE instance_id = ? ORDER BY id DESC LIMIT 25").all(id);
  const changeItem = lootItemFactsInDatabase(db, changes.map((row) => row.item_id).filter(Boolean));
  return { schemaVersion: 1, revision: lootCatalogRevisionInDatabase(db), instance: instanceFromRow(instanceRow), difficulties: publicOnly ? {} : difficultyNames(db, id),
    sources, changes: changes.map((row) => changeFromRow(row, changeItem)),
    evidence: { note: "Sightings are loot that was offered, not items anyone received. An item nobody has reported yet can still drop; the journal's list is what the game advertises." } };
}

export function readLootDungeon(instanceId, options) {
  return withGuildDatabase((db) => readLootDungeonInDatabase(db, instanceId, options));
}

// Where each item is known to come from, best evidence first:
// Map(itemId → [{ instanceId, dungeon, source, sourceKind, boss, confidence, difficultyIds }]).
export function lootSourcesForItemsInDatabase(db, itemIds) {
  const ids = [...new Set(itemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  const out = new Map();
  for (let start = 0; start < ids.length; start += 400) {
    const chunk = ids.slice(start, start + 400);
    const grouped = new Map();
    for (const row of db.prepare(`SELECT e.*, i.name AS instance_name FROM dungeon_loot_entries e JOIN dungeon_loot_instances i ON i.instance_id = e.instance_id
      WHERE e.item_id IN (${chunk.map(() => "?").join(",")})`).all(...chunk)) {
      const name = normalizedName(row.source_name);
      const dungeon = dungeonLevel(row);
      const key = `${row.item_id}|${row.instance_id}|${dungeon ? "unknown" : name || `${row.source_kind}:${row.source_id}`}`;
      const group = grouped.get(key) || { itemId: row.item_id, instanceId: Number(row.instance_id), dungeon: row.instance_name || `Instance ${row.instance_id}`,
        source: null, sourceKind: dungeon ? "instance" : row.source_kind, entries: [] };
      if (!dungeon && row.source_name && (!group.source || row.source_kind === "encounter")) group.source = row.source_name;
      if (row.source_kind === "encounter") group.sourceKind = "encounter";
      group.entries.push(entryFromRow(row));
      grouped.set(key, group);
    }
    for (const group of grouped.values()) {
      const { confidence, difficultyIds, evidence } = itemEvidence(group.entries, { sourceKind: group.sourceKind });
      const list = out.get(group.itemId) || [];
      list.push({ instanceId: group.instanceId, dungeon: group.dungeon, source: group.source, sourceKind: group.sourceKind, confidence, difficultyIds,
        sightings: evidence.find((line) => line.provenance === "loot_window")?.evidenceCount || 0 });
      out.set(group.itemId, list);
    }
  }
  // Classic reference sources, for dungeons where the catalog has not
  // observed the item (observed evidence wins). Always candidates.
  for (const id of ids) {
    const observedIn = new Set((out.get(id) || []).map((entry) => entry.instanceId));
    for (const source of referenceSourcesOf(id)) {
      if (observedIn.has(source.instanceId)) continue;
      const list = out.get(id) || [];
      list.push({ instanceId: source.instanceId, dungeon: source.dungeonName, source: source.bossName ?? null, sourceKind: "reference", confidence: "candidate",
        difficultyIds: [], sightings: 0, ...source });
      out.set(id, list);
    }
  }
  for (const list of out.values()) {
    list.sort((a, b) => CONFIDENCE_ORDER.indexOf(a.confidence) - CONFIDENCE_ORDER.indexOf(b.confidence) || b.sightings - a.sightings || a.dungeon.localeCompare(b.dungeon));
  }
  return out;
}

// Catalog items by name across every dungeon, with where each comes from.
export function searchLootItemsInDatabase(db, { q = "", limit = 60, wishlisted = new Set() } = {}) {
  const query = String(q || "").trim().slice(0, 80);
  if (query.length < 2 && !/^\d+$/.test(query)) return { schemaVersion: 1, query, items: [], truncated: false };
  const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
  const rows = db.prepare(`SELECT DISTINCT e.item_id FROM dungeon_loot_entries e LEFT JOIN market_item_meta m ON m.item_id = e.item_id
    WHERE m.name LIKE ? ESCAPE '\\' OR CAST(e.item_id AS TEXT) = ? ORDER BY m.name COLLATE NOCASE, e.item_id LIMIT ?`).all(pattern, query, limit + 1);
  const ids = rows.slice(0, limit).map((row) => row.item_id);
  const item = lootItemFactsInDatabase(db, ids);
  const sources = lootSourcesForItemsInDatabase(db, ids);
  return { schemaVersion: 1, query, truncated: rows.length > limit, items: ids.map((id) => {
    const list = sources.get(id) || [];
    return { ...item(id), sources: list, confidence: bestConfidence(list.map((entry) => entry.confidence)), wishlisted: wishlisted.has(`i:${id}`) };
  }) };
}

// The distinct equip slots of each dungeon's active catalog loot, as the
// item records name them (`slot`): instanceId → sorted slot names.
export function lootSlotsByInstanceInDatabase(db, options) {
  const rows = db.prepare("SELECT DISTINCT instance_id, item_id FROM dungeon_loot_entries WHERE status = 'active'").all();
  const item = lootItemFactsInDatabase(db, rows.map((row) => row.item_id), options);
  const slots = new Map();
  for (const row of rows) {
    const slot = item(row.item_id).slot;
    if (!slot) continue;
    const id = Number(row.instance_id);
    if (!slots.has(id)) slots.set(id, new Set());
    slots.get(id).add(slot);
  }
  return new Map([...slots].map(([id, set]) => [id, [...set].sort()]));
}

// What changed in the catalog lately, across every dungeon.
export function readLootChanges({ limit = 50 } = {}) {
  return withGuildDatabase((db) => {
    const rows = db.prepare(`SELECT c.*, i.name AS instance_name FROM dungeon_loot_changes c LEFT JOIN dungeon_loot_instances i ON i.instance_id = c.instance_id
      ORDER BY c.id DESC LIMIT ?`).all(Math.min(200, Math.max(1, Number(limit) || 50)));
    const item = lootItemFactsInDatabase(db, rows.map((row) => row.item_id).filter(Boolean));
    return { schemaVersion: 1, revision: lootCatalogRevisionInDatabase(db), changes: rows.map((row) => ({ ...changeFromRow(row, item), dungeon: row.instance_name || null })) };
  });
}
