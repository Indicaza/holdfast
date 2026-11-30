import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

// PRAGMA quick_check for a pre-migration snapshot (startupBackup.js), in a
// worker thread: it reads the whole file, which takes minutes in production.
const db = new DatabaseSync(workerData.file, { readOnly: true });
let integrity;
try {
  integrity = db.prepare("PRAGMA quick_check").get()?.quick_check;
} finally {
  db.close();
}
parentPort.postMessage({ integrity });
