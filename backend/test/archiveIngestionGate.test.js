// The ingestion gate's contract (docs/ARCHIVE_PROTOCOL.md, "Storage
// controller"): whatever the controller decides, the gate has this shape and
// can only restrict ingestion.
import assert from "node:assert/strict";
import test from "node:test";
import { readArchiveIngestionGate } from "../src/Archive/ingestionGate.js";
import { withGuildTransaction } from "../src/Data/database.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

test("the ingestion gate reports a restriction-only decision", () => withHttpApp(async () => {
  const gate = readArchiveIngestionGate();
  assert.equal(typeof gate.blizzard, "boolean");
  assert.equal(typeof gate.addon, "boolean");
  assert.ok(Number.isFinite(gate.throttle) && gate.throttle >= 0 && gate.throttle <= 1);
  assert.ok(["normal", "throttled", "paused"].includes(gate.state));
  assert.equal(typeof gate.reason, "string");
}));

test("a decision the controller stopped renewing closes the gate", () => withHttpApp(async () => {
  const at = Math.floor(Date.now() / 1000);
  withGuildTransaction((db) => db.prepare("UPDATE archive_storage_controller SET reason = 'ok', updated_at = ?").run(at));
  assert.equal(readArchiveIngestionGate({ now: at + 900 }).blizzard, true);
  assert.deepEqual(readArchiveIngestionGate({ now: at + 901 }), { blizzard: false, addon: false, throttle: 0, state: "paused", reason: "controller_stale" });
  assert.equal(readArchiveIngestionGate({ now: at + 901, env: { ARCHIVE_STORAGE_CONTROLLER: "off" } }).blizzard, true, "the documented override still opens it");
}));
