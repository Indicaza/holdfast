// The sealing loop: turns journaled changes into immutable batches in the
// background, one batch per short transaction with the event loop free in
// between, so ingestion and requests are never held up for long. Started
// by index.js after migrations, like the other background services; tests
// call runArchiveSealerTick directly.
//
// Nothing is sealed while no replica is registered: unsealed rows cost only
// their partial-index entries, sealed payloads cost disk until replicated.
// For the same reason sealing waits while maxHeldBytes of payloads are
// stored (a replica that is off or behind, or the first backfill): the rows
// stay pending, and sealing goes on as payloads are replicated and dropped.
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { withGuildDatabase, withGuildTransaction } from "../Data/database.js";
import { dropReplicatedPayloadsInDatabase, heldPayloadBytesInDatabase, sealArchiveStepInDatabase } from "./ledger.js";

export const SEALER_DEFAULTS = Object.freeze({
  delayMs: 90_000,
  intervalMs: 30_000,
  batchesPerTick: 8,
  // Smaller than the protocol's 4 MiB, so one batch's encoding and gzip
  // stay short on the request thread.
  maxBatchBytes: 512 * 1024,
  dropPerTick: 50,
  maxHeldBytes: 256 * 1024 * 1024,
});

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function archiveSealerEnabled(env = process.env) {
  return !["off", "false", "0"].includes(String(env.ARCHIVE_SEALER ?? "").trim().toLowerCase());
}

function replicasRegistered() {
  return withGuildDatabase((db) => Boolean(db.prepare("SELECT 1 FROM archive_replicas WHERE revoked_at IS NULL LIMIT 1").get()));
}

export async function runArchiveSealerTick({ now = nowSeconds, batchesPerTick = SEALER_DEFAULTS.batchesPerTick, maxBatchBytes = SEALER_DEFAULTS.maxBatchBytes,
  dropPerTick = SEALER_DEFAULTS.dropPerTick, maxHeldBytes = SEALER_DEFAULTS.maxHeldBytes, requireReplicas = true, stopped = () => false } = {}) {
  const result = { sealed: 0, records: 0, bytes: 0, dropped: 0, droppedBytes: 0, more: false, skipped: null };
  if (requireReplicas && !replicasRegistered()) return { ...result, skipped: "no_replicas" };
  let held = withGuildDatabase(heldPayloadBytesInDatabase);
  for (let index = 0; index < batchesPerTick && !stopped(); index += 1) {
    if (held >= maxHeldBytes) {
      result.more = false;
      result.skipped = "held_payloads";
      break;
    }
    const step = withGuildTransaction((db) => sealArchiveStepInDatabase(db, { now: now(), maxBatches: 1, maxBatchBytes }));
    for (const header of step.sealed) {
      result.sealed += 1;
      result.records += header.recordCount;
      result.bytes += header.bytes;
      held += header.bytes;
    }
    result.more = step.more;
    if (!step.more) break;
    await yieldToEventLoop();
  }
  if (!stopped()) {
    const dropped = withGuildTransaction((db) => dropReplicatedPayloadsInDatabase(db, { now: now(), limit: dropPerTick }));
    result.dropped = dropped.dropped;
    result.droppedBytes = dropped.bytes;
  }
  return result;
}

export function startArchiveSealer(options = {}) {
  const config = { ...SEALER_DEFAULTS, ...options };
  const enabled = options.enabled || (() => archiveSealerEnabled());
  let stopped = false;
  let timer = null;
  let running = false;
  const schedule = (delay) => {
    if (stopped) return;
    timer = setTimeout(tick, delay);
    timer.unref?.();
  };
  async function tick() {
    if (stopped || running) return;
    running = true;
    let more = false;
    try {
      if (enabled()) {
        const result = await runArchiveSealerTick({ ...config, stopped: () => stopped });
        more = result.more;
        if (result.sealed || result.dropped) console.log(JSON.stringify({ event: "archive_sealer", ...result }));
      }
    } catch (error) {
      console.error("Archive sealing failed", error);
    } finally {
      running = false;
      // A backlog is worked down faster, still with the event loop free.
      schedule(more ? Math.min(1000, config.intervalMs) : config.intervalMs);
    }
  }
  schedule(config.delayMs);
  return () => { stopped = true; clearTimeout(timer); };
}
