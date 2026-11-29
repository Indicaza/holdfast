// A simulated research edge device for the archive lifecycle suite
// (test/archiveLifecycle*.test.js). It speaks the real gw-archive/2 HTTP API
// of the running app with its own paired device token, the way the bridge
// does (src/archive/replication.js in guildweaver-bridge): heartbeat, lease,
// GET the batch, decodeBatch + assertContinuity (gaps repaired from the
// manifest, in order), store, and only then acknowledge.
//
// Its "disk" is in memory and durable by definition: what `persist` stored
// and the pending acks survive `crash()`; an in-flight download does not.
// Its network can be failed on demand per route (see `fail`):
//   timeout   the request never reaches the server (connection timeout)
//   http503   a proxy answers 503 without reaching the app
//   drop      the request reaches the server and commits, the response is lost
//   duplicate the request is delivered twice (retrying proxy); the second answer is used
//   corrupt   (batches) one byte of the body flipped in transit
//   truncate  (batches) the body cut in half
// Everything it verified is indexed by (partition, record key) → revisions,
// so the lifecycle invariants can compare production with what each device
// actually holds.
import { LIMITS, PROTOCOL, assertContinuity, decodeBatch, partitionId } from "../src/Archive/protocol.js";

export class SimulatedNetworkError extends Error {
  constructor(mode, route) {
    super(`simulated ${mode} on ${route}`);
    this.code = mode;
  }
}

const recordIndexKey = (partition, key) => partition + "|" + key;

