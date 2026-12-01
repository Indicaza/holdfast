// Which Auction House data may be ingested: the administrator's switches
// (app_meta "market_ingestion_controls"), combined with the archive hold and
// the storage controller's gate (Archive/ingestionGate.js). Pure rules; no
// database access here (marketIngestionState.js reads the inputs).
//
// Controls:
//   blizzard, addon   per-source switches (Blizzard API polling, in-game
//                     addon scans). Kept as plain booleans: the archive hold
//                     (marketArchiveHold.js) reads them as stored.
//   killSwitch        stops both sources at once, whatever else is set;
//                     lifting it restores exactly the saved switches and
//                     rollouts.
//   rollout.<source>  { markets: [market keys always included], percent:
//                     0..100 of every other market, by a stable hash }.
//
// Effective ingestion = controls AND no archive hold AND the gate. The gate
// can only restrict; nothing here ever enables what an administrator
// turned off. Every answer is decided per request or poll, so a change
// takes effect on the next one without a deploy.

import { createHash } from "node:crypto";

export const INGESTION_SOURCES = Object.freeze({ blizzard: "official_api", addon: "addon_scan" });
export const MAX_ROLLOUT_MARKETS = 200;
// Market keys (marketModel.js apiMarketKey / clientMarketKey) per source.
const MARKET_KEYS = Object.freeze({
  blizzard: /^api:(us|eu|kr|tw):(ruleset-\d{1,9}:)?house-\d{1,9}$/,
  addon: /^game:(us|eu|kr|tw):[a-z0-9]+(-[a-z0-9]+)*:(alliance|horde|neutral)$/,
});
const CONTROL_KEYS = new Set(["blizzard", "addon", "killSwitch", "rollout"]);
const ROLLOUT_KEYS = new Set(["markets", "percent"]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value, max = 160) {
  return String(value ?? "").trim().slice(0, max);
}

function validPercent(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 100;
}

// A rollout as stored. Missing (saved before rollouts existed): every
// market for a source that was on, as the plain switch meant; no market for
// one that was off, so turning it on starts with the markets chosen then.
// Present but unreadable: no market.
function normalizeRollout(source, value, fallback) {
  if (value === undefined) return { ...fallback, markets: [...fallback.markets] };
  if (!isObject(value) || !Array.isArray(value.markets) || !validPercent(value.percent)) return { markets: [], percent: 0 };
  const markets = [...new Set(value.markets.filter((key) => typeof key === "string" && MARKET_KEYS[source].test(key)))].sort().slice(0, MAX_ROLLOUT_MARKETS);
  return { markets, percent: value.percent };
}

// The controls from the stored value. `exists`: a row was saved; `initial`:
// the defaults when none was (development: everything on; production:
// everything off and no market in any rollout).
export function normalizeIngestionControls(stored, { exists = true, initial = false, updatedAt = null } = {}) {
  const value = isObject(stored) ? stored : {};
  const fallback = (source) => ({ markets: [], percent: (exists ? value[source] === true : initial) ? 100 : 0 });
  const rollout = isObject(value.rollout) ? value.rollout : value.rollout === undefined ? {} : null;
  return {
    blizzard: value.blizzard === true || (!exists && initial),
    addon: value.addon === true || (!exists && initial),
    killSwitch: value.killSwitch === true,
    rollout: {
      blizzard: rollout ? normalizeRollout("blizzard", rollout.blizzard, fallback("blizzard")) : { markets: [], percent: 0 },
      addon: rollout ? normalizeRollout("addon", rollout.addon, fallback("addon")) : { markets: [], percent: 0 },
    },
    updatedAt: updatedAt || null,
    updatedBy: text(value.updatedBy) || null,
  };
}

function rolloutInput(source, value, current) {
  if (value === undefined) return current;
  if (!isObject(value) || Object.keys(value).some((key) => !ROLLOUT_KEYS.has(key))) return null;
  let markets = current.markets;
  if (value.markets !== undefined) {
    if (!Array.isArray(value.markets) || value.markets.length > MAX_ROLLOUT_MARKETS
        || !value.markets.every((key) => typeof key === "string" && MARKET_KEYS[source].test(key))) return null;
    markets = [...new Set(value.markets)].sort();
  }
  if (value.percent !== undefined && !validPercent(value.percent)) return null;
  return { markets, percent: value.percent ?? current.percent };
}

