// Storage controller inputs, sampled off the request thread:
//   - filesystem free / capacity: statfs of the data directory (libuv pool)
//   - database and WAL file sizes: stat
//   - everything read from SQLite (page size, freelist pages, archive
//     backlog, ingestion rate, replica availability, protected row counts):
//     a worker thread with its own read-only connection
//     (storageControllerWorker.js), like the storage observatory
// A passive WAL checkpoint, when requested, also runs in that worker on its
// own connection: PASSIVE never waits for readers or writers and never
// truncates, so it cannot hold up ingestion or requests.
import { stat, statfs } from "node:fs/promises";
import { Worker } from "node:worker_threads";

// Bytes an unsealed series row adds to the backlog when sealed (record JSON
// gzip-compressed is smaller; this errs on the safe side).
export const UNSEALED_ROW_BYTES = 150;
export const UNSEALED_RAW_ROW_BYTES = 4096;

async function size(file) {
  try { return (await stat(file)).size; } catch { return 0; }
}

export function runStorageControllerWorker(workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./storageControllerWorker.js", import.meta.url), { workerData });
    worker.once("message", (message) => (message.ok ? resolve(message.result) : reject(new Error(message.error))));
    worker.once("error", reject);
    worker.once("exit", (code) => { if (code !== 0) reject(new Error(`storage controller worker exited with ${code}`)); });
  });
}

// Turns the worker's database figures and the file figures into the
// metrics evaluateStorageController reads. `previous` (the last sample)
// gives the journal rate.
export function deriveStorageMetrics({ fs, files, database, previous = null, now }) {
  const { backlog } = database;
  const unsealedRaw = backlog?.unsealedRows?.["ah-raw"] ?? 0;
  const unsealedSeries = (backlog?.unsealedTotal ?? 0) - unsealedRaw;
  const rawRowBytes = database.rawLastHour?.rows ? database.rawLastHour.bytes / database.rawLastHour.rows : UNSEALED_RAW_ROW_BYTES;
  const archiveBacklogBytes = (backlog?.unreplicatedBytes ?? 0) + unsealedSeries * UNSEALED_ROW_BYTES + unsealedRaw * rawRowBytes;
  let journalRowsPerHour = null;
  if (previous && Number.isFinite(previous.journalSeq) && now > previous.sampledAt && database.journalSeq >= previous.journalSeq) {
    journalRowsPerHour = ((database.journalSeq - previous.journalSeq) / (now - previous.sampledAt)) * 3600;
  }
  const rawBytesPerHour = database.rawLastHour?.bytes ?? 0;
  return {
    sampledAt: now,
    filesystemFreeBytes: fs ? fs.freeBytes : null,
    filesystemCapacityBytes: fs ? fs.capacityBytes : null,
    databaseBytes: files.databaseBytes,
    walBytes: files.walBytes,
    pageSize: database.pageSize,
    freelistPages: database.freelistPages,
    reusableBytes: database.freelistPages * database.pageSize,
    archiveBacklogBytes: Math.round(archiveBacklogBytes),
    unsealedRows: backlog?.unsealedTotal ?? 0,
    unreplicatedBytes: backlog?.unreplicatedBytes ?? 0,
    unreplicatedBatches: backlog?.unreplicatedBatches ?? 0,
    backlogCapped: Boolean(backlog?.capped),
    journalSeq: database.journalSeq,
    rawRowsPerHour: database.rawLastHour?.rows ?? 0,
    rawBytesPerHour,
    journalRowsPerHour: journalRowsPerHour === null ? null : Math.round(journalRowsPerHour),
    // Estimated bytes/hour the Auction House adds: the raw log as stored
    // plus every journaled row change at a series row's size.
    ingestionBytesPerHour: Math.round(rawBytesPerHour + (journalRowsPerHour ?? 0) * UNSEALED_ROW_BYTES),
    replicasOnline: database.replicas.online,
    replicasRequired: database.replicas.quorum,
    replicasRegistered: database.replicas.registered,
    quorumReady: database.replicas.quorumReady,
    replicaSource: database.replicas.source,
    marketBytes: database.marketBytes ?? null,
    rowCounts: database.rowCounts ?? null,
  };
}

export function createStorageMetricsSampler({ dataDir, databaseFile, statfsImpl = statfs, collect = runStorageControllerWorker, clock = () => Date.now() } = {}) {
  let previous = null;
  return async function sample({ checkpoint = false, countRows = false, measureMarket = false } = {}) {
    const now = Math.floor(clock() / 1000);
    let fs = null;
    try {
      const figures = await statfsImpl(dataDir);
      fs = { freeBytes: Number(figures.bavail) * Number(figures.bsize), capacityBytes: Number(figures.blocks) * Number(figures.bsize) };
    } catch {
      fs = null;
    }
    const files = { databaseBytes: await size(databaseFile), walBytes: await size(`${databaseFile}-wal`) };
    const database = await collect({ databaseFile, now, checkpoint, countRows, measureMarket });
    const metrics = deriveStorageMetrics({ fs, files, database, previous, now });
    if (database.checkpoint) metrics.checkpoint = database.checkpoint;
    previous = metrics;
    return metrics;
  };
}
