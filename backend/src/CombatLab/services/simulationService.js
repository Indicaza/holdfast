// Simulation services (docs/combat-lab/contracts.md, C3–C5; ADR-001 D5–D7).
//
// The website and MCP enqueue a gw.sim.request/1 built from the character
// read model; the member's own Guildweaver Bridge claims it, runs
// wowsims/forever on the player's computer and posts gw.sim.result/1 back.
// Holdfast never simulates and never falls back to a server run: a job no
// Bridge picks up expires with bridge_offline.
//
// Results are cached per member by (request hash, engine id, engine
// version) for 7 days. The cache is deliberately not shared between
// members: a request carries no identity, but a hit would still tell one
// player that another simulated the same gear and talents.

import { readCharacterArmoryFromReadModel } from "../../Character/ReadModel/readModelReader.js";
import { withGuildTransaction } from "../../Data/database.js";
import {
  SIM_ENGINE,
  SUPPORTED_ENGINE_VERSIONS,
  UnsupportedSimulation,
  buildSimRequest,
  canonicalJson,
  normalizeChanges,
  preflight,
  requestHash,
  simulationOptions,
  MAX_REQUEST_BYTES,
} from "../sim/requestBuilder.js";
import {
  JOBS_PER_MEMBER_PER_DAY,
  OPEN_JOBS_PER_MEMBER,
  OPEN_STATUSES,
  cancelJob,
  claimJob,
  countJobsToday,
  countOpenJobs,
  findCachedJob,
  findOpenDuplicate,
  finishJob,
  heartbeatJob,
  insertJob,
  newComparisonId,
  newSimJobId,
  readComparison,
  readJob,
  releaseDeviceClaims,
  sweepSimJobsInDatabase,
} from "../sim/simJobRepository.js";
import { validateSimResult } from "../sim/simResult.js";
import { SCOPES, ServiceError, invalidInput, limitExceeded, notFound, requireOwnedCharacter, requireScope, useDatabase, useTransaction } from "./context.js";

export const MAX_COMPARE_VARIANTS = 4;
const MAX_LABEL = 60;
const POLL_QUEUED_MS = 15_000;
const POLL_RUNNING_MS = 5_000;
const Z95 = 1.96;
const ENGINE_KEY = /^([a-z0-9][a-z0-9._-]{0,39})@(v?[0-9][0-9A-Za-z.+-]{0,39})$/;

const iso = (ms) => new Date(ms).toISOString();
const round = (value, digits = 1) => (Number.isFinite(value) ? Math.round(value * 10 ** digits) / 10 ** digits : null);

