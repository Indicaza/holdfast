import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { setSession } from "../src/Auth/session.js";
import { readCharacterArmoryFromReadModel } from "../src/Character/ReadModel/readModelReader.js";
import {
  UnsupportedSimulation,
  buildSimRequest,
  normalizeChanges,
  requestHash,
  talentsOf,
} from "../src/CombatLab/sim/requestBuilder.js";
import { validateSimResult } from "../src/CombatLab/sim/simResult.js";
import { sweepSimJobsInDatabase } from "../src/CombatLab/sim/simJobRepository.js";
import { createAccessToken } from "../src/CombatLab/services/accessTokenService.js";
import { createActorContext } from "../src/CombatLab/services/context.js";
import {
  cancelSimulation,
  compareBuilds,
  compareResults,
  getSimulationStatus,
  runSimulation,
  simulationConfidence,
} from "../src/CombatLab/services/simulationService.js";
import { encodeSummary } from "../src/CombatLab/combatEncounterRepository.js";
import { migrateGuildDatabase, withGuildDatabase } from "../src/Data/database.js";
import { TOOLS } from "../src/Mcp/tools.js";
import { domainOf } from "../src/Production/storageDomains.js";
import { withHttpApp } from "../testSupport/httpHarness.js";
import { syncSimCharacter } from "../testSupport/simCharacter.js";

// Simulation jobs (contracts C3/C4/C5): the request built from a synced
// character, the job lifecycle, the Bridge's claim → heartbeat → result over
// real HTTP with paired devices, and the MCP tools.

const golden = JSON.parse(fs.readFileSync(new URL("./fixtures/sim-request.warrior60.golden.json", import.meta.url), "utf8"));
const bridgeArms = JSON.parse(fs.readFileSync(new URL("./fixtures/sim-request.arms.bridge.json", import.meta.url), "utf8"));
const ENGINES = "wowsims-forever@v1.0.38";
const ASH = { id: "discord-sim-ash", username: "ash" };
const BRAM = { id: "discord-sim-bram", username: "bram" };
const app = (run) => withHttpApp(run, { env: { NODE_ENV: "test" }, appOptions: { mcpOptions: { requestsPerMinute: 10_000 } } });

function soloCookie(user) {
  let header;
  setSession({ append(_name, value) { header = value; } }, { user, permissions: [], homeServer: false, verifiedAt: Date.now() });
  return header.split(";", 1)[0];
}

// A paired Bridge device for `user`, and that member's level 60 Warrior.
async function connect(request, user, character = {}) {
  const cookie = soloCookie(user);
  await request("/api/me", { rawCookie: cookie });
  const started = await request("/api/bridge/pairing/start", { method: "POST", body: { deviceName: `${user.username} PC` } });
  await request("/api/bridge/pairing/approve", { method: "POST", rawCookie: cookie, body: { userCode: started.json.userCode } });
  const exchanged = await request("/api/bridge/pairing/token", { method: "POST", body: { deviceCode: started.json.deviceCode } });
  assert.equal(exchanged.status, 200, exchanged.text);
  const { deviceId, memberId } = exchanged.json;
  const characterId = syncSimCharacter({ deviceId, memberId: memberId || user.id, characterId: `character-${user.username}`, ...character });
  return { cookie, token: exchanged.json.deviceToken, deviceId, memberId: memberId || user.id, characterId, ctx: createActorContext({ memberId: memberId || user.id, via: "session" }) };
}

const bridge = {
  claim: (request, token, engines = ENGINES, headers = {}) => request(`/api/bridge/sim/jobs/next${engines === null ? "" : `?engines=${encodeURIComponent(engines)}`}`,
    { headers: { Authorization: `Bearer ${token}`, ...headers } }),
  heartbeat: (request, token, jobId) => request(`/api/bridge/sim/jobs/${jobId}/heartbeat`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: {} }),
  result: (request, token, jobId, body) => request(`/api/bridge/sim/jobs/${jobId}/result`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": `sim-result:${jobId}` }, body }),
};

// gw.sim.result/1 as the Bridge's adapter posts it (wowsimsAdapter.js baseResult/mapResult).
function simResult(jobId, { status = "completed", dps = 1234.5, stdev = 88.4, iterations = 2000, ...rest } = {}) {
  const completed = status === "completed";
  return {
    schema: "gw.sim.result/1", jobId, status, engine: { id: "wowsims-forever", version: "v1.0.38", apiVersion: 4 },
    metrics: completed ? { dps: { mean: dps, stdev, min: dps - 250, max: dps + 270 }, threat: { mean: dps * 1.1, stdev: 90, min: 1000, max: 1700 } } : {},
    abilities: completed ? [{ spellId: 0, name: "Melee", damageShare: 0.41, casts: 74.2 }, { spellId: 12294, name: "Mortal Strike", damageShare: 0.3, casts: 20 },
      { spellId: null, itemId: 13965, name: "", damageShare: 0.01, casts: 1 }] : [],
    iterations: completed ? iterations : 0, seed: 1, errorPct: completed ? 0.4 : null, runtimeMs: 5120,
    warnings: completed ? ["Spec inferred from talents: arms."] : [], unsupported: [], error: status === "failed" ? { code: "engine_error", message: "boom" } : null,
    provenance: "simulated", ...rest,
  };
}

