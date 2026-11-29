// gw-archive/2 scheduler routes: POST /v2/heartbeat, POST /v2/leases, and the
// hooks the ledger routes call (lease check, lease release, status).
import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { setSession } from "../src/Auth/session.js";
import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { recordMarketSnapshotInDatabase } from "../src/Market/marketRepository.js";
import { LIMITS, PROTOCOL, decodeBatch, isBatchId } from "../src/Archive/protocol.js";
import { createArchiveV2Router } from "../src/Archive/routes/index.js";
import { registerReplicaInDatabase, revokeReplicaInDatabase, sealArchiveBatchesInDatabase } from "../src/Archive/ledger.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

const T = 1794300000;
const API = { marketKey: "api:us:house-113", kind: "api_house", region: "us", houseId: 113, faction: "alliance", name: "API" };
const item = (itemId, price) => ({ itemKey: `i:${itemId}`, itemId, minUnitBuyout: price, typicalUnitBuyout: price, maxUnitBuyout: price, quantity: 2, listings: 1 });
const snapshot = (at, price) => withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, {
  market: API, sourceType: "official_api", sourceId: `api-${at}`, coverage: "full", scope: "api:auctions", observedAt: at, now: at, items: [item(1, price), item(2, price * 2)],
}));

// The v2 router with a simulated clock; the device comes from a test header.
async function withV2(run) {
  let clock = T;
  const app = express();
  app.use(express.json());
  app.use("/v2", createArchiveV2Router({
    requireGuildweaverDevice: (req, res, next) => {
      const id = req.get("X-Test-Device");
      if (!id) return res.status(401).json({ error: "device_required" });
      req.guildweaverDevice = { id, memberId: "e2e-commander" };
      return next();
    },
    noStore: (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); },
    now: () => clock,
    random: () => 0.5,
  }));
  const server = await new Promise((resolve) => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); });
  const base = `http://127.0.0.1:${server.address().port}/v2`;
  const call = async (device, route, body) => {
    const response = await fetch(base + route, { method: body === undefined ? "GET" : "POST", headers: { "X-Test-Device": device, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const bytes = Buffer.from(await response.arrayBuffer());
    let json = null;
    try { json = JSON.parse(bytes.toString("utf8")); } catch { /* gzip */ }
    return { status: response.status, headers: response.headers, json, bytes };
  };
  try {
    await run({ call, tick: (seconds) => { clock += seconds; return clock; }, at: () => clock });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function replicas(ids) {
  return withGuildTransaction((db) => ids.map((id) => {
    db.prepare(`INSERT INTO guildweaver_devices (id, member_id, name, token_hash, created_at, last_seen_at) VALUES (?, 'e2e-commander', ?, ?, '2026-11-01', '2026-11-01')`)
      .run(id, id, "hash-" + id);
    return registerReplicaInDatabase(db, { deviceId: id, label: id, required: true, grantedBy: "e2e-commander", now: T });
  }));
}

const heartbeat = (extra = {}) => ({ protocol: PROTOCOL, bridgeVersion: "1.2.3", freeBytes: 1e12, archiveBytes: 0, ...extra });

test("heartbeat and leases: validation, shapes, lease-backed downloads, ack releases the lease, status shows availability", () => withHttpApp(async () => {
  const [a] = replicas(["dev-a", "dev-b"]);
  snapshot(T - 3600, 100);
  snapshot(T, 101);
  withGuildTransaction((db) => sealArchiveBatchesInDatabase(db, { now: T, maxBatches: 50 }));
  await withV2(async ({ call, tick, at }) => {
    assert.equal((await call("", "/heartbeat", heartbeat())).status, 401);
    assert.deepEqual([(await call("dev-none", "/heartbeat", heartbeat())).status, (await call("dev-none", "/heartbeat", heartbeat())).json.error], [403, "replica_not_authorized"]);
    assert.equal((await call("dev-a", "/heartbeat", heartbeat({ protocol: "gw-archive/1" }))).status, 426);
    assert.equal((await call("dev-a", "/heartbeat", {})).status, 400);
    assert.equal((await call("dev-a", "/heartbeat", heartbeat({ freeBytes: -1 }))).status, 400);
    assert.equal((await call("dev-a", "/heartbeat", heartbeat({ archiveBytes: "lots" }))).status, 400);

    const beat = await call("dev-a", "/heartbeat", heartbeat());
    assert.equal(beat.status, 200);
    assert.equal(beat.headers.get("cache-control"), "no-store");
    assert.deepEqual(beat.json, { replicaId: a.replicaId, serverTime: at(), pollAfterSeconds: LIMITS.heartbeatSeconds, leaseSeconds: LIMITS.leaseSeconds });

    for (const max of [0, LIMITS.maxLeasesPerRequest + 1, 1.5, "4"]) assert.equal((await call("dev-a", "/leases", { max })).status, 400, String(max));
    const granted = await call("dev-a", "/leases", { max: 2 });
    assert.equal(granted.status, 200);
    assert.equal(granted.json.leases.length, 2);
    assert.ok(Number.isInteger(granted.json.pollAfterSeconds) && granted.json.pollAfterSeconds > 0);
    for (const l of granted.json.leases) {
      assert.ok(typeof l.leaseId === "string" && l.leaseId.length <= 128);
      assert.ok(isBatchId(l.batchId));
      assert.equal(l.prevBatchId === null, l.sequence === 1);
      assert.ok(l.bytes >= 1 && l.bytes <= LIMITS.maxBatchCompressedBytes);
    }
    const [first] = granted.json.leases;
    const download = await call("dev-a", "/batches/" + first.batchId);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get("x-archive-access"), "lease");
    decodeBatch(download.bytes, first);

    const status = await call("dev-a", "/status");
    assert.equal(status.status, 200);
    assert.equal(status.json.availability.online, true);
    assert.equal(status.json.scheduler.liveLeases, 2);
    assert.ok("outstandingBatches" in status.json, "ledger fields are kept");

    tick(5);
    const acked = await call("dev-a", "/acks", { acks: [{ batchId: first.batchId, leaseId: first.leaseId, sha256: first.sha256, recordCount: first.recordCount }] });
    assert.deepEqual(acked.json.receipts.map((r) => r.status), ["recorded"]);
    assert.equal((await call("dev-a", "/status")).json.scheduler.liveLeases, 1, "the ack released the lease");
    assert.equal((await call("dev-a", "/batches/" + first.batchId)).headers.get("x-archive-access"), "receipt");
    // A repeated ack (lost response) is a duplicate and releases nothing else.
    const again = await call("dev-a", "/acks", { acks: [{ batchId: first.batchId, leaseId: first.leaseId, sha256: first.sha256, recordCount: first.recordCount }] });
    assert.deepEqual(again.json.receipts.map((r) => r.status), ["duplicate"]);
    assert.equal((await call("dev-a", "/status")).json.scheduler.liveLeases, 1);

    // Interrupted: the other lease expires while A is still polling.
    tick(60);
    await call("dev-a", "/heartbeat", heartbeat());
    tick(granted.json.leases[1].expiresAt + 1 - at());
    const backedOff = await call("dev-a", "/leases", { max: 4 });
    assert.deepEqual(backedOff.json.leases, []);
    assert.ok(Number(backedOff.headers.get("retry-after")) >= 1);
    tick(backedOff.json.pollAfterSeconds);
    const retried = await call("dev-a", "/leases", { max: 4 });
    assert.ok(retried.json.leases.some((l) => l.batchId === granted.json.leases[1].batchId), "the unfinished batch is offered again");
  });
}));

test("revoked replica: heartbeat and leases answer 403 and its leases are dropped", () => withHttpApp(async () => {
  const [a] = replicas(["dev-a"]);
  snapshot(T, 100);
  withGuildTransaction((db) => sealArchiveBatchesInDatabase(db, { now: T, maxBatches: 50 }));
  await withV2(async ({ call }) => {
    await call("dev-a", "/heartbeat", heartbeat());
    assert.ok((await call("dev-a", "/leases", {})).json.leases.length > 0);
    withGuildTransaction((db) => revokeReplicaInDatabase(db, a.replicaId, { now: T + 1 }));
    const leases = await call("dev-a", "/leases", {});
    assert.deepEqual([leases.status, leases.json.error], [403, "replica_revoked"]);
    assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_leases WHERE replica_id = ?").get(a.replicaId).n), 0);
    assert.deepEqual([(await call("dev-a", "/heartbeat", heartbeat())).status], [403]);
  });
}));

function cookieFor(user) {
  let header;
  setSession({ append(_name, value) { header = value; } }, { user, permissions: [], homeServer: false, verifiedAt: Date.now() });
  return header.split(";", 1)[0];
}

test("the production app mounts the scheduler routes under /api/bridge/archive/v2", () => withHttpApp(async ({ request }) => {
  const user = { id: "researcher-1", username: "researcher" };
  const cookie = cookieFor(user);
  await request("/api/me", { rawCookie: cookie });
  const started = await request("/api/bridge/pairing/start", { method: "POST", body: { deviceName: "Lab PC" } });
  await request("/api/bridge/pairing/approve", { method: "POST", rawCookie: cookie, body: { userCode: started.json.userCode } });
  const exchanged = await request("/api/bridge/pairing/token", { method: "POST", body: { deviceCode: started.json.deviceCode } });
  const headers = { Authorization: `Bearer ${exchanged.json.deviceToken}` };
  const v2 = "/api/bridge/archive/v2";
  assert.equal((await request(v2 + "/heartbeat", { method: "POST", headers, body: heartbeat() })).status, 403);
  const granted = await request(`/api/admin/guildweaver/archive/replicas/${exchanged.json.deviceId}`, { persona: "owner", method: "PUT", body: { required: true } });
  assert.equal(granted.status, 200, granted.text);
  const beat = await request(v2 + "/heartbeat", { method: "POST", headers, body: heartbeat() });
  assert.equal(beat.status, 200, beat.text);
  assert.equal(beat.json.replicaId, granted.json.replica.replicaId);
  const leases = await request(v2 + "/leases", { method: "POST", headers, body: { max: 4 } });
  assert.equal(leases.status, 200, leases.text);
  assert.deepEqual(leases.json.leases, []);
  const status = await request(v2 + "/status", { headers });
  assert.equal(status.json.availability.online, true);
}));