function parseJson(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function asInvalid(error) {
  if (error instanceof ServiceError || error instanceof UnsupportedSimulation) return error;
  if (error?.field) return invalidInput(error.message);
  return error;
}

// ---- Confidence, explanations and the job view ----------------------------

// The DPS mean's 95% margin as a percentage of the mean: the engine's own
// errorPct, or 1.96·stdev/√n/mean when it gave none.
function marginPct(result) {
  if (Number.isFinite(result?.errorPct)) return result.errorPct;
  const dps = result?.metrics?.dps;
  if (!dps || !(dps.mean > 0) || !(result.iterations > 1)) return null;
  return round((Z95 * dps.stdev) / Math.sqrt(result.iterations) / dps.mean * 100, 3);
}

/**
 * How far a completed simulation's numbers can be trusted: from the margin
 * of error and the number of iterations, one step lower when anything was
 * left out of the simulation (caveats).
 */
export function simulationConfidence(result, caveats = []) {
  if (!result || result.status !== "completed") return null;
  const margin = marginPct(result);
  let level = "low";
  if (margin !== null && margin <= 0.5 && result.iterations >= 1000) level = "high";
  else if (margin !== null && margin <= 2 && result.iterations >= 200) level = "medium";
  if (caveats.length && level === "high") level = "medium";
  if (caveats.some((entry) => entry.kind === "item" || entry.kind === "talent") && level === "medium") level = "low";
  return level;
}

const BRIDGE_SETUP = "Simulations run only on your own computer, never on the Guildweaver server: the Guildweaver Bridge must be running and "
  + "paired with your account, with simulation enabled and the engine installed (run `gw sim install` once). By default the Bridge also waits "
  + "while World of Warcraft is running (unless sim.runWhileWowRunning is set).";

function explanationFor(job, result) {
  switch (job.status) {
    case "queued":
      return `Waiting for your Guildweaver Bridge to pick this up; it checks for work about every 30 seconds. ${BRIDGE_SETUP} `
        + "A job nobody picks up within 10 minutes expires.";
    case "claimed":
    case "running":
      return "Your Guildweaver Bridge is running this simulation on your computer.";
    case "completed":
      return `${job.cached_from ? "Reused from an identical simulation run in the last 7 days. " : ""}Simulated on your computer by `
        + `${SIM_ENGINE.name} ${job.engine_version || ""}`.trim() + ". Numbers are averages over the iterations; errorPct is the 95% margin of error "
        + "of the DPS mean. Simulated values describe the engine's model of the build, not what was observed in play.";
    case "expired":
      return `No Guildweaver Bridge picked this simulation up within 10 minutes, so it expired (bridge_offline). ${BRIDGE_SETUP} Then run it again.`;
    case "unsupported":
      return "The engine cannot simulate this as asked, so no numbers were produced; caveats lists why.";
    case "timeout":
      return "The engine ran past its time limit on your computer. Try again with fewer iterations.";
    case "cancelled":
      return job.error_code === "cancelled_by_player" ? "Cancelled." : "The Bridge stopped this simulation before it finished.";
    case "failed":
      if (job.error_code === "lease_expired") return "The Bridge stopped reporting progress on this simulation twice (it may have closed). Run it again.";
      return `The simulation failed on your computer (${result?.error?.code || job.error_code || "unknown error"}).`;
    default:
      return "";
  }
}

function resultView(result, caveats) {
  if (!result || result.status !== "completed") return null;
  return {
    metrics: Object.fromEntries(Object.entries(result.metrics || {}).map(([name, value]) => [name, { ...value }])),
    iterations: result.iterations,
    seed: result.seed ?? null,
    errorPct: marginPct(result),
    confidence: simulationConfidence(result, caveats),
    chanceOfDeath: Number.isFinite(result.chanceOfDeath) ? result.chanceOfDeath : null,
    runtimeMs: result.runtimeMs ?? null,
    abilities: (result.abilities || []).slice(0, 15).map((entry) => ({
      spellId: entry.spellId ?? null,
      itemId: entry.itemId ?? null,
      damageShare: entry.damageShare,
      casts: entry.casts,
      data: { name: entry.name || "" },
    })),
  };
}

function jobView(job) {
  const request = parseJson(job.request_json, {});
  const result = parseJson(job.result_json, null);
  const caveats = [...parseJson(job.notes_json, []), ...(result?.unsupported || [])].slice(0, 100);
  const open = OPEN_STATUSES.includes(job.status);
  return {
    jobId: job.id,
    status: job.status,
    cached: Boolean(job.cached_from),
    characterId: job.character_id,
    comparisonId: job.comparison_id || null,
    variant: { kind: request.variant?.label === "candidate" ? "candidate" : "current", changes: request.variant?.changes || [] },
    settings: {
      encounter: request.encounter?.preset ?? null,
      buffs: request.buffs?.preset ?? null,
      iterations: request.options?.iterations ?? null,
      seed: request.options?.seed ?? null,
      spec: request.character?.spec ?? null,
      metrics: Array.isArray(request.metrics) ? request.metrics : [],
    },
    createdAt: job.created_at,
    startedAt: job.claimed_at || null,
    finishedAt: job.finished_at || null,
    pollAfterMs: open ? (job.status === "queued" ? POLL_QUEUED_MS : POLL_RUNNING_MS) : null,
    engine: { id: job.engine_id, version: job.engine_version || null },
    result: resultView(result, caveats),
    caveats,
    warnings: (result?.warnings || []).slice(0, 50),
    error: job.error_code ? { code: job.error_code, message: job.error_message || result?.error?.message || "" } : null,
    explanation: explanationFor(job, result),
    data: { label: job.label },
    provenance: "simulated",
    attribution: SIM_ENGINE.attribution,
  };
}

// What a request the server already knows to be unsupported answers: no job
// is queued, the shape is the job view's.
function unsupportedView(characterId, unsupported, { comparisonId = null, label = "current" } = {}) {
  return {
    jobId: null,
    status: "unsupported",
    cached: false,
    characterId,
    comparisonId,
    variant: { kind: "current", changes: [] },
    settings: { encounter: null, buffs: null, iterations: null, seed: null, spec: null, metrics: [] },
    createdAt: null,
    startedAt: null,
    finishedAt: null,
    pollAfterMs: null,
    engine: { id: SIM_ENGINE.id, version: null },
    result: null,
    caveats: unsupported,
    warnings: [],
    error: null,
    explanation: `Not queued: ${unsupported.map((entry) => entry.reason).join("; ")}.`,
    data: { label },
    provenance: "simulated",
    attribution: SIM_ENGINE.attribution,
  };
}

// ---- Comparisons -------------------------------------------------------------

/**
 * Each candidate's metrics against the baseline (variant 0). The 95%
 * uncertainty of a difference treats the two runs as independent:
 * 1.96·√(sd₁²/n₁ + sd₂²/n₂). The shared seed (common random numbers) makes
 * the true uncertainty smaller, so this errs on the cautious side; a
 * difference inside it is reported as no clear difference, never as better
 * or worse.
 */
export function compareResults(baseline, candidate) {
  if (!baseline || !candidate) return [];
  const out = [];
  for (const [name, base] of Object.entries(baseline.metrics || {})) {
    const other = candidate.metrics?.[name];
    if (!other) continue;
    const n1 = baseline.iterations, n2 = candidate.iterations;
    const delta = other.mean - base.mean;
    const uncertainty = n1 > 0 && n2 > 0 ? Z95 * Math.sqrt(base.stdev ** 2 / n1 + other.stdev ** 2 / n2) : null;
    out.push({
      metric: name,
      baselineMean: base.mean,
      mean: other.mean,
      delta: round(delta, 1),
      deltaPct: base.mean ? round((delta / base.mean) * 100, 2) : null,
      uncertainty95: uncertainty === null ? null : round(uncertainty, 1),
      verdict: uncertainty === null ? "unknown" : Math.abs(delta) > uncertainty ? (delta > 0 ? "higher" : "lower") : "no_clear_difference",
    });
  }
  return out;
}

function comparisonView(rows) {
  if (!rows.length) return null;
  const baseline = rows.find((row) => row.variant_index === 0) || rows[0];
  const baseResult = baseline.status === "completed" ? parseJson(baseline.result_json, null) : null;
  return {
    comparisonId: baseline.comparison_id,
    baselineJobId: baseline.id,
    complete: rows.every((row) => !OPEN_STATUSES.includes(row.status)),
    variants: rows.map((row) => {
      const result = row.status === "completed" ? parseJson(row.result_json, null) : null;
      return {
        jobId: row.id,
        status: row.status,
        baseline: row.id === baseline.id,
        deltas: row.id === baseline.id ? [] : compareResults(baseResult, result),
        data: { label: row.label },
      };
    }),
    note: "Deltas are candidate minus baseline. uncertainty95 is a 95% interval from each run's standard deviation, treating the runs as "
      + "independent (cautious: they share a seed). A difference inside it is \"no_clear_difference\": run more iterations to resolve it.",
  };
}

// ---- Enqueueing -----------------------------------------------------------------

function ownedArmory(ctx, characterId) {
  const character = useDatabase(ctx, (db) => requireOwnedCharacter(db, ctx, characterId));
  const armory = readCharacterArmoryFromReadModel(character.id, { ownerId: ctx.actor.memberId });
  if (!armory) throw new ServiceError("no_data", "this character has no synced data yet", { status: 404 });
  return { character, armory };
}

function labelOf(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") throw invalidInput("label must be text");
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_LABEL);
  return text || fallback;
}

