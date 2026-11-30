import assert from "node:assert/strict";
import test from "node:test";

import { readCharacterQuestStateInDatabase } from "../src/Character/characterQuestStateRepository.js";
import { syncGuildweaverCharacter } from "../src/Character/characterSyncRepository.js";
import { rebuildCharacterReadModel } from "../src/Character/ReadModel/rebuildReadModel.js";
import { ingestTelemetry } from "../src/Character/Telemetry/ingestTelemetry.js";
import { readLatestTelemetryState } from "../src/Character/Telemetry/telemetryStateRepository.js";
import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { memberIds, withHttpApp } from "../testSupport/httpHarness.js";
import { connect } from "../testSupport/lootHarness.js";

const HOUR = 60 * 60 * 1000;
const YEAR = 365 * 24 * HOUR;
const START = Date.parse("2026-10-01T12:00:00.000Z");
const at = (offset = 0) => new Date(START + offset).toISOString();
const seconds = (offset = 0) => Math.floor((START + offset) / 1000);
const RAW_ID = "integrity-rook";
const CHARACTER_ID = `guildweaver-id:${RAW_ID}`;

function snapshot(overrides = {}) {
  return {
    schemaVersion: 3, capturedAt: seconds(), installationId: "install-integrity", characterId: RAW_ID,
    name: "Rook", realm: "Live Realm", region: "US", level: 30,
    race: { name: "Night Elf" }, class: { name: "Warrior" },
    stats: { strength: 91 }, equipment: [{ slot: "MainHandSlot", itemId: 6975, name: "Whirlwind Axe" }],
    ...overrides,
  };
}

const sync = (overrides, receivedAt = at(), options = {}) =>
  syncGuildweaverCharacter({ memberId: memberIds.member, deviceId: "device-pc", receivedAt, snapshot: snapshot(overrides), ...options });

let upload = 0;
function ingest(eventType, payload, { capturedAt, receivedAt, revision, rawCharacterId = RAW_ID, deviceId = "device-pc", streamKey = `${eventType}:${rawCharacterId}`, idempotencyKey }) {
  upload += 1;
  return ingestTelemetry({
    memberId: memberIds.member, deviceId, receivedAt, idempotencyKey: idempotencyKey ?? `integrity-${upload}`,
    body: { kind: "state", streamKey, revision: revision ?? upload, envelope: {
      schemaVersion: 1, payloadSchemaVersion: 1, eventType, capturedAt, characterId: rawCharacterId,
      installationId: "install-integrity", realm: "Live Realm", region: "US", payload: { schemaVersion: 1, ...payload },
    } },
  });
}

const rows = (sql, ...params) => withGuildDatabase((db) => db.prepare(sql).all(...params));
const row = (sql, ...params) => rows(sql, ...params)[0];
const run = (sql, ...params) => withGuildTransaction((db) => db.prepare(sql).run(...params));
const section = (name, characterId = CHARACTER_ID) =>
  row("SELECT captured_at, payload_json FROM character_sections WHERE character_id = ? AND section = ?", characterId, name);
const strength = (characterId) => JSON.parse(section("stats", characterId).payload_json).stats.strength;
const lastSeen = () => row("SELECT last_seen_at FROM telemetry_characters WHERE character_id = ?", CHARACTER_ID).last_seen_at;
const inApp = (run) => withHttpApp(async ({ request }) => {
  assert.equal((await request("/api/me", { persona: "member" })).status, 200);
  await run();
});

// ------------------------------------------------------------ Privacy

const PRIVATE_FIELDS = {
  battleTag: "Private#1234",
  account_id: "private-account",
  chatLog: ["private chat"],
  stats: { strength: 91, whispers: ["private whisper"], source: "Player-1234-0ABCDEF1" },
};

function assertNothingPrivateStored() {
  const stored = JSON.stringify([
    rows("SELECT payload_json FROM character_snapshots ORDER BY id DESC LIMIT 1"),
    rows("SELECT payload_json FROM character_sections"),
    rows("SELECT metadata_json FROM game_data_catalog"),
  ]);
  for (const secret of ["Private#1234", "private-account", "private chat", "private whisper", "Player-1234-0ABCDEF1"]) {
    assert.equal(stored.includes(secret), false, secret);
  }
}

test("privacy: character snapshots are sanitized like other telemetry", () => inApp(async () => {
  const result = await sync(PRIVATE_FIELDS);
  assert.equal(result.status, "created");
  assertNothingPrivateStored();
  assert.equal(strength(), 91, "game data is kept");
}));

test("privacy: the bridge's snapshot endpoint stores nothing private", () => withHttpApp(async ({ request }) => {
  const { token } = await connect(request, { id: "integrity-bridge", username: "integrity" });
  const response = await request("/api/bridge/characters/snapshot", {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: { revision: 1, snapshot: snapshot(PRIVATE_FIELDS) },
  });
  assert.equal(response.status, 201, response.text);
  assert.equal(response.json.character.id, CHARACTER_ID);
  assertNothingPrivateStored();
}));

