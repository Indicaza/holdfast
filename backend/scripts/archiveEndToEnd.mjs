#!/usr/bin/env node
// LOCAL-ONLY archive dress rehearsal (not run in CI). Starts the real
// holdfast app on a temporary data directory, seeds Auction House history,
// registers two research replicas (--replicas 1: one, as production), runs
// the real sealing loop, then real guildweaver-bridge replication passes
// (separate archive roots) from a bridge checkout, then prunes the temporary
// database and checks every deleted hourly row is in a local archive.
//
//   node scripts/archiveEndToEnd.mjs --bridge ../../gwb-archive-lifecycle [--replicas 2] [--days 3] [--items 20] [--keep]
//
// Needs Node 22+ and a bridge checkout with src/archive/replication.js
// (feat/edge-replication or later). Never touches a real database or a
// real archive: everything lives under a fresh temp directory, removed at
// the end unless --keep is given. Exit code 0 only if every check passes.
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith("--") ? args[index + 1] : fallback;
};
const bridge = option("bridge", null);
const DAYS = Number(option("days", 3));
const ITEMS = Number(option("items", 20));
const REPLICAS = option("replicas", "2") === "1" ? 1 : 2;
const KEEP = args.includes("--keep");
if (!bridge || !fs.existsSync(path.join(bridge, "src", "archive", "replication.js"))) {
  console.error("Usage: node scripts/archiveEndToEnd.mjs --bridge <guildweaver-bridge checkout> [--days 3] [--items 20] [--keep]");
  process.exit(2);
}

const directory = await mkdtemp(path.join(os.tmpdir(), "archive-e2e-"));
Object.assign(process.env, {
  NODE_ENV: "production", GUILD_DATA_DIR: directory, FRONTEND_URL: "https://holdfast.example", FRONTEND_DIST_DIR: path.join(directory, "frontend"),
  SERVE_FRONTEND: "", ARCHIVE_REQUIRED_REPLICAS: String(REPLICAS), ARCHIVE_RETENTION: "", SESSION_SECRET: randomBytes(32).toString("hex"), GUILD_OWNER_DISCORD_IDS: "e2e-commander", GUILDWEAVER_GUILD_FEATURES: "",
  DISCORD_GUILD_ID: "", DISCORD_BOT_TOKEN: "", TRUSTED_ORIGINS: "", TRUST_PROXY: "", BACKUP_OFFSITE_ENABLED: "",
});
for (const name of ["members.json", "quests.json"]) await copyFile(new URL(`../../e2e/fixtures/${name}`, import.meta.url), path.join(directory, name));
await mkdir(process.env.FRONTEND_DIST_DIR);
await writeFile(path.join(process.env.FRONTEND_DIST_DIR, "index.html"), "<!doctype html><title>archive e2e</title>");

const { initializeGuildData } = await import("../src/Data/initializeData.js");
const { closeGuildDatabase, withGuildDatabase, withGuildTransaction } = await import("../src/Data/database.js");
const { createApp } = await import("../src/app.js");
const { recordMarketSnapshotInDatabase, writeMarketIngestionControls } = await import("../src/Market/marketRepository.js");
const { pruneProtectedMarketDataInDatabase } = await import("../src/Archive/storageController.js");
const { registerReplicaInDatabase, archiveBacklogInDatabase } = await import("../src/Archive/ledger.js");
const { startArchiveSealer } = await import("../src/Archive/ledgerSealer.js");
const replication = await import(pathToFileURL(path.resolve(bridge, "src", "archive", "replication.js")).href);
const store = await import(pathToFileURL(path.resolve(bridge, "src", "archive", "store.js")).href);

const { decodeBatch, recordFromRow } = await import("../src/Archive/protocol.js");

// Every record in a local archive, from its batch files, as canonical text.
function archivedRecords(root) {
  const records = new Set();
  for (const name of fs.readdirSync(path.join(root, "v2"), { recursive: true })) {
    if (!String(name).endsWith(".json.gz")) continue;
    const batch = decodeBatch(fs.readFileSync(path.join(root, "v2", String(name))));
    for (const record of batch.records) records.add(`${batch.dataset}|${record.recordSha256}`);
  }
  return records;
}