// Builds each variant's request, then inserts every job in one
// transaction: cache hits as completed copies, the rest queued. Limits
// count only the jobs that will run the engine.
function enqueue(ctx, { characterId, options, variants, comparison, now }) {
  requireScope(ctx, SCOPES.simRun);
  let settings;
  try {
    settings = simulationOptions(options);
  } catch (error) {
    throw asInvalid(error);
  }
  const { character, armory } = ownedArmory(ctx, characterId);
  const unsupported = preflight(armory);
  if (unsupported.length) return { unsupported, characterId: character.id };

  const built = variants.map((variant, index) => {
    const caveats = [];
    let request;
    try {
      request = buildSimRequest(armory, { options: settings, changes: variant.changes, label: variant.changes.length ? "candidate" : "current", caveats });
    } catch (error) {
      throw asInvalid(error);
    }
    return { ...variant, index, request, caveats, hash: requestHash(request) };
  });

  return useTransaction(ctx, (db) => {
    const memberId = ctx.actor.memberId;
    sweepSimJobsInDatabase(db, { now, memberId, prune: false });
    const comparisonId = comparison ? newComparisonId() : null;
    const plan = built.map((entry) => ({
      ...entry,
      cached: findCachedJob(db, { memberId, requestHash: entry.hash, engineId: SIM_ENGINE.id, engineVersion: SIM_ENGINE.version, now }),
      duplicate: comparison ? null : findOpenDuplicate(db, { memberId, requestHash: entry.hash, engineId: SIM_ENGINE.id }),
    }));
    if (!comparison && plan[0].duplicate) return { jobs: [readJob(db, plan[0].duplicate.id)], comparisonId };

    const runs = plan.filter((entry) => !entry.cached).length;
    if (runs) {
      const open = countOpenJobs(db, memberId);
      if (open + runs > OPEN_JOBS_PER_MEMBER) {
        throw limitExceeded(`at most ${OPEN_JOBS_PER_MEMBER} simulations can wait or run at once (${open} open now); wait for them or cancel one`);
      }
      const today = countJobsToday(db, memberId, now);
      if (today + runs > JOBS_PER_MEMBER_PER_DAY) throw limitExceeded(`at most ${JOBS_PER_MEMBER_PER_DAY} simulations per 24 hours`);
    }

    const jobs = plan.map((entry) => {
      const id = newSimJobId(now);
      const request = { ...entry.request, jobId: id };
      const requestJson = JSON.stringify(request);
      if (Buffer.byteLength(requestJson) > MAX_REQUEST_BYTES) throw invalidInput("the simulation request is larger than 64 KB");
      const common = {
        id, memberId, characterId: character.id, label: entry.label, comparisonId, variantIndex: entry.index,
        requestJson, requestHash: entry.hash, engineId: SIM_ENGINE.id, createdAt: iso(now), notes: entry.caveats,
      };
      if (entry.cached) {
        const result = { ...parseJson(entry.cached.result_json, {}), jobId: id };
        return insertJob(db, { ...common, status: "completed", engineVersion: entry.cached.engine_version, resultJson: JSON.stringify(result),
          cachedFrom: entry.cached.id, finishedAt: entry.cached.finished_at });
      }
      return insertJob(db, { ...common, status: "queued" });
    });
    return { jobs, comparisonId };
  });
}

