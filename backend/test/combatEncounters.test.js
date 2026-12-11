import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setSession } from "../src/Auth/session.js";
import { migrateGuildDatabase, withGuildDatabase } from "../src/Data/database.js";
import { domainOf } from "../src/Production/storageDomains.js";
import { sanitizeEncounter } from "../src/CombatLab/combatEncounterModel.js";
import { RAW_BATCHES_PER_DEVICE, encodeSummary, pruneCombatRawRecordsInDatabase } from "../src/CombatLab/combatEncounterRepository.js";
import { combatOverview, percentile } from "../src/CombatLab/services/combatService.js";
import { createActorContext } from "../src/CombatLab/services/context.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/combat-encounter-batch.v1.json", import.meta.url), "utf8"));
const dungeonFixture = JSON.parse(fs.readFileSync(new URL("./fixtures/guildweaver-dungeon-run.v1.json", import.meta.url), "utf8"));
const ASH = { id: "discord-combat-ash", username: "ash" };
const BRAM = { id: "discord-combat-bram", username: "bram" };
const [BOSS, TRASH] = fixture.envelope.payload.encounters;

function soloCookie(user) {
  let header;
  setSession({ append(_name, value) { header = value; } }, { user, permissions: [], homeServer: false, verifiedAt: Date.now() });
  return header.split(";", 1)[0];
}

async function connect(request, user) {
  const cookie = soloCookie(user);
  await request("/api/me", { rawCookie: cookie });
  const started = await request("/api/bridge/pairing/start", { method: "POST", body: { deviceName: `${user.username} PC` } });
  await request("/api/bridge/pairing/approve", { method: "POST", rawCookie: cookie, body: { userCode: started.json.userCode } });
  const exchanged = await request("/api/bridge/pairing/token", { method: "POST", body: { deviceCode: started.json.deviceCode } });
  assert.equal(exchanged.status, 200, exchanged.text);
  return { cookie, token: exchanged.json.deviceToken };
}

let key = 0;
function post(request, token, body, idempotencyKey = `combat-${++key}`) {
  return request("/api/bridge/telemetry", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": idempotencyKey },
    body,
  });
}

// The fixture with its encounters (and anything else) replaced.
function batch({ encounters = fixture.envelope.payload.encounters, characterId = "character-rook", envelope = {}, payload = {}, streamKey } = {}) {
  const body = structuredClone(fixture);
  if (streamKey) body.streamKey = streamKey;
  body.envelope = { ...body.envelope, characterId, ...envelope, payload: { ...body.envelope.payload, encounters: structuredClone(encounters), ...payload } };
  return body;
}

async function syncCharacter(request, token, characterId, name) {
  key += 1;
  const response = await request("/api/bridge/telemetry", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": `character-${key}` },
    body: { streamKey: `character:${characterId}`, kind: "state", revision: key, envelope: {
      schemaVersion: 1, eventType: "character", capturedAt: 1791761000 + key, characterId, realm: "Live Realm", region: "US",
      payloadSchemaVersion: 1, payload: { schemaVersion: 1, name, realm: "Live Realm", region: "US", level: 19,
        class: { id: 11, name: "Druid", token: "DRUID" }, race: { id: 4, name: "Night Elf", token: "NightElf" } } } },
  });
  assert.ok([200, 201].includes(response.status), response.text);
  return response.json.characterId;
}

function uploadDungeonRun(request, token, overrides = {}) {
  const envelope = structuredClone(dungeonFixture);
  Object.assign(envelope.payload, overrides);
  return post(request, token, { streamKey: `dungeon_run:${envelope.characterId}:${envelope.payload.runId}`, kind: "event",
    revision: envelope.payload.sequence, envelope });
}

function encounterKey(n) {
  return `ce-${n.toString(16).padStart(24, "0")}`;
}