function jobRow(jobId) {
  return withGuildDatabase((db) => db.prepare("SELECT * FROM combat_sim_jobs WHERE id = ?").get(jobId));
}

function setJob(jobId, values) {
  const keys = Object.keys(values);
  withGuildDatabase((db) => db.prepare(`UPDATE combat_sim_jobs SET ${keys.map((key) => `${key} = ?`).join(", ")} WHERE id = ?`).run(...keys.map((key) => values[key]), jobId));
}

const countJobs = () => withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM combat_sim_jobs").get().n);

// Runs a job through the Bridge endpoints to completion.
async function complete(request, device, jobId, options) {
  const claimed = await bridge.claim(request, device.token);
  assert.equal(claimed.status, 200, claimed.text);
  assert.equal(claimed.json.jobId, jobId);
  const posted = await bridge.result(request, device.token, jobId, simResult(jobId, options));
  assert.equal(posted.status, 200, posted.text);
}

test("migration 36 adds combat_sim_jobs in the combat storage domain", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrateGuildDatabase(db, { throughVersion: 35 });
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'combat_sim_jobs'").get(), undefined);
    migrateGuildDatabase(db);
    assert.equal(db.prepare("SELECT name FROM schema_migrations WHERE version = 36").get().name, "combat_sim_jobs");
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'combat_sim_jobs'").all().map((row) => row.name);
    for (const name of ["combat_sim_jobs_claim_idx", "combat_sim_jobs_cache_idx", "combat_sim_jobs_sweep_idx", "combat_sim_jobs_finished_idx"]) assert.ok(indexes.includes(name), name);
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM combat_sim_jobs WHERE member_id = ? AND status = 'queued' ORDER BY created_at, rowid LIMIT 1").all("m");
    assert.match(plan.map((row) => row.detail).join(" "), /combat_sim_jobs_claim_idx/);
    assert.equal(domainOf("combat_sim_jobs"), "combat");
  } finally { db.close(); }
});

test("the request built from a synced level 60 Warrior matches the golden request and the Bridge's Arms fixture", () => app(async () => {
  const characterId = syncSimCharacter({ deviceId: "device-golden", memberId: "e2e-member" });
  const armory = readCharacterArmoryFromReadModel(characterId, { ownerId: "e2e-member" });
  const caveats = [];
  const request = buildSimRequest(armory, { jobId: golden.jobId, options: { encounter: "cleave", buffs: "party", seed: 42 }, caveats });
  assert.deepEqual(request, golden);
  assert.deepEqual(caveats, []);
  // Legacy talents (tab, tier, column; 1-based) map to the wowsims layout the
  // Bridge's adapter reads (tree index, row, col; 0-based): same as its golden.
  assert.deepEqual(request.character.talents, bridgeArms.character.talents);
  const bySlot = (list) => [...list].sort((a, b) => a.slotId - b.slotId);
  assert.deepEqual(bySlot(request.character.equipment), bySlot(bridgeArms.character.equipment));

  // The hash ignores the job id and the capture metadata, nothing else.
  const again = buildSimRequest(armory, { jobId: "sim-other", options: { encounter: "cleave", buffs: "party", seed: 42 } });
  again.character.source.snapshotAt = "2027-01-01T00:00:00.000Z";
  assert.equal(requestHash(again), requestHash(request));
  assert.notEqual(requestHash(buildSimRequest(armory, { options: { encounter: "cleave", buffs: "party", seed: 43 } })), requestHash(request));

  // Variants: gear and talent changes on top of the current build.
  const candidate = buildSimRequest(armory, { options: {}, changes: normalizeChanges([
    { kind: "item", slotId: 16, itemId: 19019, enchantId: 1900 }, { slotId: 18, itemId: 0 }, { tree: 0, row: 6, col: 1, rank: 0 }, { tree: 1, row: 2, col: 0, rank: 3 },
  ]) });
  assert.equal(candidate.variant.label, "candidate");
  assert.deepEqual(candidate.character.equipment.find((entry) => entry.slotId === 16), { slotId: 16, itemId: 19019, enchantId: 1900, randomSuffixId: 0 });
  assert.equal(candidate.character.equipment.some((entry) => entry.slotId === 18), false);
  assert.equal(candidate.character.talents.trees[0].ranks.some((entry) => entry.row === 6), false);
  assert.deepEqual(candidate.character.talents.trees[1].ranks.find((entry) => entry.row === 2), { row: 2, col: 0, rank: 3, spellId: 0 });
  assert.deepEqual(candidate.metrics, ["dps", "threat"]);
  assert.deepEqual(buildSimRequest(armory, { options: { encounter: "tanking_boss" } }).metrics, ["dps", "threat", "dtps", "tmi"]);
  assert.throws(() => normalizeChanges([{ kind: "item", slotId: 30, itemId: 1 }]), /slotId/);
  assert.throws(() => normalizeChanges([{ kind: "talent", tree: 3, row: 0, col: 0, rank: 1 }]), /tree/);
  assert.throws(() => normalizeChanges(Array.from({ length: 17 }, () => ({ slotId: 1, itemId: 1 }))), /at most 16/);
}));

