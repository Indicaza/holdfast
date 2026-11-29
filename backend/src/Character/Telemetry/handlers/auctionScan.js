import { recordAuctionScanInDatabase, validAuctionScan } from "../../../Market/auctionScanTelemetry.js";
import { marketIngestionDecision } from "../../../Market/marketIngestionState.js";
import { clientMarketKey } from "../../../Market/marketModel.js";

// auction_scan: auction house listings the player's client showed (asking
// prices and listed quantities; never sales). Feeds the shared market data;
// the contributing account is never stored in it.
export const auctionScanTelemetryHandler = {
  eventType: "auction_scan",
  validate(record) {
    return validAuctionScan(record) ? { ok: true } : { ok: false, error: "invalid_auction_scan" };
  },
  canonicalize({ envelope }) {
    return envelope.payload;
  },
  recordEvent: recordAuctionScanInDatabase,
};

// How long a paused answer asks the uploader to wait. The bridge treats the
// 423 as "held until the content changes" and retries it on its periodic
// reconcile pass (15 minutes by default) whatever this says.
export const AUCTION_PAUSED_RETRY_SECONDS = 900;
const MAX_REASONS = 16;
const pausedUploads = { count: 0, lastAt: null, byReason: {} };

// Whether an auction_scan upload may be ingested, decided before anything
// is persisted: the administrator's switches and rollout for this scan's
// market, the archive hold and the storage gate (marketIngestionPolicy.js).
// A scan whose market cannot be told is left to validation (400).
export function auctionScanAdmission(body, { admissionKey, now = Date.now() } = {}) {
  const envelope = body?.envelope;
  const marketKey = clientMarketKey({ region: envelope?.region, realm: envelope?.realm, faction: envelope?.payload?.market?.faction }) || undefined;
  const decision = marketIngestionDecision("addon", { marketKey, admissionKey });
  if (!decision.allowed) {
    pausedUploads.count += 1;
    pausedUploads.lastAt = Math.floor(now / 1000);
    if (pausedUploads.byReason[decision.reason] !== undefined || Object.keys(pausedUploads.byReason).length < MAX_REASONS) {
      pausedUploads.byReason[decision.reason] = (pausedUploads.byReason[decision.reason] || 0) + 1;
    }
  }
  return { ...decision, marketKey: marketKey ?? null };
}

// Uploads answered "paused" since this server started (for the console:
// clients still sending while paused).
export function readPausedAuctionUploads() {
  return { count: pausedUploads.count, lastAt: pausedUploads.lastAt, byReason: { ...pausedUploads.byReason } };
}