function insertRows(characterId, rows) {
  withGuildDatabase((db) => {
    const insert = db.prepare(`INSERT INTO combat_encounters (character_id, encounter_key, started_at, ended_at, duration_ms, kind, outcome,
      dps, hps, dtps, deaths, missing_start, missing_end, player_identified, observed_at, received_at, updated_at, payload_schema_version, summary_json)
      VALUES (?, ?, ?, ?, ?, ?, 'kill', ?, ?, ?, ?, 0, 0, 1, ?, ?, ?, 1, ?)`);
    for (const row of rows) {
      const started = new Date(row.startedAtMs).toISOString();
      insert.run(characterId, row.encounterKey, started, new Date(row.startedAtMs + row.durationMs).toISOString(), row.durationMs,
        row.kind, row.dps ?? 0, row.hps ?? 0, row.dtps ?? 0, row.deaths ?? 0, started, row.receivedAt ?? started, row.receivedAt ?? started,
        encodeSummary(row.summary ?? { encounterKey: row.encounterKey }));
    }
  });
}

test("migration 34 adds combat_encounters in the combat storage domain", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrateGuildDatabase(db, { throughVersion: 33 });
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'combat_encounters'").get(), undefined);
    migrateGuildDatabase(db);
    assert.equal(db.prepare("SELECT name FROM schema_migrations WHERE version = 34").get().name, "combat_encounters");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM combat_encounters").get().n, 0);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'combat_encounters'").all().map((row) => row.name);
    assert.ok(indexes.includes("combat_encounters_character_time_idx"));
    assert.ok(indexes.includes("combat_encounters_character_kind_idx"));
    assert.ok(indexes.includes("combat_encounters_received_idx"), "the storage observatory's ingestion count");
    assert.equal(domainOf("combat_encounters"), "combat");
  } finally { db.close(); }
});

test("the C1 fixture survives sanitisation unchanged", () => {
  for (const encounter of fixture.envelope.payload.encounters) {
    assert.deepEqual(sanitizeEncounter(encounter, { receivedAtMs: Date.parse("2026-12-11T00:00:00Z") }).summary, encounter);
  }
  assert.equal(sanitizeEncounter({ ...BOSS, encounterKey: "ce-short" }).error, "invalid_encounter_key");
  assert.equal(sanitizeEncounter({ ...BOSS, startedAt: "yesterday" }).error, "invalid_started_at");
  assert.equal(sanitizeEncounter({ ...BOSS, durationMs: -1 }).error, "invalid_duration");
  assert.equal(sanitizeEncounter({ ...BOSS, endedAt: "2026-10-11T23:00:00Z" }).error, "invalid_ended_at");
  const odd = sanitizeEncounter({ ...BOSS, kind: "raid", outcome: "won", tags: ["tanking", "afk", "tanking"],
    rates: { dps: Infinity, hps: "12", dtps: 1e20 }, abilities: Array.from({ length: 60 }, () => BOSS.abilities[0]) }).summary;
  assert.equal(odd.kind, "unknown");
  assert.equal(odd.outcome, "unknown");
  assert.deepEqual(odd.tags, ["tanking"]);
  assert.deepEqual(odd.rates, { dps: 0, hps: 0, dtps: 0 });
  assert.equal(odd.abilities.length, 40);
});