test("trait-tree talents and points that do not add up become caveats", () => {
  const caveats = [];
  assert.deepEqual(talentsOf({ treeIds: [1111], nodes: [{ treeId: 1111, x: 4200, y: 1200, rank: 2 }] }, caveats).trees.map((tree) => tree.ranks.length), [0, 0, 0]);
  assert.equal(caveats[0].id, "traits");
  const more = [];
  talentsOf({ treeIds: [1], pointsSpent: 10, nodes: [{ treeId: 1, x: 1, y: 1, rank: 3, entries: [{ spellId: 12282, selected: true }] }] }, more);
  assert.equal(more[0].id, "points");
});

test("another class or a level other than 60 is unsupported at once, without a job", () => app(async ({ request }) => {
  const druid = await connect(request, ASH, { classInfo: { id: 11, name: "Druid", token: "DRUID" } });
  const answer = runSimulation(druid.ctx, { characterId: druid.characterId });
  assert.equal(answer.status, "unsupported");
  assert.equal(answer.jobId, null);
  assert.equal(answer.pollAfterMs, null);
  assert.match(answer.caveats[0].reason, /only Warrior/);
  const leveling = await connect(request, BRAM, { level: 42 });
  const low = runSimulation(leveling.ctx, { characterId: leveling.characterId });
  assert.equal(low.status, "unsupported");
  assert.deepEqual(low.caveats.map((entry) => entry.kind), ["level"]);
  assert.match(low.caveats[0].reason, /wowsims simulates level 60 only; leveling estimates come from the upgrade planner/);
  assert.equal(compareBuilds(leveling.ctx, { characterId: leveling.characterId, variants: [{ changes: [{ slotId: 16, itemId: 1 }] }] }).jobs[0].status, "unsupported");
  assert.equal(countJobs(), 0);
  // Not the actor's character: not found, never forbidden.
  assert.throws(() => runSimulation(druid.ctx, { characterId: leveling.characterId }), { code: "not_found" });
  assert.throws(() => runSimulation(createActorContext({ memberId: ASH.id, scopes: ["read"], via: "pat" }), { characterId: druid.characterId }), { code: "insufficient_scope" });
  assert.throws(() => runSimulation(leveling.ctx, { characterId: leveling.characterId, iterations: 50 }), { code: "invalid_input" });
}));

test("limits: 5 open jobs and 100 a day per member; an identical open job is reused", () => app(async ({ request }) => {
  const ash = await connect(request, ASH);
  const first = runSimulation(ash.ctx, { characterId: ash.characterId, seed: 1 });
  assert.equal(first.status, "queued");
  assert.equal(first.pollAfterMs, 15_000);
  assert.match(first.jobId, /^sim-[0-9A-Z]{26}$/);
  assert.equal(runSimulation(ash.ctx, { characterId: ash.characterId, seed: 1 }).jobId, first.jobId, "the same request while it is open");
  for (let seed = 2; seed <= 5; seed++) runSimulation(ash.ctx, { characterId: ash.characterId, seed });
  assert.throws(() => runSimulation(ash.ctx, { characterId: ash.characterId, seed: 6 }), { code: "limit_exceeded" });
  assert.throws(() => compareBuilds(ash.ctx, { characterId: ash.characterId, variants: [{ changes: [{ slotId: 16, itemId: 1 }] }] }), { code: "limit_exceeded" });

  withGuildDatabase((db) => db.prepare("UPDATE combat_sim_jobs SET status = 'cancelled', finished_at = created_at").run());
  const created = new Date().toISOString();
  withGuildDatabase((db) => {
    const insert = db.prepare(`INSERT INTO combat_sim_jobs (id, member_id, character_id, status, request_json, request_hash, engine_id, created_at, queued_at, finished_at, updated_at)
      VALUES (?, ?, ?, 'failed', '{}', 'x', 'wowsims-forever', ?, ?, ?, ?)`);
    for (let i = 0; i < 95; i++) insert.run(`sim-filler-${i}`, ash.memberId, ash.characterId, created, created, created, created);
  });
  assert.throws(() => runSimulation(ash.ctx, { characterId: ash.characterId, seed: 7 }), { code: "limit_exceeded", message: /100 simulations per 24 hours/ });
}));

