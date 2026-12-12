// Strict validation of gw.sim.result/1 (docs/combat-lab/contracts.md, C3) as
// the Bridge posts it (guildweaver-bridge src/sim/wowsimsAdapter.js
// baseResult/mapResult). Anything outside the contract is refused with a
// reason, never stored half-understood. The stored copy is normalised and
// bounded: rounded numbers, at most 15 abilities, 50 warnings and 100
// unsupported entries, so a finished job stays a few KB.

import { RESULT_SCHEMA } from "./requestBuilder.js";

export const RESULT_STATUSES = Object.freeze(["completed", "failed", "unsupported", "cancelled", "timeout"]);
export const METRIC_NAMES = Object.freeze(["dps", "threat", "dtps", "tmi"]);
export const UNSUPPORTED_KINDS = Object.freeze(["item", "enchant", "talent", "level", "spec", "rotation", "encounter"]);
export const MAX_RESULT_BYTES = 256 * 1024;

const TOP_LEVEL = new Set(["schema", "jobId", "status", "engine", "metrics", "abilities", "iterations", "seed", "errorPct", "runtimeMs",
  "warnings", "unsupported", "error", "provenance", "chanceOfDeath"]);
const ENGINE_VERSION = /^v?\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const MAX_ABILITIES = 15;
const MAX_WARNINGS = 50;
const MAX_UNSUPPORTED = 100;
const MAX_METRIC = 1e9;

class ResultError extends Error {
  constructor(message) {
    super(message);
    this.code = "invalid_result";
  }
}

const fail = (message) => { throw new ResultError(message); };
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const finite = (value, field, { min = -MAX_METRIC, max = MAX_METRIC } = {}) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) fail(`${field} must be a number from ${min} to ${max}`);
  return value;
};
const integer = (value, field, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`${field} must be a whole number from ${min} to ${max}`);
  return value;
};
const string = (value, field, max) => {
  if (typeof value !== "string" || value.length > max) fail(`${field} must be text of at most ${max} characters`);
  return value;
};
const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;