test("ingests a batch over the bridge, idempotently, and serves it to its owner only", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, ASH);
  const bram = await connect(request, BRAM);
  const characterId = await syncCharacter(request, ash.token, "character-rook", "Rook");

  const first = await post(request, ash.token, fixture, "combat-fixed");
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.telemetryHandler, "combat_encounter_batch");
  assert.equal(first.json.combat.status, "recorded");
  assert.equal(first.json.combat.created, 2);

  // The same upload again, and the same batch under a new receipt.
  const again = await post(request, ash.token, fixture, "combat-fixed");
  assert.equal(again.status, 200);
  assert.equal(again.json.combat.unchanged, 2);
  const resent = await post(request, ash.token, batch());
  assert.equal(resent.json.combat.status, "unchanged");

  const characters = (await request("/api/combat-lab/characters", { rawCookie: ash.cookie })).json.items;
  assert.equal(characters.length, 1);
  assert.equal(characters[0].characterId, characterId);
  assert.equal(characters[0].name, "Rook");
  assert.equal(characters[0].level, 19);
  assert.equal(characters[0].encounters, 2);

  const list = await request(`/api/combat-lab/characters/${characterId}/encounters`, { rawCookie: ash.cookie });
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.json.items.map((item) => item.encounterKey), [BOSS.encounterKey, TRASH.encounterKey], "newest first");
  assert.equal(list.json.nextCursor, null);
  const row = list.json.items[0];
  assert.equal(row.kind, "boss");
  assert.deepEqual(row.rates, BOSS.rates);
  assert.equal(row.gameBuild, "1.60.1.71139");
  assert.equal(row.realm, "Live Realm");
  assert.equal(row.provenance, "observed");
  assert.equal(row.completeness.linesParsed, 1840);

  const page = await request(`/api/combat-lab/characters/${characterId}/encounters?limit=1`, { rawCookie: ash.cookie });
  assert.equal(page.json.items.length, 1);
  const next = await request(`/api/combat-lab/characters/${characterId}/encounters?limit=1&cursor=${page.json.nextCursor}`, { rawCookie: ash.cookie });
  assert.deepEqual(next.json.items.map((item) => item.encounterKey), [TRASH.encounterKey]);
  assert.equal(next.json.nextCursor, null);
  const bosses = await request(`/api/combat-lab/characters/${characterId}/encounters?kind=boss`, { rawCookie: ash.cookie });
  assert.deepEqual(bosses.json.items.map((item) => item.kind), ["boss"]);
  const bad = await request(`/api/combat-lab/characters/${characterId}/encounters?kind=raid`, { rawCookie: ash.cookie });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "invalid_input");
  assert.equal((await request(`/api/combat-lab/characters/${characterId}/encounters?cursor=nonsense`, { rawCookie: ash.cookie })).status, 400);

  const detail = await request(`/api/combat-lab/characters/${characterId}/encounters/${BOSS.encounterKey}`, { rawCookie: ash.cookie });
  assert.equal(detail.status, 200, detail.text);
  const { characterId: owner, gameBuild, realm, observedAt, receivedAt, ...summary } = detail.json;
  assert.deepEqual(summary, { ...BOSS, dungeonRunId: null }, "the stored summary is the C1 summary; the unverified hint is not kept");
  assert.equal(owner, characterId);
  assert.equal(gameBuild, "1.60.1.71139");
  assert.equal(realm, "Live Realm");
  assert.equal(observedAt, new Date(fixture.envelope.capturedAt * 1000).toISOString());
  assert.ok(receivedAt);

  // Another account: the character does not exist for them.
  for (const route of [`/encounters`, `/encounters/${BOSS.encounterKey}`, `/overview`]) {
    const response = await request(`/api/combat-lab/characters/${characterId}${route}`, { rawCookie: bram.cookie });
    assert.equal(response.status, 404, route);
    assert.deepEqual(response.json, { error: { code: "not_found", message: "character not found" } });
  }
  assert.deepEqual((await request("/api/combat-lab/characters", { rawCookie: bram.cookie })).json.items, []);
  assert.equal((await request("/api/combat-lab/characters")).status, 401);
  assert.equal((await request(`/api/combat-lab/characters/${characterId}/encounters/ce-ffffffffffffffffffffffff`, { rawCookie: ash.cookie })).status, 404);

  // Bram's bridge naming Ash's addon character id stores nothing on Ash's character.
  const foreign = await post(request, bram.token, batch());
  assert.equal(foreign.json.combat.status, "pending_character");
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM combat_encounters").get().n), 2);
}));

test("a resent summary replaces the stored one only when it parsed more lines", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, ASH);
  const characterId = await syncCharacter(request, ash.token, "character-rook", "Rook");
  await post(request, ash.token, batch({ encounters: [BOSS] }));

  const less = await post(request, ash.token, batch({ encounters: [{ ...BOSS, rates: { ...BOSS.rates, dps: 1 },
    completeness: { ...BOSS.completeness, linesParsed: 900 } }] }));
  assert.equal(less.json.combat.unchanged, 1);
  const same = await post(request, ash.token, batch({ encounters: [{ ...BOSS, rates: { ...BOSS.rates, dps: 2 } }] }));
  assert.equal(same.json.combat.unchanged, 1);
  const more = await post(request, ash.token, batch({ encounters: [{ ...BOSS, rates: { ...BOSS.rates, dps: 175 },
    completeness: { ...BOSS.completeness, missingEnd: false, linesParsed: 2400 } }] }));
  assert.equal(more.json.combat.updated, 1);

  const detail = (await request(`/api/combat-lab/characters/${characterId}/encounters/${BOSS.encounterKey}`, { rawCookie: ash.cookie })).json;
  assert.equal(detail.rates.dps, 175);
  assert.equal(detail.completeness.linesParsed, 2400);
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM combat_encounters").get().n), 1);
}));

