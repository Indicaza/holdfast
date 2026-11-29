// gw-archive/2 ledger routes and the administrator's replica grants.
import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { setSession } from "../src/Auth/session.js";
import { withGuildDatabase, withGuildTransaction } from "../src/Data/database.js";
import { recordMarketSnapshotInDatabase } from "../src/Market/marketRepository.js";
import { LIMITS, decodeBatch } from "../src/Archive/protocol.js";
import { createArchiveV2Router } from "../src/Archive/routes/index.js";
import { registerReplicaInDatabase, revokeReplicaInDatabase, sealArchiveBatchesInDatabase } from "../src/Archive/ledger.js";
import { memberIds, withHttpApp } from "../testSupport/httpHarness.js";

const T = Math.floor(Date.now() / 1000) - 600;
const API = { marketKey: "api:us:house-113", kind: "api_house", region: "us", houseId: 113, faction: "alliance", name: "API" };
const item = (itemId, price) => ({ itemKey: `i:${itemId}`, itemId, minUnitBuyout: price, typicalUnitBuyout: price, maxUnitBuyout: price, quantity: 2, listings: 1 });
const snapshot = (at, price) => withGuildTransaction((db) => recordMarketSnapshotInDatabase(db, {
  market: API, sourceType: "official_api", sourceId: `api-${at}`, coverage: "full", scope: "api:auctions", observedAt: at, now: at, items: [item(1, price), item(2, price * 2)],
}));
const seal = () => withGuildTransaction((db) => sealArchiveBatchesInDatabase(db, { now: T + 10, maxBatches: 100 }));

function cookieFor(user) {
  let header;
  setSession({ append(_name, value) { header = value; } }, { user, permissions: [], homeServer: false, verifiedAt: Date.now() });
  return header.split(";", 1)[0];
}

async function connect(request, user) {
  const cookie = cookieFor(user);
  await request("/api/me", { rawCookie: cookie });
  const started = await request("/api/bridge/pairing/start", { method: "POST", body: { deviceName: `${user.username} PC` } });
  await request("/api/bridge/pairing/approve", { method: "POST", rawCookie: cookie, body: { userCode: started.json.userCode } });
  const exchanged = await request("/api/bridge/pairing/token", { method: "POST", body: { deviceCode: started.json.deviceCode } });
  assert.equal(exchanged.status, 200, exchanged.text);
  return { cookie, token: exchanged.json.deviceToken, deviceId: exchanged.json.deviceId, headers: { Authorization: `Bearer ${exchanged.json.deviceToken}` } };
}

async function download(base, route, headers) {
  const response = await fetch(base + route, { headers: { "X-Guildweaver-Release": "forever-live", ...headers } });
  return { status: response.status, headers: response.headers, bytes: Buffer.from(await response.arrayBuffer()) };
}