test("claim → heartbeat → result over HTTP; a cached rerun; other members' devices see nothing", () => app(async ({ request }) => {
  const ash = await connect(request, ASH);
  const bram = await connect(request, BRAM);
  assert.equal((await bridge.claim(request, ash.token)).status, 204, "idle");

  const job = runSimulation(ash.ctx, { characterId: ash.characterId, encounter: "single_target", buffs: "raid", iterations: 2000 });
  assert.equal((await bridge.claim(request, bram.token)).status, 204, "another member's Bridge gets no work");
  assert.equal((await bridge.claim(request, ash.token, null)).status, 400, "engines is required");
  assert.equal((await bridge.claim(request, ash.token, "wowsims-forever@v1.0.37")).status, 204, "an engine release holdfast does not pin");
  assert.equal((await bridge.claim(request, ash.token, ENGINES, { "X-Guildweaver-Release": "" })).status, 409, "release header");
  assert.equal((await bridge.claim(request, "not-a-token")).status, 401);

  const claimed = await bridge.claim(request, ash.token);
  assert.equal(claimed.status, 200, claimed.text);
  assert.deepEqual(Object.keys(claimed.json).sort(), ["jobId", "request"]);
  assert.equal(claimed.json.jobId, job.jobId);
  assert.equal(claimed.json.request.jobId, job.jobId);
  assert.equal(claimed.json.request.schema, "gw.sim.request/1");
  assert.equal(claimed.json.request.buffs.preset, "raid");
  let row = jobRow(job.jobId);
  assert.equal(row.status, "claimed");
  assert.equal(row.engine_version, "v1.0.38");
  assert.equal(row.claim_count, 1);

  assert.equal((await bridge.heartbeat(request, bram.token, job.jobId)).status, 404, "another member's device");
  const beat = await bridge.heartbeat(request, ash.token, job.jobId);
  assert.equal(beat.status, 200, beat.text);
  assert.equal(beat.json.cancelled, false);
  assert.equal(beat.json.status, "running");
  assert.equal(getSimulationStatus(ash.ctx, { jobId: job.jobId }).pollAfterMs, 5000);

  assert.equal((await bridge.result(request, bram.token, job.jobId, simResult(job.jobId))).status, 404);
  const posted = await bridge.result(request, ash.token, job.jobId, simResult(job.jobId));
  assert.equal(posted.status, 200, posted.text);
  assert.deepEqual(posted.json, { status: "completed", duplicate: false });
  const again = await bridge.result(request, ash.token, job.jobId, simResult(job.jobId));
  assert.deepEqual(again.json, { status: "completed", duplicate: true }, "idempotent");
  assert.equal((await bridge.result(request, ash.token, job.jobId, simResult(job.jobId, { dps: 1 }))).status, 409, "a different result for a finished job");

  const status = getSimulationStatus(ash.ctx, { jobId: job.jobId });
  assert.equal(status.status, "completed");
  assert.equal(status.cached, false);
  assert.equal(status.result.metrics.dps.mean, 1234.5);
  assert.equal(status.result.confidence, "high");
  assert.equal(status.result.abilities[0].data.name, "Melee");
  assert.equal(status.provenance, "simulated");
  assert.match(status.attribution, /wowsims/);
  assert.throws(() => getSimulationStatus(bram.ctx, { jobId: job.jobId }), { code: "not_found" });

  // The same request again: answered from the cache, no Bridge involved.
  const cached = runSimulation(ash.ctx, { characterId: ash.characterId, encounter: "single_target", buffs: "raid", iterations: 2000 });
  assert.equal(cached.status, "completed");
  assert.equal(cached.cached, true);
  assert.notEqual(cached.jobId, job.jobId);
  assert.equal(cached.result.metrics.dps.mean, 1234.5);
  assert.equal(cached.pollAfterMs, null);
  assert.equal(jobRow(cached.jobId).cached_from, job.jobId);
  // Another member with the same gear does not hit this member's cache.
  assert.equal(runSimulation(bram.ctx, { characterId: bram.characterId, encounter: "single_target", buffs: "raid", iterations: 2000 }).status, "queued");
  // Older than 7 days: run again.
  setJob(job.jobId, { finished_at: new Date(Date.now() - 8 * 86_400_000).toISOString() });
  assert.equal(runSimulation(ash.ctx, { characterId: ash.characterId, encounter: "single_target", buffs: "raid", iterations: 2000 }).status, "queued");
}));