test("other players never reach storage, and unknown fields are dropped", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, ASH);
  const characterId = await syncCharacter(request, ash.token, "character-rook", "Rook");
  const leaky = {
    ...TRASH,
    kind: "pvp",
    chatLog: "whisper from someone",
    party: { ...TRASH.party, members: [{ name: "Bobby-LiveRealm", guid: "Player-1234-0A1B2C3D" }] },
    player: { ...TRASH.player, name: "Rook", guid: "Player-1234-00FF00FF" },
    enemies: [
      ...TRASH.enemies,
      { name: "Gankster-LiveRealm", count: 1, level: 20, killed: 0, damageTaken: 900 },
      { npcId: 9999, name: "Sneaky-OtherRealm", count: 1, killed: 1 },
    ],
    incoming: [{ spellId: 1752, name: "Player-1234-0A1B2C3D", npcId: null, hits: 3, damage: 210, max: 90, avoided: 0, crushing: 0 }],
    abilities: [{ ...TRASH.abilities[0], target: "Bobby-LiveRealm" }],
  };
  const response = await post(request, ash.token, batch({ encounters: [leaky] }));
  assert.equal(response.json.combat.created, 1);
  const stored = (await request(`/api/combat-lab/characters/${characterId}/encounters/${TRASH.encounterKey}`, { rawCookie: ash.cookie })).json;
  const text = JSON.stringify(stored);
  for (const secret of ["Bobby", "Gankster", "Sneaky", "Player-", "whisper", "guid", "chatLog", "members"]) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.deepEqual(stored.enemies.map((entry) => entry.npcId), [1729, 4416, 9999]);
  assert.equal(stored.enemies[2].name, "");
  assert.equal(stored.incoming[0].name, "");
  assert.equal(stored.incoming[0].npcId, null);
  assert.deepEqual(Object.keys(stored.party).sort(), ["classIds", "roles", "size"]);
  assert.equal("name" in stored.player, false);
}));

test("unknown payload versions are kept raw and ignored; malformed batches and encounters are refused", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, ASH);
  await syncCharacter(request, ash.token, "character-rook", "Rook");
  const future = await post(request, ash.token, batch({ envelope: { payloadSchemaVersion: 2 }, payload: { encounters: "something new" } }));
  assert.ok([200, 201].includes(future.status), future.text);
  assert.equal(future.json.combat.status, "ignored_payload_schema");
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM guildweaver_telemetry_records WHERE event_type = 'combat_encounter_batch'").get().n), 1);

  const tooMany = await post(request, ash.token, batch({ encounters: Array.from({ length: 26 }, (_, n) => ({ ...BOSS, encounterKey: encounterKey(n + 1) })) }));
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.json.error, "invalid_combat_encounter_batch");
  assert.equal((await post(request, ash.token, batch({ payload: { batchId: "batch-1" } }))).status, 400);
  assert.equal((await post(request, ash.token, batch({ encounters: [] }))).status, 400);

  const mixed = await post(request, ash.token, batch({ encounters: [BOSS, { ...TRASH, encounterKey: "nope" }, { ...TRASH, startedAt: "2099-01-01T00:00:00Z" }] }));
  assert.equal(mixed.json.combat.created, 1);
  assert.equal(mixed.json.combat.rejected, 2);
  assert.deepEqual(mixed.json.combat.rejections, ["invalid_encounter_key", "invalid_started_at"]);
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM combat_encounters").get().n), 1);
}));

test("a batch for a character the website does not know yet waits and is replayed", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, ASH);
  const early = await post(request, ash.token, fixture);
  assert.ok([200, 201].includes(early.status), early.text);
  assert.equal(early.json.combat.status, "pending_character");
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM combat_encounters").get().n), 0);

  const characterId = await syncCharacter(request, ash.token, "character-rook", "Rook");
  const list = (await request(`/api/combat-lab/characters/${characterId}/encounters`, { rawCookie: ash.cookie })).json;
  assert.equal(list.items.length, 2);
  // Once processed, the raw record falls under the processed bound.
  withGuildDatabase((db) => {
    const device = db.prepare("SELECT device_id FROM guildweaver_telemetry_records WHERE event_type = 'combat_encounter_batch'").get().device_id;
    assert.deepEqual(pruneCombatRawRecordsInDatabase(db, device, { keep: 0 }), { processed: 1, pending: 0 });
  });
}));