export function createSimulatedDevice({ name, token, deviceId, http, freeBytes = 1e12 }) {
  const device = {
    name,
    token,
    deviceId,
    replicaId: null,
    online: true,
    halted: null,
    freeBytes,
    // Durable local state.
    store: new Map(), // batchId -> { header, batch }
    heads: new Map(), // partitionId -> header of the last stored batch
    verified: new Map(), // partition|key -> Set(revision)
    attested: new Map(), // partition|key -> Set(revision), from a verified legacy archive
    pendingAcks: [],
    receipts: new Map(), // batchId -> receiptId the server returned
    // Counters (never reset by a crash).
    downloads: new Map(), // batchId -> GETs that returned 200
    heldByLegacy: new Set(), // batchIds recorded from the manifest as held by the legacy import
    persists: new Map(), // batchId -> times stored (must stay 1)
    rejectedDownloads: [],
    faults: [],
    requests: [],
    failures: 0,
    leased: [], // every batch id a lease was received for
  };

  const take = (route) => {
    const index = device.faults.findIndex((fault) => fault.route === route || fault.route === "*");
    if (index < 0) return null;
    const fault = device.faults[index];
    fault.times -= 1;
    if (fault.times <= 0) device.faults.splice(index, 1);
    return fault.mode;
  };

  // One HTTP call through the simulated network.
  async function call(route, { method = "GET", path = route, body, binary = false } = {}) {
    if (!device.online) throw new SimulatedNetworkError("offline", route);
    const mode = take(route);
    device.requests.push({ route, method, mode });
    if (mode === "timeout") throw new SimulatedNetworkError("timeout", route);
    if (mode === "http503") return { status: 503, json: { error: "archive_unavailable", retryAfterSeconds: 30 }, headers: new Headers() };
    const send = () => http.raw(`/api/bridge/archive/v2/${path}`, { method, body, headers: { Authorization: `Bearer ${device.token}` } });
    let response = await send();
    if (mode === "duplicate") {
      await response.arrayBuffer();
      response = await send();
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (mode === "drop") throw new SimulatedNetworkError("drop", route);
    let payload = bytes;
    if (binary && response.status === 200) {
      if (mode === "corrupt") { payload = Buffer.from(bytes); payload[Math.floor(payload.length / 2)] ^= 0xff; }
      if (mode === "truncate") payload = bytes.subarray(0, Math.floor(bytes.length / 2));
    }
    let json = null;
    if (!binary || response.status !== 200) { try { json = JSON.parse(payload.toString("utf8")); } catch { json = null; } }
    return { status: response.status, json, bytes: payload, headers: response.headers };
  }

  device.call = call;

  device.fail = (route, mode, times = 1) => { device.faults.push({ route, mode, times }); return device; };

  // Power loss: in-flight work is gone, the durable store is kept.
  device.crash = () => { device.faults = []; };

  const remember = (map, partition, key, revision) => {
    const index = recordIndexKey(partition, key);
    if (!map.has(index)) map.set(index, new Set());
    map.get(index).add(revision);
  };

  device.holds = (partition, key, revision) => Boolean(device.verified.get(recordIndexKey(partition, key))?.has(revision)
    || device.attested.get(recordIndexKey(partition, key))?.has(revision));

  // A legacy archive this device verified on its own (gw-archive/1 import):
  // the records it may attest. `records`: [{ partition, key, revision }].
  device.importLegacy = (records) => { for (const record of records) remember(device.attested, record.partition, record.key, record.revision); };

  function persist(batch, bytes) {
    const partition = partitionId({ dataset: batch.dataset, ...batch.partition });
    assertContinuity(device.heads.get(partition) || null, batch);
    const header = { batchId: batch.batchId, sha256: batch.sha256, recordCount: batch.recordCount, dataset: batch.dataset, partition: batch.partition,
      sequence: batch.sequence, prevBatchId: batch.prevBatchId, seqFrom: batch.seqFrom, seqTo: batch.seqTo, bytes: bytes.length };
    device.store.set(batch.batchId, { header, batch });
    device.heads.set(partition, header);
    device.persists.set(batch.batchId, (device.persists.get(batch.batchId) ?? 0) + 1);
    for (const record of batch.records) remember(device.verified, partition, record.key, record.revision);
    return header;
  }

  function queueAck(leaseId, header) {
    const ack = { batchId: header.batchId, leaseId: leaseId ?? null, sha256: header.sha256, recordCount: header.recordCount };
    const index = device.pendingAcks.findIndex((entry) => entry.batchId === header.batchId);
    if (index >= 0) device.pendingAcks[index] = ack;
    else device.pendingAcks.push(ack);
  }

  // GET + full verification. Throws on anything not exactly the expected batch.
  async function download(expected) {
    const response = await call("batches", { path: "batches/" + expected.batchId, binary: true });
    if (response.status !== 200) {
      const error = new Error(`batch ${expected.batchId}: HTTP ${response.status} ${response.json?.error ?? ""}`);
      error.status = response.status;
      error.code = response.json?.error ?? "http_" + response.status;
      throw error;
    }
    device.downloads.set(expected.batchId, (device.downloads.get(expected.batchId) ?? 0) + 1);
    const batch = decodeBatch(response.bytes, { batchId: expected.batchId, sha256: expected.sha256, recordCount: expected.recordCount });
    if (batch.dataset !== expected.dataset || batch.partition.market !== expected.partition.market || batch.partition.source !== expected.partition.source
        || batch.sequence !== expected.sequence || batch.prevBatchId !== expected.prevBatchId) {
      throw Object.assign(new Error(`batch ${expected.batchId} does not match its lease`), { code: "checksum_mismatch" });
    }
    return { batch, bytes: response.bytes };
  }

  async function repairGap(lease, head, report) {
    let after = head?.sequence ?? 0;
    let previous = head;
    while (after < lease.sequence - 1) {
      const query = new URLSearchParams({ dataset: lease.dataset, market: lease.partition.market, source: lease.partition.source, afterSequence: String(after) });
      const page = await call("manifest", { path: "manifest?" + query });
      if (page.status !== 200 || !Array.isArray(page.json?.batches)) throw Object.assign(new Error("manifest unavailable"), { code: page.json?.error ?? "manifest" });
      const headers = page.json.batches.filter((header) => header.sequence > after && header.sequence < lease.sequence).sort((a, b) => a.sequence - b.sequence);
      if (!headers.length || headers[0].sequence !== after + 1) throw Object.assign(new Error("manifest gap"), { code: "sequence_gap" });
      for (const header of headers) {
        if (header.receipt?.kind === "attested" && device.attested.size) {
          // Like the bridge: held through the verified legacy import, so it
          // is recorded in sequence from the website's header, not downloaded.
          const held = { ...header, dataset: lease.dataset, partition: lease.partition, heldBy: "legacy" };
          assertContinuity(previous, held);
          device.heads.set(partitionId({ dataset: lease.dataset, ...lease.partition }), held);
          device.heldByLegacy.add(header.batchId);
          previous = held;
          report.heldByLegacy = (report.heldByLegacy ?? 0) + 1;
          after = header.sequence;
          continue;
        }
        const { batch, bytes } = await download({ ...header, dataset: lease.dataset, partition: lease.partition });
        assertContinuity(previous, batch);
        previous = persist(batch, bytes);
        queueAck(null, previous);
        report.gapFilled += 1;
        after = header.sequence;
      }
    }
  }

  async function processLease(lease, report, crashAt) {
    const partition = partitionId({ dataset: lease.dataset, ...lease.partition });
    const head = device.heads.get(partition) || null;
    if (head && lease.sequence <= head.sequence) {
      // Already stored (restart after persist before ack, a duplicate lease):
      // re-acknowledged from the local copy, never downloaded again.
      const stored = device.store.get(lease.batchId);
      if (!stored || stored.header.sha256 !== lease.sha256 || stored.header.recordCount !== lease.recordCount) {
        throw Object.assign(new Error(`lease ${lease.batchId} conflicts with the stored sequence ${lease.sequence}`), { code: "partition_conflict" });
      }
      queueAck(lease.leaseId, stored.header);
      report.reacked += 1;
      return;
    }
    if (lease.sequence > (head?.sequence ?? 0) + 1) await repairGap(lease, head, report);
    if (crashAt === "before-download") throw new SimulatedNetworkError("crash", "batches");
    const { batch, bytes } = await download(lease);
    if (crashAt === "after-download") throw new SimulatedNetworkError("crash", "batches");
    const header = persist(batch, bytes);
    queueAck(lease.leaseId, header);
    report.stored += 1;
  }

  async function flushAcks(report) {
    while (device.pendingAcks.length) {
      const chunk = device.pendingAcks.slice(0, LIMITS.maxAcksPerRequest);
      const response = await call("acks", { method: "POST", body: { acks: chunk } });
      if (response.status !== 200) {
        report.errors.push({ route: "acks", status: response.status, error: response.json?.error });
        return;
      }
      const done = new Set();
      for (const receipt of response.json.receipts) {
        done.add(receipt.batchId);
        device.receipts.set(receipt.batchId, receipt.receiptId);
        report.acked += 1;
        if (receipt.status === "duplicate") report.duplicateAcks += 1;
      }
      for (const rejected of response.json.rejected) { done.add(rejected.batchId); report.rejected.push(rejected); }
      device.pendingAcks = device.pendingAcks.filter((entry) => !done.has(entry.batchId));
      if (!done.size) return;
    }
  }

  // One bounded replication pass. `crashAt`: "after-leases" (dies holding
  // leases), "before-download", "after-download" (bytes fetched, not
  // stored), "after-persist" (stored, ack queued, never sent).
  device.pass = async ({ maxBatches = 16, max = LIMITS.maxLeasesPerRequest, crashAt = null } = {}) => {
    const report = { status: "ok", leases: 0, stored: 0, reacked: 0, gapFilled: 0, acked: 0, duplicateAcks: 0, rejected: [], skipped: [], errors: [] };
    if (device.halted) return { ...report, status: "halted" };
    try {
      const beat = await call("heartbeat", { method: "POST", body: { protocol: PROTOCOL, bridgeVersion: "lifecycle-sim", freeBytes: device.freeBytes, archiveBytes: 0 } });
      if (beat.status === 401 || beat.status === 403) {
        device.halted = beat.json?.error ?? "http_" + beat.status;
        return { ...report, status: "halted", error: device.halted };
      }
      if (beat.status !== 200) {
        device.failures += 1;
        return { ...report, status: "retry", error: beat.json?.error ?? "http_" + beat.status };
      }
      device.replicaId = beat.json.replicaId;
      await flushAcks(report);
      let processed = 0;
      while (processed < maxBatches) {
        const answer = await call("leases", { method: "POST", body: { max: Math.min(max, maxBatches - processed) } });
        if (answer.status === 403 || answer.status === 401) { device.halted = answer.json?.error; return { ...report, status: "halted", error: device.halted }; }
        if (answer.status !== 200) { report.errors.push({ route: "leases", status: answer.status, error: answer.json?.error }); break; }
        const leases = [...answer.json.leases].sort((a, b) => partitionId({ dataset: a.dataset, ...a.partition }).localeCompare(partitionId({ dataset: b.dataset, ...b.partition })) || a.sequence - b.sequence);
        report.leases += leases.length;
        device.leased.push(...leases.map((lease) => lease.batchId));
        if (!leases.length) { report.pollAfterSeconds = answer.json.pollAfterSeconds; break; }
        if (crashAt === "after-leases") throw new SimulatedNetworkError("crash", "leases");
        for (const lease of leases) {
          try {
            await processLease(lease, report, crashAt);
          } catch (error) {
            if (error instanceof SimulatedNetworkError) throw error;
            if (error.status === 403 || error.status === 401) { device.halted = error.code; return { ...report, status: "halted", error: device.halted }; }
            report.skipped.push({ batchId: lease.batchId, code: error.code ?? "error", message: error.message });
            device.rejectedDownloads.push({ batchId: lease.batchId, code: error.code ?? "error" });
          }
          processed += 1;
        }
        if (crashAt === "after-persist") throw new SimulatedNetworkError("crash", "acks");
        await flushAcks(report);
        if (report.skipped.length && !report.stored && !report.reacked) break;
      }
      device.failures = 0;
    } catch (error) {
      if (!(error instanceof SimulatedNetworkError)) throw error;
      device.failures += 1;
      report.status = error.code === "crash" ? "crashed" : "retry";
      report.error = error.code;
    }
    return report;
  };

  // A legacy attestation of every record this device imported for one
  // partition (dataset as its gw-archive/1 name).
  device.attest = (body) => call("attestations", { method: "POST", body });

  return device;
}