test("privacy: merging never copies private fields from an older stored snapshot", () => inApp(async () => {
  await sync();
  run("UPDATE character_snapshots SET payload_json = ?", JSON.stringify(snapshot(PRIVATE_FIELDS)));
  const result = await sync({ capturedAt: seconds(HOUR), stats: {} }, at(HOUR));
  assert.equal(result.status, "updated");
  assert.equal(result.snapshot.payload.stats.strength, 91, "the known section is still preserved");
  assertNothingPrivateStored();
}));

test("privacy: a stale snapshot is sanitized too", () => inApp(async () => {
  await sync({ capturedAt: seconds(HOUR) }, at(HOUR));
  const result = await sync(PRIVATE_FIELDS, at(2 * HOUR));
  assert.equal(result.status, "stale");
  assertNothingPrivateStored();
}));

test("compatibility: characters identified by GUID stay separate and keep their ids", () => inApp(async () => {
  const rook = { characterId: undefined, guid: "Player-1234-0ABCDEF1", name: "Rook" };
  const fern = { characterId: undefined, guid: "Player-1234-0ABCDEF2", name: "Fern" };
  assert.equal((await sync(rook)).character.id, rook.guid);
  assert.equal((await sync(fern)).character.id, fern.guid);
  const again = await sync({ ...rook, capturedAt: seconds(HOUR), level: 31 }, at(HOUR));
  assert.equal(again.status, "updated");
  assert.equal(again.character.id, rook.guid);
  assert.equal(row("SELECT COUNT(*) AS count FROM characters WHERE id IN (?, ?)", rook.guid, fern.guid).count, 2);
}));

test("compatibility: repeating a snapshot that has private fields is still unchanged", () => inApp(async () => {
  assert.equal((await sync(PRIVATE_FIELDS)).status, "created");
  assert.equal((await sync(PRIVATE_FIELDS, at(HOUR))).status, "unchanged");
  assert.equal(row("SELECT COUNT(*) AS count FROM character_snapshots").count, 1);
}));

// ------------------------------------------------------- Capture times

test("clock: a future-dated snapshot cannot block later snapshots", () => inApp(async () => {
  const future = await sync({ capturedAt: seconds(YEAR) });
  assert.equal(future.status, "created");
  assert.equal(future.snapshot.capturedAt, at(YEAR), "the response still reports the capture time sent");
  const later = await sync({ capturedAt: seconds(HOUR), stats: { strength: 120 } }, at(HOUR));
  assert.equal(later.status, "updated");
  assert.equal(strength(), 120);
  assert.equal(lastSeen(), at(HOUR));
}));

test("clock: repeating a future-dated snapshot does not store it again", () => inApp(async () => {
  await sync({ capturedAt: seconds(YEAR) });
  const repeated = await sync({ capturedAt: seconds(YEAR) }, at(HOUR));
  assert.equal(repeated.status, "unchanged");
  assert.equal(row("SELECT COUNT(*) AS count FROM character_snapshots").count, 1);
}));

test("clock: resending a future-dated snapshot cannot replace newer data", () => inApp(async () => {
  await sync({ capturedAt: seconds(YEAR) });
  await sync({ capturedAt: seconds(HOUR), stats: { strength: 120 } }, at(HOUR));
  assert.equal((await sync({ capturedAt: seconds(YEAR) }, at(2 * HOUR))).status, "stale");
  assert.equal(strength(), 120);
}));

test("clock: resending a future-dated snapshot once its date has passed cannot replace newer data", () => inApp(async () => {
  await sync({ capturedAt: seconds(24 * HOUR) });
  await sync({ capturedAt: seconds(HOUR), stats: { strength: 120 } }, at(HOUR));
  assert.equal((await sync({ capturedAt: seconds(24 * HOUR) }, at(48 * HOUR))).status, "stale");
  assert.equal(strength(), 120);
}));

test("clock: a rebuild after a future-dated snapshot was resent keeps the newer data", () => inApp(async () => {
  await sync({ capturedAt: seconds(YEAR) });
  await sync({ capturedAt: seconds(HOUR), stats: { strength: 120 } }, at(HOUR));
  await sync({ capturedAt: seconds(YEAR) }, at(2 * HOUR));
  rebuildCharacterReadModel();
  assert.equal(strength(), 120);
}));

test("clock: resending a future-dated telemetry state cannot replace newer data", () => inApp(async () => {
  await sync();
  const resend = { capturedAt: seconds(YEAR), revision: 1, idempotencyKey: "integrity-resend" };
  ingest("stats", { stats: { strength: 100 } }, { ...resend, receivedAt: at(HOUR) });
  ingest("stats", { stats: { strength: 120 } }, { capturedAt: seconds(2 * HOUR), receivedAt: at(2 * HOUR), revision: 2 });
  assert.equal(ingest("stats", { stats: { strength: 100 } }, { ...resend, receivedAt: at(3 * HOUR) }).status, "duplicate");
  assert.equal(readLatestTelemetryState({ characterId: RAW_ID, eventType: "stats" })[0].payload.stats.strength, 120);
  assert.equal(strength(), 120);
}));

