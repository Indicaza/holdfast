// Guard: every DELETE of a prune-gated table goes through the archive-gated
// builder (Archive/storageControllerRetention.js). This test fails when a
// new DELETE, DROP or cascade that could remove gated rows appears anywhere
// in application code, scripts or tools. If it fails, gate the new path
// (gatedDeleteSql / runGatedDeleteInDatabase) instead of extending the
// allowlists; an allowlist entry needs a reason a reviewer can check.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { withGuildDatabase } from "../src/Data/database.js";
import { marketPruneSteps } from "../src/Market/marketRepository.js";
import { GATED_TABLES } from "../src/Archive/storageControllerRetention.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCANNED = ["backend/src", "backend/scripts", "tools", "scripts"];
const EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".sh", ".sql", ".ts"]);
const GATED = Object.keys(GATED_TABLES);

// DELETE FROM ${…}: the table is chosen at run time. Each such file is
// listed with why its tables can never be gated ones.
const DYNAMIC_DELETES = Object.freeze({
  "backend/src/Archive/storageControllerRetention.js": "the gated builder itself: protection predicate in every statement",
  "backend/src/Market/marketRepository.js": "marketPruneSteps: bookkeeping tables only (checked below at run time)",
  "backend/src/Data/database.js": "migration 14: telemetry_organizations, talent_tree_definitions",
});

// DROP TABLE of a gated table: migration 24 rebuilt the series tables as
// WITHOUT ROWID (copying their rows). It runs only on databases older than
// version 24, which predate the archive ledger (27): no row there can have
// been archived under gw-archive/2.
const DROPS = Object.freeze({ "backend/src/Market/marketMigration.js": 3 });

async function files(directory) {
  const out = [];
  let entries = [];
  try { entries = await readdir(directory, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "test", "coverage", "fixtures"].includes(entry.name)) continue;
      out.push(...await files(full));
    } else if (EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

async function sources() {
  const all = [];
  for (const directory of SCANNED) {
    for (const file of await files(path.join(ROOT, directory))) all.push({ file: path.relative(ROOT, file).replaceAll("\\", "/"), text: await readFile(file, "utf8") });
  }
  return all;
}

test("no DELETE of a gated table outside the archive-gated builder", async () => {
  const literal = new RegExp(`DELETE\\s+FROM\\s+(?:main\\.)?["\`]?(${GATED.join("|")})\\b`, "i");
  const dynamic = /DELETE\s+FROM\s+["`]?\$\{/i;
  const concatenated = /["'`]DELETE\s+FROM\s*["'`]\s*\+/i;
  const offenders = [];
  const scanned = await sources();
  assert.ok(scanned.length > 100, "the scan sees the code base");
  for (const { file, text } of scanned) {
    text.split("\n").forEach((line, index) => {
      if (literal.test(line)) offenders.push(`${file}:${index + 1} deletes a gated table directly: ${line.trim()}`);
      if (dynamic.test(line) && !DYNAMIC_DELETES[file]) offenders.push(`${file}:${index + 1} deletes from a run-time table name: ${line.trim()}`);
      if (concatenated.test(line)) offenders.push(`${file}:${index + 1} builds a DELETE by concatenation: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, []);
  for (const file of Object.keys(DYNAMIC_DELETES)) {
    assert.ok(scanned.some((entry) => entry.file === file && dynamic.test(entry.text)), `${file} is still listed but no longer needs to be`);
  }
});

test("no DROP or rebuild of a gated table outside migration 24", async () => {
  const drop = new RegExp(`DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:main\\.)?["\`]?(${GATED.join("|")})\\b`, "gi");
  const found = {};
  for (const { file, text } of await sources()) {
    const n = (text.match(drop) || []).length;
    if (n) found[file] = n;
  }
  assert.deepEqual(found, DROPS);
});

test("bookkeeping prunes never touch a gated table, and nothing cascades into one", () => withHttpApp(async () => {
  for (const step of marketPruneSteps(1_800_000_000)) {
    for (const table of GATED) assert.ok(!new RegExp(`\\b${table}\\b`).test(step.sql), `${step.name} names ${table}`);
  }
  withGuildDatabase((db) => {
    for (const table of GATED) assert.deepEqual(db.prepare(`SELECT * FROM pragma_foreign_key_list('${table}')`).all(), [], `${table} has no foreign key that could cascade`);
    // No trigger anywhere deletes gated rows.
    for (const { name, sql } of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all()) {
      for (const table of GATED) assert.ok(!new RegExp(`DELETE\\s+FROM\\s+${table}\\b`, "i").test(sql), `trigger ${name} deletes from ${table}`);
    }
  });
}));