test("pending batches outlive the processed-batch bound, within their own bound", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, ASH);
  await syncCharacter(request, ash.token, "character-rook", "Rook");
  // One batch for a character not known yet, then more than the processed bound for a known one.
  assert.equal((await post(request, ash.token, batch({ characterId: "character-alt", streamKey: "combat:character-alt:cb-0" }))).json.combat.status, "pending_character");
  for (let n = 0; n < RAW_BATCHES_PER_DEVICE + 5; n += 1) {
    await post(request, ash.token, batch({ encounters: [{ ...TRASH, encounterKey: encounterKey(500 + n) }], streamKey: `combat:character-rook:cb-${n}` }));
  }
  const counts = () => withGuildDatabase((db) => db.prepare(`SELECT
      SUM(json_extract(CASE WHEN typeof(envelope_json) = 'text' THEN envelope_json END, '$.characterId') = 'character-alt') AS pending,
      COUNT(*) AS total FROM guildweaver_telemetry_records WHERE event_type = 'combat_encounter_batch'`).get());
  assert.deepEqual({ ...counts() }, { pending: 1, total: RAW_BATCHES_PER_DEVICE + 1 }, "the pending batch was not pruned");

  const altId = await syncCharacter(request, ash.token, "character-alt", "Alt");
  const list = (await request(`/api/combat-lab/characters/${altId}/encounters`, { rawCookie: ash.cookie })).json;
  assert.equal(list.items.length, 2, "replayed after 55 later batches");

  // Pending batches have their own bound: oldest dropped (and logged).
  for (const characterId of ["character-x1", "character-x2", "character-x3"]) await post(request, ash.token, batch({ characterId, streamKey: `combat:${characterId}:cb-1` }));
  const warnings = [];
  const warn = console.warn;
  console.warn = (line) => warnings.push(String(line));
  try {
    withGuildDatabase((db) => {
      const device = db.prepare("SELECT device_id FROM guildweaver_telemetry_records WHERE event_type = 'combat_encounter_batch'").get().device_id;
      assert.deepEqual(pruneCombatRawRecordsInDatabase(db, device, { keepPending: 1 }), { processed: 0, pending: 2 });
      const left = db.prepare("SELECT character_id FROM guildweaver_telemetry_records WHERE event_type = 'combat_encounter_batch' AND character_id LIKE '%character-x%'").all();
      assert.equal(left.length, 1);
      assert.match(left[0].character_id, /character-x3/, "the newest pending batch is kept");
    });
  } finally { console.warn = warn; }
  assert.ok(warnings.some((line) => line.includes("combat_pending_batches_dropped")));
}));

test("combat uploads pause with 423 while the storage controller has paused for the disk", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, ASH);
  await syncCharacter(request, ash.token, "character-rook", "Rook");
  const setGate = (state, reason) => withGuildDatabase((db) => db.prepare(`UPDATE archive_storage_controller SET state = ?, reason = ?,
    blizzard = ?, addon = ?, throttle = ?, updated_at = ? WHERE id = 1`).run(state, reason, state === "paused" ? 0 : 1, state === "paused" ? 0 : 1,
    state === "paused" ? 0 : state === "throttled" ? 0.5 : 1, Math.floor(Date.now() / 1000)));
  const records = () => withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM guildweaver_telemetry_records WHERE event_type = 'combat_encounter_batch'").get().n);

  for (const reason of ["disk_low", "runway_short", "wal_large"]) {
    setGate("paused", reason);
    const paused = await post(request, ash.token, fixture);
    assert.equal(paused.status, 423, reason);
    assert.equal(paused.headers.get("retry-after"), "900");
    assert.deepEqual(paused.json, { error: "combat_ingestion_paused", outcome: "paused", source: "combat", state: "paused", reason, retryAfterSeconds: 900 });
  }
  assert.equal(records(), 0, "nothing stored while paused");

  // Auction House reasons and throttling do not stop combat summaries.
  setGate("paused", "market_budget");
  assert.equal((await post(request, ash.token, fixture)).status, 201);
  setGate("throttled", "disk_low");
  assert.equal((await post(request, ash.token, batch({ encounters: [{ ...BOSS, encounterKey: encounterKey(1) }] }))).status, 201);
  // Other telemetry is untouched by the combat check.
  setGate("paused", "disk_low");
  await syncCharacter(request, ash.token, "character-rook", "Rook");
}));

