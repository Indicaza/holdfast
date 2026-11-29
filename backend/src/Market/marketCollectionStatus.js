// Whether each Auction House source is collecting right now, and if not,
// why: paused by an administrator, by the archive hold, by storage
// protection, or on but stale (nothing new for STALE_SECONDS). Read from
// the same inputs ingestion itself decides with (marketIngestionState.js)
// and from when each market was last observed, so the website never shows
// data as live while collection is paused.

import { readPausedAuctionUploads } from "../Character/Telemetry/handlers/auctionScan.js";
import { withGuildDatabase } from "../Data/database.js";
import { blizzardAuctionConfig } from "./blizzardAuctionProvider.js";
import { ingestionDecision, INGESTION_SOURCES, marketInRollout, rolloutEmpty } from "./marketIngestionPolicy.js";
import { readMarketIngestionState } from "./marketIngestionState.js";
import { STALE_SECONDS } from "./marketModel.js";

const KIND_SOURCE = Object.freeze({ api_house: "blizzard", client_house: "addon" });
const LABELS = Object.freeze({ blizzard: "Blizzard API", addon: "In-game scans" });

function stalePart(lastObservedAt, now) {
  if (!Number.isFinite(lastObservedAt) || lastObservedAt <= 0) return { lastObservedAt: null, ageSeconds: null, stale: true, staleSince: null };
  const ageSeconds = Math.max(0, now - lastObservedAt);
  const stale = ageSeconds > STALE_SECONDS;
  return { lastObservedAt, ageSeconds, stale, staleSince: stale ? lastObservedAt + STALE_SECONDS : null };
}

// One source's state from its decision and freshness. Paused states win
// over "stale": the reason nothing is new matters most.
function sourceState(decision, { configured, rollout, freshness }) {
  if (!decision.allowed) return { state: decision.state, reason: decision.reason };
  if (!configured) return { state: "not_configured", reason: "credentials_missing" };
  if (rolloutEmpty(rollout)) return { state: "paused_by_admin", reason: "rollout_empty" };
  if (freshness.stale) return { state: "stale", reason: freshness.lastObservedAt ? "no_recent_observation" : "never_observed" };
  return { state: "collecting", reason: "enabled" };
}

export function sourceCollectionStatus(source, { state, lastObservedAt, now, configured = true }) {
  const decision = ingestionDecision(state, source);
  const rollout = state.controls?.rollout?.[source] || { markets: [], percent: 0 };
  const freshness = stalePart(lastObservedAt, now);
  return {
    source: INGESTION_SOURCES[source], control: source, label: LABELS[source],
    ...sourceState(decision, { configured, rollout, freshness }),
    ...freshness,
    rollout: { markets: rollout.markets.length, percent: rollout.percent },
    throttle: decision.allowed ? decision.throttle : null,
  };
}

// One market's collection, for the Auction House page: its source, whether
// it is collecting (including its rollout), and how stale its data is.
export function marketCollectionStatus(market, { state, now, configured }) {
  const source = KIND_SOURCE[market.kind];
  if (!source) return null;
  const status = sourceCollectionStatus(source, { state, lastObservedAt: market.lastCheckedAt, now, configured: source === "addon" || configured });
  const inRollout = marketInRollout(state.controls?.rollout?.[source], market.marketKey);
  const paused = status.state !== "collecting" && status.state !== "stale";
  return {
    source: status.source,
    state: paused ? status.state : inRollout ? status.state : "not_in_rollout",
    reason: paused ? status.reason : inRollout ? status.reason : "not_in_rollout",
    lastObservedAt: status.lastObservedAt, staleSince: status.staleSince,
  };
}

// Both sources. `state` defaults to a fresh read; `configured` to whether
// Blizzard credentials are set.
export function readMarketCollectionStatus({ now = Math.floor(Date.now() / 1000), state = readMarketIngestionState(),
  configured = blizzardAuctionConfig().configured } = {}) {
  const last = withGuildDatabase((db) => Object.fromEntries(db.prepare(`SELECT kind, MAX(COALESCE(last_checked_at, last_snapshot_at)) AS last
    FROM market_markets GROUP BY kind`).all().map((row) => [row.kind, Number(row.last) || null])));
  return {
    now,
    gate: state.gate ? { state: state.gate.state ?? null, reason: state.gate.reason ?? null, throttle: state.gate.throttle ?? null } : null,
    hold: Boolean(state.hold),
    killSwitch: Boolean(state.controls?.killSwitch),
    sources: {
      official_api: sourceCollectionStatus("blizzard", { state, lastObservedAt: last.api_house, now, configured }),
      addon_scan: { ...sourceCollectionStatus("addon", { state, lastObservedAt: last.client_house, now }), pausedUploads: readPausedAuctionUploads() },
    },
  };
}

// The public Auction House market list with each market's collection state
// and a summary per source (no administrator identity, no upload counts).
export function withMarketCollection(result, { now = Math.floor(Date.now() / 1000), state = readMarketIngestionState() } = {}) {
  const configured = blizzardAuctionConfig().configured;
  const status = readMarketCollectionStatus({ now, state, configured });
  const publicSource = ({ source, label, state: sourceState, reason, lastObservedAt, staleSince }) => ({ source, label, state: sourceState, reason, lastObservedAt, staleSince });
  return {
    ...result,
    markets: result.markets.map((market) => ({ ...market, collection: marketCollectionStatus(market, { state, now, configured }) })),
    collection: { sources: { official_api: publicSource(status.sources.official_api), addon_scan: publicSource(status.sources.addon_scan) } },
  };
}
