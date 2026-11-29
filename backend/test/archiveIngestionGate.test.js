// The ingestion gate's contract (docs/ARCHIVE_PROTOCOL.md, "Storage
// controller"): whatever the controller decides, the gate has this shape and
// can only restrict ingestion.
import assert from "node:assert/strict";
import test from "node:test";
import { readArchiveIngestionGate } from "../src/Archive/ingestionGate.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

test("the ingestion gate reports a restriction-only decision", () => withHttpApp(async () => {
  const gate = readArchiveIngestionGate();
  assert.equal(typeof gate.blizzard, "boolean");
  assert.equal(typeof gate.addon, "boolean");
  assert.ok(Number.isFinite(gate.throttle) && gate.throttle >= 0 && gate.throttle <= 1);
  assert.ok(["normal", "throttled", "paused"].includes(gate.state));
  assert.equal(typeof gate.reason, "string");
}));
