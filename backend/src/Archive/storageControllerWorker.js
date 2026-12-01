// The storage controller's database figures, in a worker thread with its
// own read-only connection (storageControllerMetrics.js), so none of it
// runs on the request thread. With `checkpoint`, a PASSIVE WAL checkpoint
// on a separate read-write connection (never TRUNCATE or RESTART: PASSIVE
// copies what it can without waiting for any reader or writer).
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

import { collectStorageControllerFigures, passiveCheckpoint } from "./storageControllerFigures.js";

try {
  const { databaseFile, now, checkpoint, countRows, measureMarket } = workerData;
  let checkpointResult = null;
  if (checkpoint) {
    const rw = new DatabaseSync(databaseFile);
    try { checkpointResult = passiveCheckpoint(rw); } finally { rw.close(); }
  }
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 1000");
    parentPort.postMessage({ ok: true, result: { ...collectStorageControllerFigures(db, { now, countRows, measureMarket }), checkpoint: checkpointResult } });
  } finally {
    db.close();
  }
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error.code || error.message).slice(0, 200) });
}