/**
 * Queues one simulation of one of the actor's characters (or answers from
 * the 7-day cache). Input: { characterId, encounter (or preset), buffs,
 * iterations, seed, changes?, label? }.
 */
export function runSimulation(ctx, { characterId, preset, encounter, buffs, iterations, seed, changes, label, now = Date.now() } = {}) {
  let normalized;
  try {
    normalized = normalizeChanges(changes);
  } catch (error) {
    throw asInvalid(error);
  }
  const outcome = enqueue(ctx, {
    characterId, now, comparison: false,
    options: { encounter: encounter ?? preset, buffs, iterations, seed },
    variants: [{ label: labelOf(label, normalized.length ? "candidate" : "current"), changes: normalized }],
  });
  if (outcome.unsupported) return { ...unsupportedView(outcome.characterId, outcome.unsupported), comparison: null };
  return { ...jobView(outcome.jobs[0]), comparison: null };
}

/**
 * Simulates the current build and up to four candidates with the same
 * settings and the same seed (common random numbers). Each candidate is
 * `{ label?, changes }`; the current build is always the baseline.
 */
export function compareBuilds(ctx, { characterId, variants, preset, encounter, buffs, iterations, seed, now = Date.now() } = {}) {
  if (!Array.isArray(variants) || variants.length < 1 || variants.length > MAX_COMPARE_VARIANTS) {
    throw invalidInput(`variants must list 1 to ${MAX_COMPARE_VARIANTS} candidate builds`);
  }
  let candidates;
  try {
    candidates = variants.map((variant, index) => {
      if (!variant || typeof variant !== "object" || Array.isArray(variant)) throw invalidInput(`variant ${index + 1} must be an object`);
      const changes = normalizeChanges(variant.changes);
      if (!changes.length) throw invalidInput(`variant ${index + 1} has no changes; the current build is always included as the baseline`);
      return { label: labelOf(variant.label, `candidate ${index + 1}`), changes };
    });
  } catch (error) {
    throw asInvalid(error);
  }
  const outcome = enqueue(ctx, {
    characterId, now, comparison: true,
    options: { encounter: encounter ?? preset, buffs, iterations, seed },
    variants: [{ label: "current", changes: [] }, ...candidates],
  });
  if (outcome.unsupported) {
    return { comparisonId: null, baselineJobId: null, pollAfterMs: null, jobs: [unsupportedView(outcome.characterId, outcome.unsupported)], comparison: null };
  }
  const jobs = outcome.jobs.map(jobView);
  const open = jobs.filter((job) => job.pollAfterMs !== null);
  return {
    comparisonId: outcome.comparisonId,
    baselineJobId: jobs[0].jobId,
    pollAfterMs: open.length ? Math.min(...open.map((job) => job.pollAfterMs)) : null,
    jobs,
    comparison: comparisonView(outcome.jobs),
  };
}

