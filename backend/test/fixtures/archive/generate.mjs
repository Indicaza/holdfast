// Regenerates the shared gw-archive/2 fixtures. Deterministic: running it
// twice yields identical files. Copy the whole directory to the bridge's
// test/fixtures/archive after any change (both repos test the same bytes).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeBatch, recordFromRow, sha256Hex, dataSha256, recordData, PROTOCOL } from "../../../src/Archive/protocol.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const write = (name, bytes) => fs.writeFileSync(path.join(here, name), bytes);
const market = "us-1234-alliance";
const hourlyRow = (item, hour, rev, close) => ({ market_key: market, item_key: item, source_type: "official_api", hour, first_at: hour * 3600 + 60,
  last_at: hour * 3600 + 3000, samples: 2, min_low: close - 10, min_close: close, typical_close: close + 5, quantity_low: 4, quantity_high: 9,
  quantity_close: 7, listings_close: 3, archive_rev: rev, archive_seq: null, archive_mask: 0 });

const records1 = [recordFromRow("ah-hourly", hourlyRow("i:2589", 492000, 11, 120), 11), recordFromRow("ah-hourly", hourlyRow("i:2592", 492000, 12, 300), 12)];
const body1 = { protocol: PROTOCOL, schemaVersion: 1, dataset: "ah-hourly", kind: "delta", partition: { market, source: "official_api" },
  sequence: 1, prevBatchId: null, seqFrom: 11, seqTo: 12, createdAt: "2026-11-28T00:00:00.000Z", recordCount: 2, records: records1 };
const b1 = encodeBatch(body1);
// A late observation revises i:2589's hour: same key, newer revision.
const records2 = [recordFromRow("ah-hourly", hourlyRow("i:2589", 492000, 15, 118), 15)];
const body2 = { ...body1, sequence: 2, prevBatchId: b1.batchId, seqFrom: 13, seqTo: 15, createdAt: "2026-11-28T01:00:00.000Z", recordCount: 1, records: records2 };
const b2 = encodeBatch(body2);
const raw = { rawId: 77, snapshotId: 900, marketKey: market, sourceType: "addon_scan", sourceId: "scan-abc", coverage: "full", scopeKey: "browse",
  contributorKey: "c:9f2", observedAt: 1771200000, receivedAt: 1771200030, part: 1, parts: 1, itemCount: 1,
  items: [{ itemKey: "i:2589", itemId: 2589, minUnitBuyout: 118, quantity: 7, listings: 3 }] };
const b3 = encodeBatch({ protocol: PROTOCOL, schemaVersion: 1, dataset: "ah-raw", kind: "delta", partition: { market, source: "addon_scan" },
  sequence: 1, prevBatchId: null, seqFrom: 14, seqTo: 14, createdAt: "2026-11-28T01:00:00.000Z", recordCount: 1, records: [recordFromRow("ah-raw", raw, 1)] });

write("hourly-seq1.json.gz", b1.gzip);
write("hourly-seq2.json.gz", b2.gzip);
write("raw-seq1.json.gz", b3.gzip);
// Corruptions every implementation must reject.
write("truncated.json.gz", b1.gzip.subarray(0, Math.floor(b1.gzip.length / 2)));
const tampered = JSON.parse(JSON.stringify({ ...b1.body, batchId: b1.batchId, sha256: b1.sha256 }));
tampered.records[0].data.min_close = 1;
write("tampered-record.json", JSON.stringify(tampered));
// A v1 (held transfer) row of the same hour and its expected attestation hash.
const legacyRow = { ...hourlyRow("i:2592", 492000, 1, 300) };
for (const key of Object.keys(legacyRow)) if (key.startsWith("archive_")) delete legacyRow[key];
const expected = {
  protocol: PROTOCOL,
  batches: [
    { file: "hourly-seq1.json.gz", batchId: b1.batchId, sha256: b1.sha256, recordCount: 2, sequence: 1 },
    { file: "hourly-seq2.json.gz", batchId: b2.batchId, sha256: b2.sha256, recordCount: 1, sequence: 2 },
    { file: "raw-seq1.json.gz", batchId: b3.batchId, sha256: b3.sha256, recordCount: 1, sequence: 1 },
  ],
  legacy: { dataset: "market-hourly", row: legacyRow, v2Dataset: "ah-hourly", key: "agg:i:2592|492000", dataSha256: dataSha256(recordData(legacyRow)) },
};
write("expected.json", JSON.stringify(expected, null, 2) + "\n");
write("protocol.sha256", sha256Hex(fs.readFileSync(path.join(here, "../../../src/Archive/protocol.js"))) + "\n");