test("research replicas: granted by a site admin per device, used without site.admin, revoked at once", () => withHttpApp(async ({ request, base }) => {
  const owner = await connect(request, { id: memberIds.owner, username: "owner" });
  const researcher = await connect(request, { id: "researcher-1", username: "researcher" });
  const admin = "/api/admin/guildweaver/archive/replicas";
  const v2 = "/api/bridge/archive/v2";

  assert.equal((await request(admin, { rawCookie: researcher.cookie })).status, 403);
  assert.equal((await request(admin + "/" + researcher.deviceId, { rawCookie: researcher.cookie, method: "PUT", body: {} })).status, 403);
  const listed = await request(admin, { persona: "owner" });
  assert.equal(listed.status, 200, listed.text);
  assert.ok(listed.json.devices.some((device) => device.id === researcher.deviceId && device.replica === null));

  // The site admin's own device is no replica: site.admin confers nothing.
  const ownerStatus = await request(v2 + "/status", { headers: owner.headers });
  assert.deepEqual([ownerStatus.status, ownerStatus.json.error], [403, "replica_not_authorized"]);
  assert.equal((await request(v2 + "/status")).status, 401);

  assert.equal((await request(admin + "/unknown-device", { persona: "owner", method: "PUT", body: {} })).status, 404);
  assert.equal((await request(admin + "/" + researcher.deviceId, { persona: "owner", method: "PUT", body: { required: "yes" } })).status, 400);
  const granted = await request(admin + "/" + researcher.deviceId, { persona: "owner", method: "PUT", body: { required: true, label: "Lab A" } });
  assert.equal(granted.status, 200, granted.text);
  assert.deepEqual([granted.json.replica.slot, granted.json.replica.required, granted.json.replica.grantedBy], [0, true, memberIds.owner]);

  snapshot(T, 100);
  const sealed = seal();
  const hourly = sealed.find((header) => header.dataset === "ah-hourly");

  const status = await request(v2 + "/status", { headers: researcher.headers });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.headers.get("cache-control"), "no-store");
  assert.equal(status.json.replicaId, granted.json.replica.replicaId);
  assert.equal(status.json.outstanding.batches, sealed.length);
  assert.deepEqual([status.json.outstandingBatches, status.json.outstandingBytes], [sealed.length, sealed.reduce((sum, header) => sum + header.bytes, 0)]);

  const manifest = await request(`${v2}/manifest?dataset=ah-hourly&market=${encodeURIComponent(API.marketKey)}&source=official_api`, { headers: researcher.headers });
  assert.equal(manifest.status, 200, manifest.text);
  assert.deepEqual(manifest.json.batches.map((header) => header.batchId), [hourly.batchId]);
  for (const field of ["batchId", "sha256", "recordCount", "sequence", "prevBatchId", "bytes"]) assert.ok(field in manifest.json.batches[0], field);
  assert.equal(manifest.json.next, null);
  assert.equal((await request(`${v2}/manifest?dataset=nope&market=x&source=official_api`, { headers: researcher.headers })).json.error, "invalid_request");

  const fetched = await download(base, `${v2}/batches/${hourly.batchId}`, researcher.headers);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers.get("content-type"), "application/gzip");
  assert.equal(fetched.headers.get("x-archive-batch-id"), hourly.batchId);
  assert.equal(fetched.headers.get("x-archive-sha256"), hourly.sha256);
  const batch = decodeBatch(fetched.bytes, hourly);
  assert.equal(batch.recordCount, 2);
  assert.equal((await download(base, `${v2}/batches/${hourly.batchId}`, owner.headers)).status, 403);
  assert.equal((await download(base, `${v2}/batches/b2_${"0".repeat(40)}`, researcher.headers)).status, 404);
  assert.equal((await download(base, `${v2}/batches/not-a-batch`, researcher.headers)).status, 400);

  const body = (acks) => ({ method: "POST", headers: researcher.headers, body: { acks } });
  const good = { batchId: hourly.batchId, leaseId: null, sha256: hourly.sha256, recordCount: hourly.recordCount };
  const acked = await request(v2 + "/acks", body([good, { ...good, batchId: sealed[0].batchId === hourly.batchId ? sealed[1].batchId : sealed[0].batchId }]));
  assert.equal(acked.status, 200, acked.text);
  assert.deepEqual(acked.json.receipts.map((receipt) => receipt.status), ["recorded"]);
  assert.deepEqual(acked.json.rejected.map((rejected) => rejected.error), ["checksum_mismatch"]);
  const repeated = await request(v2 + "/acks", body([good]));
  assert.deepEqual(repeated.json.receipts, [{ ...acked.json.receipts[0], status: "duplicate" }]);
  assert.equal((await request(v2 + "/acks", body(Array.from({ length: LIMITS.maxAcksPerRequest + 1 }, () => good)))).status, 400);
  assert.equal((await request(v2 + "/acks", body([{ batchId: hourly.batchId }]))).status, 400);
  // A received batch can be fetched again (restores, re-verification).
  assert.equal((await download(base, `${v2}/batches/${hourly.batchId}`, researcher.headers)).status, 200);

  // A full attestation fits the request body limit.
  const records = Array.from({ length: LIMITS.maxAttestationRecords }, (_, index) => ({ key: `agg:i:${index}|${498000 + index}`, dataSha256: "a".repeat(64) }));
  const attested = await request(v2 + "/attestations", { method: "POST", headers: researcher.headers,
    body: { legacyDataset: "market-hourly", partition: { market: API.marketKey, source: "official_api" }, holdId: null, records } });
  assert.equal(attested.status, 200, attested.text);
  assert.deepEqual([attested.json.matched, attested.json.unknown], [0, LIMITS.maxAttestationRecords]);
  const tooMany = await request(v2 + "/attestations", { method: "POST", headers: researcher.headers,
    body: { legacyDataset: "market-hourly", partition: { market: API.marketKey, source: "official_api" }, records: [...records, records[0]] } });
  assert.equal(tooMany.status, 400);

  const revoked = await request(admin + "/" + researcher.deviceId, { persona: "owner", method: "DELETE" });
  assert.equal(revoked.status, 200, revoked.text);
  assert.ok(revoked.json.replica.revokedAt);
  assert.equal((await request(admin + "/" + researcher.deviceId, { persona: "owner", method: "DELETE" })).status, 404);
  const after = await request(v2 + "/status", { headers: researcher.headers });
  assert.deepEqual([after.status, after.json.error], [403, "replica_revoked"]);
  assert.equal((await download(base, `${v2}/batches/${hourly.batchId}`, researcher.headers)).status, 403);
  assert.equal((await request(v2 + "/acks", body([good]))).status, 403);
  // v1 archive access is a separate grant and is unchanged.
  assert.equal((await request("/api/bridge/archive/status", { headers: researcher.headers })).json.enabled, false);
  assert.equal((await request(v2 + "/unknown", { headers: researcher.headers })).json.error, "invalid_request");
}));