function ownedJob(db, ctx, jobId) {
  if (typeof jobId !== "string" || !/^sim-[0-9A-Z]{26}$/.test(jobId)) throw notFound("simulation");
  const job = readJob(db, jobId);
  if (!job || job.member_id !== ctx.actor.memberId) throw notFound("simulation");
  return job;
}

/** A job's state, its result summary and, for a comparison, the deltas. */
export function getSimulationStatus(ctx, { jobId, now = Date.now() } = {}) {
  requireScope(ctx, SCOPES.read);
  return useTransaction(ctx, (db) => {
    sweepSimJobsInDatabase(db, { now, memberId: ctx.actor.memberId, prune: false });
    const job = ownedJob(db, ctx, jobId);
    const comparison = job.comparison_id ? comparisonView(readComparison(db, ctx.actor.memberId, job.comparison_id)) : null;
    return { ...jobView(job), comparison };
  });
}

/** Cancels a job that has not finished; a finished one is left as it is. */
export function cancelSimulation(ctx, { jobId, now = Date.now() } = {}) {
  requireScope(ctx, SCOPES.simRun);
  return useTransaction(ctx, (db) => {
    const job = ownedJob(db, ctx, jobId);
    const after = OPEN_STATUSES.includes(job.status) ? cancelJob(db, { jobId: job.id, now }) : job;
    const comparison = after.comparison_id ? comparisonView(readComparison(db, ctx.actor.memberId, after.comparison_id)) : null;
    return { ...jobView(after), comparison };
  });
}

// ---- The Bridge side (device bearer auth; contracts C4) -----------------------

export class BridgeJobError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

/**
 * `engines` as the Bridge sends it: "id@version[,id@version…]". Returns a
 * Map of engine id → version, keeping only versions holdfast supports.
 */