test("an expired lease requeues once and then fails; an unclaimed job expires with bridge_offline; old rows are pruned", () => app(async ({ request }) => {
  const ash = await connect(request, ASH);
  const job = runSimulation(ash.ctx, { characterId: ash.characterId });
  const past = new Date(Date.now() - 1000).toISOString();

  assert.equal((await bridge.claim(request, ash.token)).status, 200);
  setJob(job.jobId, { lease_expires_at: past });
  assert.equal(getSimulationStatus(ash.ctx, { jobId: job.jobId }).status, "queued", "back in the queue");
  assert.equal(jobRow(job.jobId).device_id, null);
  assert.equal((await bridge.heartbeat(request, ash.token, job.jobId)).status, 404, "the Bridge no longer holds it: stop");

  assert.equal((await bridge.claim(request, ash.token)).json.jobId, job.jobId);
  assert.equal(jobRow(job.jobId).claim_count, 2);
  setJob(job.jobId, { lease_expires_at: past });
  const failed = getSimulationStatus(ash.ctx, { jobId: job.jobId });
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "lease_expired");
  assert.equal(failed.pollAfterMs, null);

  // A Bridge that restarts and claims again releases what it held.
  const held = runSimulation(ash.ctx, { characterId: ash.characterId, seed: 9 });
  assert.equal((await bridge.claim(request, ash.token)).json.jobId, held.jobId);
  assert.equal((await bridge.claim(request, ash.token)).json.jobId, held.jobId, "requeued and claimed again");
  assert.equal(jobRow(held.jobId).claim_count, 2);
  cancelSimulation(ash.ctx, { jobId: held.jobId });

  const lonely = runSimulation(ash.ctx, { characterId: ash.characterId, seed: 2 });
  setJob(lonely.jobId, { queued_at: new Date(Date.now() - 11 * 60_000).toISOString() });
  const expired = getSimulationStatus(ash.ctx, { jobId: lonely.jobId });
  assert.equal(expired.status, "expired");
  assert.equal(expired.error.code, "bridge_offline");
  assert.match(expired.explanation, /gw sim install/);
  assert.match(expired.explanation, /never on the Guildweaver server/);

  setJob(lonely.jobId, { finished_at: new Date(Date.now() - 15 * 86_400_000).toISOString() });
  const counts = withGuildDatabase((db) => sweepSimJobsInDatabase(db));
  assert.equal(counts.pruned, 1);
  assert.equal(jobRow(lonely.jobId), undefined);
  assert.ok(jobRow(job.jobId), "finished recently: kept");
}));

test("cancel: a running job's heartbeat says cancelled and its result is refused; a queued job cancels outright", () => app(async ({ request }) => {
  const ash = await connect(request, ASH);
  const queued = runSimulation(ash.ctx, { characterId: ash.characterId, seed: 3 });
  assert.equal(cancelSimulation(ash.ctx, { jobId: queued.jobId }).status, "cancelled");

  const job = runSimulation(ash.ctx, { characterId: ash.characterId, seed: 4 });
  assert.equal((await bridge.claim(request, ash.token)).json.jobId, job.jobId, "the cancelled job is not handed out");
  await bridge.heartbeat(request, ash.token, job.jobId);
  assert.throws(() => cancelSimulation(createActorContext({ memberId: BRAM.id, via: "session" }), { jobId: job.jobId }), { code: "not_found" });
  const cancelled = cancelSimulation(ash.ctx, { jobId: job.jobId });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.explanation, "Cancelled.");
  const beat = await bridge.heartbeat(request, ash.token, job.jobId);
  assert.equal(beat.status, 200);
  assert.equal(beat.json.cancelled, true);
  const late = await bridge.result(request, ash.token, job.jobId, simResult(job.jobId));
  assert.equal(late.status, 409);
  assert.equal(late.json.error, "job_cancelled");
  assert.equal(cancelSimulation(ash.ctx, { jobId: job.jobId }).status, "cancelled", "idempotent");

  // The website's REST: session auth and a trusted Origin.
  const rest = await request(`/api/combat-lab/characters/${encodeURIComponent(ash.characterId)}/simulations`, { method: "POST", rawCookie: ash.cookie, body: { seed: 5 } });
  assert.equal(rest.status, 202, rest.text);
  const foreign = await request(`/api/combat-lab/simulations/${rest.json.jobId}/cancel`, { method: "POST", rawCookie: ash.cookie, headers: { Origin: "https://evil.example" } });
  assert.equal(foreign.status, 403);
  const restCancel = await request(`/api/combat-lab/simulations/${rest.json.jobId}/cancel`, { method: "POST", rawCookie: ash.cookie });
  assert.equal(restCancel.json.status, "cancelled");
  assert.equal((await request(`/api/combat-lab/simulations/${rest.json.jobId}`, { rawCookie: soloCookie(BRAM) })).status, 404);
}));