test("batch bytes: authorization is checked again before sending; leased and unleased (gap repair) downloads are served", () => withHttpApp(async () => {
  withGuildTransaction((db) => db.prepare(`INSERT INTO guildweaver_devices (id, member_id, name, token_hash, created_at, last_seen_at)
    VALUES ('dev-a', 'e2e-commander', 'dev-a', 'hash-a', '2026-11-01', '2026-11-01')`).run());
  const replica = withGuildTransaction((db) => registerReplicaInDatabase(db, { deviceId: "dev-a", grantedBy: "e2e-commander", now: T }));
  snapshot(T, 100);
  const [header] = seal();
  const hooks = {};
  const app = express();
  app.use(express.json());
  app.use("/v2", createArchiveV2Router({ requireGuildweaverDevice: (req, _res, next) => { req.guildweaverDevice = { id: "dev-a", memberId: "e2e-commander" }; next(); }, archiveHooks: hooks }));
  const server = await new Promise((resolve) => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const get = () => download(base, `/v2/batches/${header.batchId}`, {});
    const repair = await get();
    assert.deepEqual([repair.status, repair.headers.get("x-archive-access")], [200, "repair"], "no lease, no receipt: gap repair is served");
    hooks.leaseHeld = () => false;
    assert.deepEqual([(await get()).status, (await get()).headers.get("x-archive-access")], [200, "repair"], "a lease is not required");
    hooks.leaseHeld = (_db, { replicaId, batchId }) => replicaId === replica.replicaId && batchId === header.batchId;
    assert.equal((await get()).headers.get("x-archive-access"), "lease");
    // Revoked while the payload was being read: no bytes leave.
    hooks.afterBatchRead = () => withGuildTransaction((db) => revokeReplicaInDatabase(db, replica.replicaId, { now: T + 1 }));
    const cut = await get();
    assert.equal(cut.status, 403);
    assert.equal(JSON.parse(cut.bytes).error, "replica_revoked");
    assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM archive_receipts").get().n), 0);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}));