test("links encounters to the character's dungeon run by hint or by time window, in either order", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, ASH);
  const characterId = await syncCharacter(request, ash.token, "character-rook", "Rook");
  const runId = dungeonFixture.payload.runId;

  // Run first: the boss by its hint, the trash (no hint) by the window.
  assert.ok([200, 201].includes((await uploadDungeonRun(request, ash.token)).status));
  const outside = { ...TRASH, encounterKey: encounterKey(77), startedAt: "2026-10-12T01:00:00.000Z", endedAt: "2026-10-12T01:00:32.000Z" };
  const elsewhere = { ...TRASH, encounterKey: encounterKey(78), zone: { instanceId: 48, uiMapId: 221, name: "Blackfathom Deeps" } };
  const wrongHint = { ...outside, encounterKey: encounterKey(79), dungeonRunId: "dungeon-of-someone-else" };
  await post(request, ash.token, batch({ encounters: [BOSS, TRASH, outside, elsewhere, wrongHint] }));
  const linked = Object.fromEntries((await request(`/api/combat-lab/characters/${characterId}/encounters`, { rawCookie: ash.cookie }))
    .json.items.map((item) => [item.encounterKey, item.dungeonRunId]));
  assert.equal(linked[BOSS.encounterKey], runId);
  assert.equal(linked[TRASH.encounterKey], runId);
  assert.equal(linked[outside.encounterKey], null, "two hours after the run");
  assert.equal(linked[elsewhere.encounterKey], null, "another instance");
  assert.equal(linked[wrongHint.encounterKey], null, "a hint that names no run of this character");
  assert.equal((await request(`/api/combat-lab/characters/${characterId}/encounters/${BOSS.encounterKey}`, { rawCookie: ash.cookie })).json.dungeonRunId, runId);

  // Encounters first, then their run.
  const late = { ...TRASH, encounterKey: encounterKey(90), dungeonRunId: null, startedAt: "2026-11-01T10:05:00.000Z", endedAt: "2026-11-01T10:05:32.000Z" };
  await post(request, ash.token, batch({ encounters: [late] }));
  const start = Date.parse("2026-11-01T10:00:00Z") / 1000;
  await uploadDungeonRun(request, ash.token, { runId: "dungeon-late-run", startedAt: start, endedAt: start + 1740, lastActiveAt: start + 1740 });
  const after = (await request(`/api/combat-lab/characters/${characterId}/encounters/${late.encounterKey}`, { rawCookie: ash.cookie })).json;
  assert.equal(after.dungeonRunId, "dungeon-late-run");
}));

test("caps: 500 new encounters per character per day, 2,000 kept with bosses longest", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, ASH);
  const characterId = await syncCharacter(request, ash.token, "character-rook", "Rook");
  const old = Date.parse("2025-01-01T00:00:00Z");
  // 2,000 stored: the 10 oldest are bosses, the rest trash, all received long ago.
  insertRows(characterId, Array.from({ length: 2000 }, (_, n) => ({
    encounterKey: encounterKey(1000 + n), startedAtMs: old + n * 60_000, durationMs: 30_000, kind: n < 10 ? "boss" : "dungeon_trash",
  })));
  const response = await post(request, ash.token, fixture);
  assert.equal(response.json.combat.created, 2);
  assert.equal(response.json.combat.pruned, 2);
  withGuildDatabase((db) => {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM combat_encounters WHERE character_id = ?").get(characterId).n, 2000);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM combat_encounters WHERE kind = 'boss'").get().n, 11, "old bosses kept, new boss stored");
    const gone = db.prepare("SELECT encounter_key FROM combat_encounters WHERE encounter_key IN (?, ?)").all(encounterKey(1010), encounterKey(1011));
    assert.deepEqual(gone, [], "the oldest non-boss encounters went first");
    // Today's quota: 498 more were received today, so one of two new ones fits.
    db.prepare("UPDATE combat_encounters SET received_at = ? WHERE id IN (SELECT id FROM combat_encounters WHERE received_at < '2026' LIMIT 498)")
      .run(new Date().toISOString());
  });
  const capped = await post(request, ash.token, batch({ encounters: [
    { ...TRASH, encounterKey: encounterKey(5) }, { ...TRASH, encounterKey: encounterKey(6) }, BOSS,
  ] }));
  assert.equal(capped.json.combat.created, 0);
  assert.equal(capped.json.combat.capped, 2);
  assert.equal(capped.json.combat.unchanged, 1, "a known encounter is not a new one");
}));