function onlyKeys(value, allowed, field) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${field} has an unexpected field ${JSON.stringify(key).slice(0, 40)}`);
}

function metric(value, field) {
  if (!isObject(value)) fail(`${field} must be an object`);
  onlyKeys(value, ["mean", "stdev", "min", "max"], field);
  const out = {
    mean: round(finite(value.mean, `${field}.mean`), 1),
    stdev: round(finite(value.stdev, `${field}.stdev`, { min: 0 }), 1),
    min: round(finite(value.min, `${field}.min`), 1),
    max: round(finite(value.max, `${field}.max`), 1),
  };
  if (out.min > out.max) fail(`${field}.min is above ${field}.max`);
  return out;
}

function ability(value, index) {
  const field = `abilities[${index}]`;
  if (!isObject(value)) fail(`${field} must be an object`);
  onlyKeys(value, ["spellId", "itemId", "name", "damageShare", "casts"], field);
  const out = {
    spellId: value.spellId === null ? null : integer(value.spellId, `${field}.spellId`, { max: 100_000_000 }),
    name: string(value.name ?? "", `${field}.name`, 120),
    damageShare: round(finite(value.damageShare, `${field}.damageShare`, { min: 0, max: 1 }), 4),
    casts: round(finite(value.casts, `${field}.casts`, { min: 0, max: 1e6 }), 1),
  };
  if (value.itemId !== undefined) out.itemId = integer(value.itemId, `${field}.itemId`, { max: 100_000_000 });
  return out;
}

function unsupportedEntry(value, index) {
  const field = `unsupported[${index}]`;
  if (!isObject(value)) fail(`${field} must be an object`);
  onlyKeys(value, ["kind", "id", "reason"], field);
  if (!UNSUPPORTED_KINDS.includes(value.kind)) fail(`${field}.kind must be one of ${UNSUPPORTED_KINDS.join(", ")}`);
  return { kind: value.kind, id: string(value.id, `${field}.id`, 80), reason: string(value.reason, `${field}.reason`, 300) };
}

/**
 * Validates a posted result for `job` ({ id, engine_id }). Returns the
 * normalised result, or throws an error with code "invalid_result" and a
 * message saying what was wrong.
 */
export function validateSimResult(body, job) {
  if (!isObject(body)) fail("the result must be a JSON object");
  for (const key of Object.keys(body)) if (!TOP_LEVEL.has(key)) fail(`unexpected field ${JSON.stringify(key).slice(0, 40)}`);
  if (body.schema !== RESULT_SCHEMA) fail(`schema must be ${RESULT_SCHEMA}`);
  if (body.jobId !== job.id) fail("jobId does not match the job");
  if (!RESULT_STATUSES.includes(body.status)) fail(`status must be one of ${RESULT_STATUSES.join(", ")}`);
  if (body.provenance !== "simulated") fail("provenance must be simulated");

  if (!isObject(body.engine)) fail("engine must be an object");
  onlyKeys(body.engine, ["id", "version", "apiVersion"], "engine");
  if (body.engine.id !== job.engine_id) fail(`engine.id must be ${job.engine_id}`);
  if (typeof body.engine.version !== "string" || !ENGINE_VERSION.test(body.engine.version)) fail("engine.version must be a release version such as v1.0.38");
  const engine = { id: body.engine.id, version: body.engine.version };
  if (body.engine.apiVersion !== undefined && body.engine.apiVersion !== null) engine.apiVersion = integer(body.engine.apiVersion, "engine.apiVersion", { max: 10_000 });

  if (!isObject(body.metrics)) fail("metrics must be an object");
  const metrics = {};
  for (const [name, value] of Object.entries(body.metrics)) {
    if (!METRIC_NAMES.includes(name)) fail(`metrics.${name.slice(0, 20)} is not a known metric`);
    metrics[name] = metric(value, `metrics.${name}`);
  }
  if (!Array.isArray(body.abilities) || body.abilities.length > MAX_ABILITIES) fail(`abilities must be a list of at most ${MAX_ABILITIES}`);
  if (!Array.isArray(body.warnings) || body.warnings.length > MAX_WARNINGS) fail(`warnings must be a list of at most ${MAX_WARNINGS}`);
  if (!Array.isArray(body.unsupported) || body.unsupported.length > MAX_UNSUPPORTED) fail(`unsupported must be a list of at most ${MAX_UNSUPPORTED}`);

  const iterations = integer(body.iterations, "iterations", { max: 1_000_000 });
  const seed = body.seed === null ? null : integer(body.seed, "seed", { max: Number.MAX_SAFE_INTEGER });
  const errorPct = body.errorPct === null ? null : round(finite(body.errorPct, "errorPct", { min: 0, max: 1000 }), 3);
  const runtimeMs = Math.round(finite(body.runtimeMs, "runtimeMs", { min: 0, max: 86_400_000 }));

  let error = null;
  if (body.error !== null) {
    if (!isObject(body.error)) fail("error must be null or an object");
    onlyKeys(body.error, ["code", "message"], "error");
    error = { code: string(body.error.code, "error.code", 64), message: string(body.error.message, "error.message", 500) };
  }

  const result = {
    schema: RESULT_SCHEMA,
    jobId: body.jobId,
    status: body.status,
    engine,
    metrics,
    abilities: body.abilities.map(ability),
    iterations,
    seed,
    errorPct,
    runtimeMs,
    warnings: body.warnings.map((warning, index) => string(warning, `warnings[${index}]`, 500)),
    unsupported: body.unsupported.map(unsupportedEntry),
    error,
    provenance: "simulated",
  };
  if (body.chanceOfDeath !== undefined) result.chanceOfDeath = round(finite(body.chanceOfDeath, "chanceOfDeath", { min: 0, max: 1 }), 4);

  if (result.status === "completed") {
    if (!result.metrics.dps) fail("a completed result needs metrics.dps");
    if (result.iterations < 1) fail("a completed result needs iterations");
  } else if (Object.keys(result.metrics).length) {
    fail(`a ${result.status} result carries no metrics`);
  }
  if (result.status === "unsupported" && !result.unsupported.length) fail("an unsupported result lists what is unsupported");
  if (result.status === "failed" && !result.error) fail("a failed result needs an error");
  return result;
}
