// Owned by feat/storage-controller. The storage controller's decision about
// Auction House ingestion, combined by callers with the administrator's
// controls (readMarketIngestionControls, including any kill switch) and the
// archive hold: ingestion runs only where all of them allow it. The gate can
// only restrict ingestion; it never enables what an administrator turned off.
//
//   readArchiveIngestionGate() → { blizzard, addon, throttle, state, reason }
//
// It is the persisted storage decision (archive_storage_controller, one
// primary-key read), written by the controller's runner. It does not
// include the administrator's controls, so a change there applies at once,
// not at the next controller tick. Before the controller has decided
// anything, or with ARCHIVE_STORAGE_CONTROLLER=off, the gate is open. A
// decision older than CONTROLLER_STALE_SECONDS (the runner stopped) no
// longer says anything about the disk: the gate is closed until the next.
// A database error is thrown: callers treat an unreadable gate as closed.
import { createHash } from "node:crypto";
import { withGuildDatabase } from "../Data/database.js";

const OPEN = (reason) => ({ blizzard: true, addon: true, throttle: 1, state: "normal", reason });

export const CONTROLLER_STALE_SECONDS = 15 * 60;

export function storageControllerEnabled(env = process.env) {
  return !["off", "false", "0"].includes(String(env.ARCHIVE_STORAGE_CONTROLLER ?? "").trim().toLowerCase());
}

export function readArchiveIngestionGateInDatabase(db, { env = process.env, now = Math.floor(Date.now() / 1000) } = {}) {
  if (!storageControllerEnabled(env)) return OPEN("controller_disabled");
  const installed = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'archive_storage_controller'").get();
  if (!installed) return OPEN("controller_not_installed");
  const row = db.prepare("SELECT state, reason, blizzard, addon, throttle, updated_at FROM archive_storage_controller WHERE id = 1").get();
  if (!row) return OPEN("controller_not_started");
  if (now - row.updated_at > CONTROLLER_STALE_SECONDS) return { blizzard: false, addon: false, throttle: 0, state: "paused", reason: "controller_stale" };
  return { blizzard: row.blizzard === 1, addon: row.addon === 1, throttle: Math.max(0, Math.min(1, Number(row.throttle))), state: row.state, reason: row.reason };
}

export function readArchiveIngestionGate(options = {}) {
  return withGuildDatabase((db) => readArchiveIngestionGateInDatabase(db, options));
}

function gateOrClosed() {
  try {
    return readArchiveIngestionGate();
  } catch {
    return { blizzard: false, addon: false, throttle: 0, state: "paused", reason: "gate_unavailable" };
  }
}

// Whether a source may ingest at all now (unreadable: no).
export function archiveGateAllows(source) {
  return gateOrClosed()[source] === true;
}

// Blizzard polling while throttled: intervals are stretched by 1/throttle
// (throttle 0.5 polls each house half as often), at most 8×.
export const MAX_POLL_STRETCH = 8;
export function archivePollingStretch() {
  const { throttle } = gateOrClosed();
  return throttle > 0 ? Math.min(MAX_POLL_STRETCH, 1 / Math.min(1, throttle)) : MAX_POLL_STRETCH;
}

// Addon uploads while throttled: a stable share `throttle` of uploads is
// admitted, chosen by the upload's idempotency key (the same upload retried
// gets the same answer); the rest are answered "paused" and retried later
// by the bridge. Without a key the share is random.
export function admissionBucket(key) {
  return createHash("sha256").update(`admit:${key}`).digest().readUInt32BE(0) % 100;
}

export function archiveGateAdmits(source, admissionKey = "") {
  const gate = gateOrClosed();
  if (gate[source] !== true) return false;
  if (!(gate.throttle < 1)) return true;
  const bucket = admissionKey ? admissionBucket(admissionKey) : Math.floor(Math.random() * 100);
  return bucket < Math.round(gate.throttle * 100);
}