test("results are validated strictly and bounded", () => app(async ({ request }) => {
  const ash = await connect(request, ASH);
  const job = runSimulation(ash.ctx, { characterId: ash.characterId });
  await bridge.claim(request, ash.token);
  const reject = async (body, pattern, status = 400) => {
    const response = await bridge.result(request, ash.token, job.jobId, body);
    assert.equal(response.status, status, response.text);
    if (pattern) assert.match(response.json.message, pattern);
  };
  await reject({ ...simResult(job.jobId), schema: "gw.sim.result/2" }, /schema/);
  await reject({ ...simResult(job.jobId), jobId: "sim-other" }, /jobId/);
  await reject({ ...simResult(job.jobId), extra: true }, /unexpected field/);
  await reject({ ...simResult(job.jobId), status: "done" }, /status/);
  await reject({ ...simResult(job.jobId), engine: { id: "simc", version: "v1" } }, /engine.id/);
  await reject({ ...simResult(job.jobId), metrics: { dps: { mean: "1", stdev: 0, min: 0, max: 0 } } }, /metrics.dps.mean/);
  await reject({ ...simResult(job.jobId), metrics: { hps: { mean: 1, stdev: 0, min: 0, max: 1 } } }, /not a known metric/);
  await reject({ ...simResult(job.jobId), metrics: {} }, /needs metrics.dps/);
  await reject({ ...simResult(job.jobId), abilities: Array.from({ length: 16 }, () => ({ spellId: 1, name: "", damageShare: 0, casts: 0 })) }, /abilities/);
  await reject({ ...simResult(job.jobId, { status: "unsupported" }) }, /lists what is unsupported/);
  await reject({ ...simResult(job.jobId, { status: "failed" }), error: null }, /needs an error/);
  await reject({ ...simResult(job.jobId), warnings: ["x".repeat(300_000)] }, null, 413);
  await reject([simResult(job.jobId)], /JSON object/);
  assert.equal(jobRow(job.jobId).status, "claimed", "nothing was stored");
  assert.equal((await request(`/api/bridge/sim/jobs/${job.jobId}/heartbeat`, { method: "POST", headers: { Authorization: `Bearer ${ash.token}` }, body: { pad: "x".repeat(5000) } })).status, 413);

  const unsupported = await bridge.result(request, ash.token, job.jobId, simResult(job.jobId, { status: "unsupported",
    unsupported: [{ kind: "item", id: "272414", reason: "Item is not in the wowsims-forever v1.0.38 item database" }] }));
  assert.equal(unsupported.status, 200, unsupported.text);
  const status = getSimulationStatus(ash.ctx, { jobId: job.jobId });
  assert.equal(status.status, "unsupported");
  assert.equal(status.result, null);
  assert.equal(status.caveats[0].id, "272414");
  assert.ok(Buffer.byteLength(jobRow(job.jobId).result_json) < 4096);
  const timeout = { ...simResult("sim-x", { status: "timeout" }), error: { code: "timeout", message: "Engine exceeded 60000 ms" } };
  assert.equal(validateSimResult(timeout, { id: "sim-x", engine_id: "wowsims-forever" }).status, "timeout");
  assert.throws(() => validateSimResult({}, { id: "sim-x", engine_id: "wowsims-forever" }), { code: "invalid_result" });
}));

test("compare_builds: one job per variant with a shared seed; deltas carry an honest uncertainty", () => app(async ({ request }) => {
  const ash = await connect(request, ASH);
  const compared = compareBuilds(ash.ctx, { characterId: ash.characterId, seed: 77, variants: [
    { label: "Crusader", changes: [{ kind: "item", slotId: 16, itemId: 647, enchantId: 1900 }, { kind: "talent", tree: 0, row: 6, col: 1, rank: 0 }] },
    { label: "Big axe", changes: [{ kind: "item", slotId: 16, itemId: 19019, enchantId: 0 }] },
  ] });
  assert.equal(compared.jobs.length, 3);
  assert.equal(compared.baselineJobId, compared.jobs[0].jobId);
  assert.deepEqual(compared.jobs.map((job) => job.settings.seed), [77, 77, 77]);
  assert.deepEqual(compared.jobs.map((job) => job.variant.kind), ["current", "candidate", "candidate"]);
  assert.deepEqual(compared.jobs.map((job) => job.data.label), ["current", "Crusader", "Big axe"]);
  assert.ok(compared.jobs.every((job) => job.comparisonId === compared.comparisonId));
  assert.equal(compared.comparison.complete, false);

  await complete(request, ash, compared.jobs[0].jobId, { dps: 1000, stdev: 100, iterations: 2000 });
  await complete(request, ash, compared.jobs[1].jobId, { dps: 1004, stdev: 100, iterations: 2000 });
  await complete(request, ash, compared.jobs[2].jobId, { dps: 1050, stdev: 120, iterations: 2000 });
  const status = getSimulationStatus(ash.ctx, { jobId: compared.jobs[2].jobId });
  assert.equal(status.comparison.complete, true);
  const [base, crusader, axe] = status.comparison.variants;
  assert.equal(base.baseline, true);
  assert.deepEqual(base.deltas, []);
  // 1.96 · √(100²/2000 + 100²/2000) = 6.2: +4 is inside it.
  assert.deepEqual(crusader.deltas.find((entry) => entry.metric === "dps"),
    { metric: "dps", baselineMean: 1000, mean: 1004, delta: 4, deltaPct: 0.4, uncertainty95: 6.2, verdict: "no_clear_difference" });
  assert.equal(axe.deltas.find((entry) => entry.metric === "dps").verdict, "higher");
  assert.throws(() => compareBuilds(ash.ctx, { characterId: ash.characterId, variants: [] }), { code: "invalid_input" });
  assert.throws(() => compareBuilds(ash.ctx, { characterId: ash.characterId, variants: [{ changes: [] }] }), { code: "invalid_input" });
}));