const checks = [];
const check = (name, ok, detail = "") => { checks.push({ name, ok: Boolean(ok), detail }); };
let server;
let stopSealer = () => {};
try {
  initializeGuildData();
  writeMarketIngestionControls({ blizzard: true, addon: true }, "archive-e2e");

  // Seeded history: one API house, `ITEMS` items, a snapshot every 2 hours.
  const market = { marketKey: "api:us:house-e2e", kind: "api_house", region: "us", houseId: 9999, faction: "alliance", name: "E2E house" };
  const start = Math.floor(Date.now() / 1000) - DAYS * 86400;
  let snapshots = 0;
  for (let at = start; at < start + DAYS * 86400; at += 7200) {
    const items = Array.from({ length: ITEMS }, (_, index) => {
      const price = 100 + index * 3 + (snapshots % 7);
      return { itemKey: `i:${index + 1}`, itemId: index + 1, minUnitBuyout: price, typicalUnitBuyout: price, maxUnitBuyout: price, quantity: 3, listings: 1 };
    });
    withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, { market, sourceType: "official_api", sourceId: `e2e-${at}`, coverage: "full", scope: "api:auctions", observedAt: at, now: at, items }));
    snapshots += 1;
  }

  // Two paired research devices, granted by the site owner.
  const replicas = withGuildTransaction((db) => ["edge-a", "edge-b"].slice(0, REPLICAS).map((name) => {
    const token = "gwd_" + randomBytes(24).toString("hex");
    const deviceId = "e2e-" + name;
    db.prepare(`INSERT INTO guildweaver_devices (id, member_id, name, token_hash, created_at, last_seen_at) VALUES (?, 'e2e-commander', ?, ?, ?, ?)`)
      .run(deviceId, name, createHash("sha256").update(token).digest("hex"), new Date().toISOString(), new Date().toISOString());
    return { name, token, ...registerReplicaInDatabase(db, { deviceId, label: name, required: true, grantedBy: "e2e-commander" }) };
  }));

  // The real sealing loop, started at once and ticking quickly.
  stopSealer = startArchiveSealer({ delayMs: 0, intervalMs: 500 });
  for (let waited = 0; waited < 60_000; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const backlog = withGuildDatabase((db) => archiveBacklogInDatabase(db));
    if (backlog.unsealedTotal === 0 && backlog.backfillOpen === 0 && backlog.payloadBatches > 0) break;
  }
  const sealed = withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS batches, COALESCE(SUM(record_count), 0) AS records, COALESCE(SUM(bytes), 0) AS bytes FROM archive_batches").get());
  const stored = withGuildDatabase((db) => db.prepare("SELECT SUM(LENGTH(payload)) AS payload, SUM(LENGTH(record_index)) AS indexes FROM archive_batch_payloads").get());
  console.log(`stored: ${stored.payload} payload bytes, ${stored.indexes} index bytes`);
  check("sealed batches exist", sealed.batches > 0, `${sealed.batches} batches, ${sealed.records} records, ${sealed.bytes} bytes`);

  const app = createApp({ bridgeAdmission: true });
  server = await new Promise((resolve, reject) => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); listening.once("error", reject); });
  const holdfastUrl = `http://127.0.0.1:${server.address().port}`;

  // One real bridge pass per replica, each with its own archive root.
  for (const replica of replicas) {
    const home = path.join(directory, "bridge-" + replica.name);
    await mkdir(home, { recursive: true });
    const credentialsPath = path.join(home, "credentials.json");
    await writeFile(credentialsPath, JSON.stringify({ deviceToken: replica.token }));
    const root = path.join(home, "archive");
    const config = { holdfastUrl, credentialsPath, dataDirectory: home, archive: { enabled: true, root, reserveBytes: 0, settingsPath: path.join(home, "archive-settings.json") } };
    let report;
    // Production's bridge admission and rate limits answer bursts with 503/429
    // and Retry-After; the bridge backs off. Passes repeat until nothing is owed.
    let passes = 0;
    for (; passes < 20; passes += 1) {
      report = await replication.runReplicationPass({ config, isWowRunning: () => false, maxBatches: 256 });
      const owed = withGuildDatabase((db) => db.prepare(`SELECT COUNT(*) AS n FROM archive_batches WHERE payload_dropped_at IS NULL
        AND batch_id NOT IN (SELECT batch_id FROM archive_receipts WHERE replica_id = ?)`).get(replica.replicaId).n);
      if (report.status === "halted" || (report.status === "ok" && owed === 0)) break;
      // A pass cut short (rate limit) keeps its undelivered batches leased
      // for ten minutes, then they are offered again: skip that wait.
      if (report.status === "ok" && report.downloaded === 0) {
        withGuildTransaction((db) => db.prepare("UPDATE archive_leases SET expires_at = ? WHERE replica_id = ?").run(Math.floor(Date.now() / 1000) - 1, replica.replicaId));
      }
      const wait = report.status === "retry" ? Math.min(report.retryInMs ?? 5000, 65_000) : 1000;
      console.log(`${replica.name}: pass ${passes + 1} ${report.status}, ${owed} batches owed; next pass in ${Math.ceil(wait / 1000)} s`);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    replica.passes = passes + 1;
    const verified = await store.verifyStore(root);
    const receipts = withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_receipts WHERE replica_id = ?").get(replica.replicaId).n);
    check(`${replica.name}: pass ok`, report.status === "ok", JSON.stringify({ passes: replica.passes, status: report.status, downloaded: report.downloaded, acked: report.acked, errors: report.errors?.map((error) => error.message) }));
    check(`${replica.name}: local archive verifies`, verified.ok, `${verified.partitions} partitions, ${verified.batches} batches, ${verified.records} records, ${verified.bytes} bytes${verified.errors.length ? "; " + verified.errors.join("; ") : ""}`);
    const batches = withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_batches").get().n);
    check(`${replica.name}: one receipt per sealed batch`, receipts === batches && verified.batches === batches, `${receipts} receipts, ${verified.batches} local batches, ${batches} sealed`);
    replica.root = root;
  }
  const protection = withGuildDatabase((db) => db.prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN archive_mask & ${2 ** REPLICAS - 1} = ${2 ** REPLICAS - 1} THEN 1 ELSE 0 END) AS held FROM market_series_hourly`).get());
  check("every hourly row is held by every replica at its current revision", protection.n > 0 && protection.held === protection.n, `${protection.held}/${protection.n}`);

  // Pruning: nothing before every replica holds it (checked above), and
  // every hourly row that goes is in each replica's verified archive.
  const hourly = () => withGuildDatabase((db) => db.prepare("SELECT * FROM market_series_hourly").all());
  const rowKey = (row) => [row.market_key, row.item_key, row.source_type, row.hour].join("|");
  const before = hourly();
  const removed = withGuildTransaction((db) => pruneProtectedMarketDataInDatabase(db)).removed;
  const kept = new Set(hourly().map(rowKey));
  const gone = before.filter((row) => !kept.has(rowKey(row)));
  check("old hourly rows are pruned, recent ones kept", gone.length > 0 && kept.size > 0 && removed.hourly === gone.length, `${gone.length} pruned, ${kept.size} kept`);
  for (const replica of replicas) {
    const found = archivedRecords(replica.root);
    const missing = gone.filter((row) => !found.has(`ah-hourly|${recordFromRow("ah-hourly", row, row.archive_rev).recordSha256}`));
    check(`${replica.name}: every pruned hourly row's exact contents are in the local archive`, found.size > gone.length && missing.length === 0, `${gone.length - missing.length}/${gone.length}`);
  }
} catch (error) {
  check("run completed", false, error.stack || String(error));
} finally {
  stopSealer();
  if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  closeGuildDatabase();
  console.log("\nArchive end-to-end rehearsal" + (KEEP ? ` (kept: ${directory})` : ""));
  for (const entry of checks) console.log(`${entry.ok ? "PASS" : "FAIL"}  ${entry.name}${entry.detail ? "  — " + entry.detail : ""}`);
  if (!KEEP) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  process.exitCode = checks.length && checks.every((entry) => entry.ok) ? 0 : 1;
}