export function parseEngineOffers(value) {
  if (typeof value !== "string" || value === "" || value.length > 400) throw new BridgeJobError(400, "engines_required", "engines=id@version is required");
  const offers = new Map();
  for (const part of value.split(",").slice(0, 8)) {
    const match = ENGINE_KEY.exec(part.trim());
    if (!match) throw new BridgeJobError(400, "invalid_engines", "engines must be id@version pairs");
    if (match[1] === SIM_ENGINE.id && SUPPORTED_ENGINE_VERSIONS.includes(match[2])) offers.set(match[1], match[2]);
  }
  return offers;
}

/** Claims the device member's oldest queued job: `{ jobId, request }`, or null. */
export function claimSimJob({ device, engines, now = Date.now() }) {
  const offers = parseEngineOffers(engines);
  return withGuildTransaction((db) => {
    releaseDeviceClaims(db, { deviceId: device.id, now });
    sweepSimJobsInDatabase(db, { now, memberId: device.memberId, prune: false });
    const job = offers.size ? claimJob(db, { memberId: device.memberId, deviceId: device.id, offers, now }) : null;
    if (!job) return null;
    return { jobId: job.id, request: { ...parseJson(job.request_json, {}), jobId: job.id } };
  });
}

// The job, if it belongs to the device's member and this device holds (or
// held) it; anything else is not found, as other members' jobs are.
function deviceJob(db, device, jobId) {
  const job = typeof jobId === "string" ? readJob(db, jobId) : null;
  if (!job || job.member_id !== device.memberId || job.device_id !== device.id) throw new BridgeJobError(404, "job_not_found");
  return job;
}

/** Extends the lease; `{ cancelled: true }` tells the Bridge to stop. */
export function heartbeatSimJob({ device, jobId, now = Date.now() }) {
  return withGuildTransaction((db) => {
    sweepSimJobsInDatabase(db, { now, memberId: device.memberId, prune: false });
    const job = deviceJob(db, device, jobId);
    if (!OPEN_STATUSES.includes(job.status)) return { cancelled: true, status: job.status, leaseExpiresAt: null };
    const after = heartbeatJob(db, { jobId: job.id, now });
    return { cancelled: false, status: after.status, leaseExpiresAt: after.lease_expires_at };
  });
}

/**
 * Stores a gw.sim.result/1 from the device that holds the job. Idempotent:
 * the same result again answers 200 with `duplicate: true`. A result for a
 * job that was cancelled, requeued or finished differently is refused (409).
 */
export function submitSimResult({ device, jobId, body, now = Date.now() }) {
  return withGuildTransaction((db) => {
    const job = deviceJob(db, device, jobId);
    let result;
    try {
      result = validateSimResult(body, job);
    } catch (error) {
      if (error?.code === "invalid_result") throw new BridgeJobError(400, "invalid_result", error.message);
      throw error;
    }
    if (!OPEN_STATUSES.includes(job.status)) {
      const stored = parseJson(job.result_json, null);
      if (stored && canonicalJson(stored) === canonicalJson(result)) return { status: job.status, duplicate: true };
      throw new BridgeJobError(409, job.status === "cancelled" ? "job_cancelled" : "job_finished", `the job is already ${job.status}`);
    }
    const after = finishJob(db, { jobId: job.id, status: result.status, result, now });
    return { status: after.status, duplicate: false };
  });
}

// ---- Housekeeping timer -----------------------------------------------------------

/** Sweeps every member's jobs once a minute (expiry, leases, pruning). */
export function startSimJobHousekeeping({ intervalMs = 60_000, log = console } = {}) {
  const run = () => {
    try {
      const counts = withGuildTransaction((db) => sweepSimJobsInDatabase(db));
      if (counts.expired || counts.failed || counts.pruned) console.log(JSON.stringify({ event: "sim_jobs_housekeeping", ...counts }));
    } catch (error) {
      log.error?.("Simulation job housekeeping failed", error);
    }
  };
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