test("compareResults and confidence math", () => {
  const base = { iterations: 1000, metrics: { dps: { mean: 800, stdev: 80 }, dtps: { mean: 300, stdev: 30 } } };
  const lower = { iterations: 1000, metrics: { dps: { mean: 780, stdev: 80 }, dtps: { mean: 300, stdev: 30 } } };
  const [dps, dtps] = compareResults(base, lower);
  assert.equal(dps.uncertainty95, 7);
  assert.equal(dps.verdict, "lower");
  assert.equal(dps.deltaPct, -2.5);
  assert.equal(dtps.verdict, "no_clear_difference");
  assert.deepEqual(compareResults(base, null), []);
  const completed = { status: "completed", iterations: 2000, errorPct: 0.3, metrics: { dps: { mean: 1000, stdev: 50 } } };
  assert.equal(simulationConfidence(completed), "high");
  assert.equal(simulationConfidence(completed, [{ kind: "enchant", id: "1", reason: "" }]), "medium");
  assert.equal(simulationConfidence({ ...completed, iterations: 150, errorPct: 1.5 }), "low");
  assert.equal(simulationConfidence({ ...completed, errorPct: null, iterations: 400 }), "medium", "from stdev: 1.96·50/√400/1000 = 0.49%, but under 1000 iterations");
  assert.equal(simulationConfidence({ status: "failed" }), null);
  assert.throws(() => buildSimRequest({ character: { className: "Mage", level: 60 } }, { options: {} }), UnsupportedSimulation);
});

// ---- MCP ----------------------------------------------------------------------

let sequence = 0;
async function mcpCall(base, token, name, args = {}) {
  sequence += 1;
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: sequence, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await response.text();
  const payload = /^event:|^data:/m.test(text) ? text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("") : text;
  assert.equal(response.status, 200, text);
  return JSON.parse(payload).result;
}

function conforms(name, result) {
  assert.notEqual(result.isError, true, JSON.stringify(result).slice(0, 500));
  const parsed = TOOLS.find((tool) => tool.name === name).outputSchema.safeParse(result.structuredContent);
  assert.ok(parsed.success, `${name}: ${parsed.error?.message}`);
  return result.structuredContent;
}

test("MCP: run_simulation → get_simulation_status → compare_builds, with scopes", () => app(async ({ request, base }) => {
  const ash = await connect(request, ASH);
  const readOnly = createAccessToken(ash.ctx, { name: "read only" }).token;
  const token = createAccessToken(ash.ctx, { name: "sims", scopes: ["sim:run"] }).token;

  const denied = await mcpCall(base, readOnly, "run_simulation", { characterId: ash.characterId });
  assert.equal(denied.isError, true);
  assert.equal(JSON.parse(denied.content[0].text).error.code, "insufficient_scope");

  const run = conforms("run_simulation", await mcpCall(base, token, "run_simulation", { characterId: ash.characterId, encounter: "cleave", iterations: 1000 }));
  assert.equal(run.status, "queued");
  assert.equal(run.pollAfterMs, 15_000);
  assert.match(run.explanation, /gw sim install/);
  const waiting = conforms("get_simulation_status", await mcpCall(base, readOnly, "get_simulation_status", { jobId: run.jobId }));
  assert.equal(waiting.status, "queued");

  await complete(request, ash, run.jobId, { iterations: 1000 });
  const done = conforms("get_simulation_status", await mcpCall(base, readOnly, "get_simulation_status", { jobId: run.jobId }));
  assert.equal(done.status, "completed");
  assert.equal(done.result.metrics.dps.mean, 1234.5);
  assert.equal(done.result.abilities[2].itemId, 13965);
  assert.equal(done.engine.version, "v1.0.38");

  const compared = conforms("compare_builds", await mcpCall(base, token, "compare_builds", { characterId: ash.characterId,
    variants: [{ label: "Axe", changes: [{ kind: "item", slotId: 16, itemId: 19019 }] }] }));
  assert.equal(compared.jobs.length, 2);
  const cancelled = conforms("cancel_simulation", await mcpCall(base, token, "cancel_simulation", { jobId: compared.jobs[1].jobId }));
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.comparison.variants.length, 2);

  const leveling = await connect(request, BRAM, { level: 30 });
  const bramToken = createAccessToken(leveling.ctx, { name: "bram", scopes: ["sim:run"] }).token;
  const unsupported = conforms("run_simulation", await mcpCall(base, bramToken, "run_simulation", { characterId: leveling.characterId }));
  assert.equal(unsupported.status, "unsupported");
  assert.equal(unsupported.jobId, null);
  const missing = await mcpCall(base, bramToken, "get_simulation_status", { jobId: run.jobId });
  assert.equal(JSON.parse(missing.content[0].text).error.code, "not_found");

  const coverage = conforms("get_mechanics_coverage", await mcpCall(base, readOnly, "get_mechanics_coverage", {}));
  const simArea = coverage.areas.find((area) => area.area === "simulation_level_60");
  assert.equal(simArea.status, "available");
  assert.match(simArea.detail, /v1\.0\.38/);
}));