test("clock: a future-dated telemetry state cannot block later states", () => inApp(async () => {
  await sync();
  ingest("stats", { stats: { strength: 100 } }, { capturedAt: seconds(YEAR), receivedAt: at(HOUR) });
  ingest("stats", { stats: { strength: 120 } }, { capturedAt: seconds(2 * HOUR), receivedAt: at(2 * HOUR) });
  assert.equal(readLatestTelemetryState({ characterId: RAW_ID, eventType: "stats" })[0].payload.stats.strength, 120);
  assert.equal(strength(), 120);
}));

test("clock: a future-dated record does not block its revision after a counter reset", () => inApp(async () => {
  ingest("stats", { stats: { strength: 100 } }, { capturedAt: seconds(YEAR), receivedAt: at(), revision: 1 });
  const reset = ingest("stats", { stats: { strength: 120 } }, { capturedAt: seconds(HOUR), receivedAt: at(HOUR), revision: 1 });
  assert.equal(reset.status, "created");
}));

test("clock, stored data: future times saved before the fix stop blocking updates", () => inApp(async () => {
  await sync();
  ingest("stats", { stats: { strength: 100 } }, { capturedAt: seconds(HOUR), receivedAt: at(HOUR), revision: 1 });
  run("UPDATE telemetry_characters SET last_seen_at = ?", at(YEAR));
  run("UPDATE character_cards SET last_seen_at = ?", at(YEAR));
  run("UPDATE character_sections SET captured_at = ?", at(YEAR));
  run("UPDATE guildweaver_telemetry_latest_state SET captured_at = ?", at(YEAR));
  run("UPDATE guildweaver_telemetry_records SET captured_at = ?", at(YEAR));

  const reset = ingest("stats", { stats: { strength: 110 } }, { capturedAt: seconds(2 * HOUR), receivedAt: at(2 * HOUR), revision: 1 });
  assert.equal(reset.status, "created");
  assert.equal(readLatestTelemetryState({ characterId: RAW_ID, eventType: "stats" })[0].payload.stats.strength, 110);
  assert.equal(strength(), 110);

  const later = await sync({ capturedAt: seconds(3 * HOUR), stats: { strength: 120 } }, at(3 * HOUR));
  assert.equal(later.status, "updated");
  assert.equal(strength(), 120);
  assert.equal(lastSeen(), at(3 * HOUR));
  assert.equal(row("SELECT last_seen_at FROM character_cards").last_seen_at, at(3 * HOUR));
}));

test("clock, stored data: ignoring a future last-seen time still rejects older snapshots", () => inApp(async () => {
  await sync({ capturedAt: seconds(2 * HOUR) }, at(2 * HOUR));
  run("UPDATE telemetry_characters SET last_seen_at = ?", at(YEAR));
  const older = await sync({ capturedAt: seconds(HOUR), stats: { strength: 1 } }, at(3 * HOUR));
  assert.equal(older.status, "stale");
  assert.equal(strength(), 91);
}));

test("clock, stored data: a rebuild does not prefer a future-dated snapshot", () => inApp(async () => {
  const first = await sync();
  await sync({ capturedAt: seconds(HOUR), stats: { strength: 120 } }, at(HOUR));
  run("UPDATE character_snapshots SET captured_at = ? WHERE id = ?", at(YEAR), first.snapshot.id);
  rebuildCharacterReadModel();
  assert.equal(strength(), 120);
}));

test("clock, stored data: an old installation's future quest state does not hide the current one", () => inApp(async () => {
  const quests = (level) => ({ capturedAt: seconds(), level, completed: { coverage: "none" }, questLog: { coverage: "none" } });
  ingest("quest_state", quests(10), { rawCharacterId: "old-install", capturedAt: seconds(), receivedAt: at() });
  ingest("quest_state", quests(20), { capturedAt: seconds(HOUR), receivedAt: at(HOUR) });
  run("UPDATE guildweaver_telemetry_latest_state SET captured_at = ? WHERE raw_character_id = 'old-install'", at(YEAR));
  const current = withGuildDatabase((db) => readCharacterQuestStateInDatabase(db, {
    memberId: memberIds.member, characterId: CHARACTER_ID, rawCharacterIds: [RAW_ID, "old-install"],
  }));
  assert.equal(current.capturedAt, at(HOUR));
}));

test("compatibility: small clock differences and late uploads keep their capture order", () => inApp(async () => {
  const skewed = 2 * 60 * 1000;
  await sync({ capturedAt: seconds(skewed) });
  assert.equal(section("stats").captured_at, at(skewed));
  ingest("stats", { stats: { strength: 100 } }, { capturedAt: seconds(HOUR), receivedAt: at(2 * HOUR) });
  ingest("stats", { stats: { strength: 50 } }, { capturedAt: seconds(HOUR / 2), receivedAt: at(3 * HOUR) });
  assert.equal(strength(), 100, "a late upload of an older capture does not win");
  assert.equal((await sync({ capturedAt: seconds() }, at(4 * HOUR))).status, "stale");
}));
