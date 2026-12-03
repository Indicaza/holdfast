#!/usr/bin/env node
// Which dungeon loot does stored telemetry prove that the loot catalog and
// the observed drop rates never received? (docs/observed-dungeon-loot.md,
// "Recovering older observations".)
//
//   node scripts/recoverObservedDungeonLoot.mjs --db <copy.sqlite> [--json] [--limit N]
//   node scripts/recoverObservedDungeonLoot.mjs --db <copy.sqlite> --apply [--migrate]
//
// Without --apply the database is opened read-only and nothing is written:
// the report lists counts and every candidate item→source relationship with
// its evidence (corpses, observers, game builds, first and last sighting)
// and confidence. It names no player, character, account or GUID.
//
// --apply projects the candidates through the same functions live
// ingestion uses, in one transaction; running it again changes nothing.
// --migrate first brings an older copy's schema up to date. Run it on a
// copy (a restored backup), never on a live server's database: it refuses
// to write when NODE_ENV is "production" or it runs on Render.

import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { migrateGuildDatabase } from "../src/Data/database.js";
import { applyObservedLootRecoveryInDatabase, scanObservedLootInDatabase } from "../src/Loot/observedLootRecovery.js";

function usage(message) {
  if (message) console.error(message);
  console.error("Usage: node scripts/recoverObservedDungeonLoot.mjs --db <path or file: URL> [--json] [--limit N] [--apply [--migrate]]");
  process.exit(2);
}

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const target = value("--db") ?? process.env.RECOVERY_DATABASE_URL;
if (!target) usage("--db is required (a SQLite file, or a file: URL).");
if (/^(postgres|postgresql|mysql|https?):/i.test(target)) usage("Only a local SQLite file is supported; copy the database first.");
const file = target.startsWith("file:") ? fileURLToPath(target) : path.resolve(target);
if (!existsSync(file)) usage(`No such database: ${file}`);
const apply = flag("--apply");
const limit = value("--limit") ? Number(value("--limit")) : Infinity;
if (!(limit > 0)) usage("--limit must be a positive number.");
if (apply && (process.env.NODE_ENV === "production" || process.env.RENDER)) {
  usage("Refusing to write in a production environment. Run --apply on a copy, on your own machine.");
}

const db = new DatabaseSync(file, { readOnly: !apply });
try {
  if (apply) {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    if (flag("--migrate")) migrateGuildDatabase(db);
  }
  const report = scanObservedLootInDatabase(db, { limit });
  const { work, ...printable } = report;
  let applied = null;
  if (apply) applied = applyObservedLootRecoveryInDatabase(db, report);
  if (flag("--json")) {
    console.log(JSON.stringify({ database: path.basename(file), mode: apply ? "apply" : "dry-run", ...printable, ...(applied ? { applied } : {}) }, null, 2));
  } else {
    console.log(`Observed dungeon loot recovery (${apply ? "APPLY" : "dry run, nothing written"}) — ${path.basename(file)}`);
    console.log(`Scanned ${printable.scanned.mobLootRecords} stored mob_loot and ${printable.scanned.dungeonLootRecords} dungeon_loot records: ${printable.scanned.corpses} dungeon corpses,`
      + ` ${printable.scanned.outsideDungeons} outside dungeons, ${printable.scanned.invalid} unreadable,`
      + ` ${printable.scanned.inferredInstance} with the dungeon inferred from the atlas.`);
    console.log(`Not yet projected: ${printable.missing.windowEntries} creature drops, ${printable.missing.unattributedEntries} unattributed sightings,`
      + ` ${printable.missing.opportunities} boss/rare kills missing from the observed rates,`
      + ` ${printable.missing.dungeonLootObservations} unattributed dungeon_loot observations never counted.`);
    for (const candidate of printable.candidates) {
      const source = candidate.source.kind === "unknown" ? "unknown source" : `${candidate.source.boss ? "boss" : "creature"} ${candidate.source.name || "?"} (NPC ${candidate.source.npcId})`;
      console.log(`  ${candidate.dungeon || candidate.instanceId} [difficulty ${candidate.difficultyId}] ${source} -> item ${candidate.itemId}: ${candidate.confidence};`
        + ` ${candidate.evidence.corpses} corpse(s), ${candidate.evidence.observers} observer(s), builds ${candidate.evidence.builds.join(", ") || "?"},`
        + ` ${candidate.firstSeenAt || "?"} .. ${candidate.lastSeenAt || "?"}`);
    }
    if (applied) console.log(`Applied: ${applied.windows} windows and ${applied.dungeonLoot} dungeon_loot observations (${applied.counted} sightings), ${applied.opportunities} kills added to the observed rates.`);
    else if (work.length) console.log("Re-run with --apply on a copy of the database to project these.");
  }
} finally {
  db.close();
}