test("MCP combat tools: list_encounters, get_encounter and analyze_combat are compact, labelled and owned", () => app(async ({ request, base }) => {
  const combat = JSON.parse(fs.readFileSync(new URL("./fixtures/combat-encounter-batch.v1.json", import.meta.url), "utf8"));
  const ash = await connect(request, ASH);
  const bram = await connect(request, BRAM);
  const now = Date.now();
  withGuildDatabase((db) => {
    const insert = db.prepare(`INSERT INTO combat_encounters (character_id, encounter_key, started_at, ended_at, duration_ms, kind, outcome, tags,
      encounter_id, encounter_name, zone_instance_id, zone_name, player_level, role, dps, hps, dtps, deaths, missing_start, missing_end, player_identified,
      observed_at, received_at, updated_at, payload_schema_version, summary_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?, ?, 1, ?)`);
    combat.envelope.payload.encounters.forEach((encounter, index) => {
      const started = new Date(now - (index + 1) * 3_600_000);
      const summary = { ...encounter, startedAt: started.toISOString() };
      insert.run(ash.characterId, encounter.encounterKey, started.toISOString(), new Date(started.getTime() + encounter.durationMs).toISOString(), encounter.durationMs,
        encounter.kind, encounter.outcome, JSON.stringify(encounter.tags), encounter.encounter?.encounterId ?? null, encounter.encounter?.name ?? "",
        encounter.zone?.instanceId ?? null, encounter.zone?.name ?? "", encounter.player.level, encounter.player.role, encounter.rates.dps, encounter.rates.hps,
        encounter.rates.dtps, encounter.totals.deaths, started.toISOString(), started.toISOString(), started.toISOString(), encodeSummary(summary));
    });
  });
  const token = createAccessToken(ash.ctx, { name: "read" }).token;
  const listed = conforms("list_encounters", await mcpCall(base, token, "list_encounters", { characterId: ash.characterId, limit: 1 }));
  assert.equal(listed.items.length, 1);
  assert.ok(listed.nextCursor);
  const [boss] = combat.envelope.payload.encounters;
  assert.equal(listed.items[0].encounterKey, boss.encounterKey);
  assert.equal(listed.items[0].data.encounter, boss.encounter.name);

  const detail = conforms("get_encounter", await mcpCall(base, token, "get_encounter", { characterId: ash.characterId, encounterKey: boss.encounterKey }));
  assert.equal(detail.abilities[0].data.name, boss.abilities[0].name);
  assert.equal(detail.provenanceByField.role, "inferred");
  assert.equal(detail.provenanceByField.rates, "observed");

  const analysis = conforms("analyze_combat", await mcpCall(base, token, "analyze_combat", { characterId: ash.characterId, encounterKey: boss.encounterKey }));
  assert.equal(analysis.encounters, combat.envelope.payload.encounters.length);
  assert.equal(analysis.confidence, "low");
  assert.ok(analysis.byKind.every((entry) => Number.isInteger(entry.count)));
  assert.equal(analysis.encounter.encounterKey, boss.encounterKey);
  assert.match(analysis.notes.join(" "), /anecdotes/);

  const bramToken = createAccessToken(bram.ctx, { name: "bram" }).token;
  const foreign = await mcpCall(base, bramToken, "analyze_combat", { characterId: ash.characterId });
  assert.equal(JSON.parse(foreign.content[0].text).error.code, "not_found");
}));