// An administrator's change, checked against the current controls. Both
// sources are always given (as before); the kill switch and each rollout
// part keep their saved value when left out. Anything else: null.
export function validateIngestionControlsInput(input, current) {
  if (!isObject(input) || Object.keys(input).some((key) => !CONTROL_KEYS.has(key))
      || typeof input.blizzard !== "boolean" || typeof input.addon !== "boolean") return null;
  if (input.killSwitch !== undefined && typeof input.killSwitch !== "boolean") return null;
  if (input.rollout !== undefined && (!isObject(input.rollout) || Object.keys(input.rollout).some((key) => !(key in INGESTION_SOURCES)))) return null;
  const blizzard = rolloutInput("blizzard", input.rollout?.blizzard, current.rollout.blizzard);
  const addon = rolloutInput("addon", input.rollout?.addon, current.rollout.addon);
  if (!blizzard || !addon) return null;
  return { blizzard: input.blizzard, addon: input.addon, killSwitch: input.killSwitch ?? current.killSwitch, rollout: { blizzard, addon } };
}

function bucket(value) {
  return Number.parseInt(createHash("sha256").update(`gw-ingestion-rollout:${value}`).digest("hex").slice(0, 8), 16) % 100;
}

function admissionShare(key) {
  return createHash("sha256").update(`admit:${key}`).digest().readUInt32BE(0) % 100;
}

// 0..99, the same for a market forever: raising the percentage only adds markets.
export function rolloutBucket(marketKey) {
  return bucket(String(marketKey));
}

export function marketInRollout(rollout, marketKey) {
  if (!rollout || !marketKey) return false;
  return rollout.markets.includes(marketKey) || rolloutBucket(marketKey) < rollout.percent;
}

export function rolloutEmpty(rollout) {
  return !rollout || (rollout.percent === 0 && rollout.markets.length === 0);
}

function paused(state, reason) {
  return { allowed: false, state, reason };
}

// Whether one source may ingest now: for one market (`marketKey`; null when
// it cannot be told, undefined to ask about the source as a whole) and one
// upload (`admissionKey`, which decides a throttled share stably). States:
//   collecting              allowed
//   paused_by_admin         kill switch or the source's switch
//   paused_by_archive_hold  an archive hold is in place
//   paused_by_storage       the storage controller's gate (paused, throttled
//                           out, or no answer)
//   not_in_rollout          this market is not in the source's rollout
export function ingestionDecision({ controls, hold, gate }, source, { marketKey, admissionKey } = {}) {
  if (!(source in INGESTION_SOURCES)) throw new Error(`Unknown ingestion source ${source}`);
  if (!controls || controls.killSwitch) return paused("paused_by_admin", "kill_switch");
  if (controls[source] !== true) return paused("paused_by_admin", "source_disabled");
  if (hold) return paused("paused_by_archive_hold", "archive_hold");
  if (!isObject(gate)) return paused("paused_by_storage", "gate_unavailable");
  if (gate[source] !== true) return paused("paused_by_storage", text(gate.reason, 80) || "storage_gate");
  if (marketKey !== undefined && !marketInRollout(controls.rollout[source], marketKey)) return paused("not_in_rollout", "not_in_rollout");
  const throttle = Number.isFinite(Number(gate.throttle)) ? Math.max(0, Math.min(1, Number(gate.throttle))) : 1;
  // The same stable share as the storage gate's own (Archive/ingestionGate.js
  // admissionBucket), so one upload gets one answer wherever it is asked.
  if (admissionKey !== undefined && throttle < 1 && admissionShare(admissionKey) >= Math.round(throttle * 100)) {
    return paused("paused_by_storage", "storage_throttled");
  }
  return { allowed: true, state: "collecting", reason: "enabled", throttle };
}