test("overview: rates by kind with percentiles, deaths per hour, top deaths, confidence and trend", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, ASH);
  const characterId = await syncCharacter(request, ash.token, "character-rook", "Rook");
  const now = Date.parse("2026-12-11T12:00:00Z");
  const day = 24 * 60 * 60 * 1000;
  const death = (spellId, npcId) => ({ incoming: [{ spellId, name: `Spell ${spellId}`, npcId }], enemies: [{ npcId, name: `Mob ${npcId}` }],
    deathEvents: [{ atMs: 1000, killingSpellId: spellId, killerNpcId: npcId, overkill: 5 }] });
  insertRows(characterId, [
    ...[100, 200, 300, 400, 500].map((dps, n) => ({ encounterKey: encounterKey(n + 1), startedAtMs: now - (n + 1) * day, durationMs: 60_000,
      kind: "solo", dps, hps: 10 * n, dtps: 50, deaths: n === 1 || n === 3 ? 1 : 0,
      summary: n === 1 || n === 3 ? death(3148, 4416) : undefined })),
    { encounterKey: encounterKey(6), startedAtMs: now - 2 * day, durationMs: 120_000, kind: "boss", dps: 250, deaths: 1, summary: death(6304, 644) },
    // The window before: median DPS 250.
    { encounterKey: encounterKey(7), startedAtMs: now - 40 * day, durationMs: 60_000, kind: "solo", dps: 200 },
    { encounterKey: encounterKey(8), startedAtMs: now - 45 * day, durationMs: 60_000, kind: "solo", dps: 300 },
    // Outside both windows.
    { encounterKey: encounterKey(9), startedAtMs: now - 90 * day, durationMs: 60_000, kind: "solo", dps: 9999 },
  ]);
  const ctx = createActorContext({ memberId: ASH.id });
  const overview = combatOverview(ctx, { characterId, days: 30, now });
  assert.equal(overview.provenance, "observed");
  assert.equal(overview.encounters, 6);
  assert.equal(overview.deaths, 3);
  assert.equal(overview.activeMinutes, 7);
  assert.equal(overview.deathsPerHour, 25.71);
  const solo = overview.byKind.find((entry) => entry.kind === "solo");
  assert.deepEqual(solo.dps, { p50: 300, p90: 460 });
  assert.deepEqual(solo.hps, { p50: 20, p90: 36 });
  assert.equal(solo.count, 5);
  assert.equal(solo.deathsPerHour, 24);
  assert.equal(solo.confidence, "medium");
  assert.deepEqual(solo.trend, { previousCount: 2, previousDpsP50: 250, dpsP50ChangePct: null, direction: null }, "two earlier fights are too few for a trend");
  const boss = overview.byKind.find((entry) => entry.kind === "boss");
  assert.equal(boss.confidence, "low");
  assert.equal(boss.trend.direction, null);
  assert.deepEqual(overview.topDeaths, [
    { spellId: 3148, name: "Spell 3148", npcId: 4416, npcName: "Mob 4416", count: 2, kinds: ["solo"] },
    { spellId: 6304, name: "Spell 6304", npcId: 644, npcName: "Mob 644", count: 1, kinds: ["boss"] },
  ]);
  assert.equal(percentile([], 50), null);

  // Over HTTP, with the default window and validated input.
  const http = await request(`/api/combat-lab/characters/${characterId}/overview?days=7`, { rawCookie: ash.cookie });
  assert.equal(http.status, 200, http.text);
  assert.equal(http.json.days, 7);
  assert.equal((await request(`/api/combat-lab/characters/${characterId}/overview?days=0`, { rawCookie: ash.cookie })).status, 400);
  assert.equal((await request(`/api/combat-lab/characters/${characterId}/overview?days=abc`, { rawCookie: ash.cookie })).status, 400);
}));
