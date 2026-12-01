import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { parseSqlInserts } from '../src/Atlas/atlasSources.js';

const revision = '6ffb62abb867dabb258de6813ff5d06d6b011543';
const source = `https://github.com/azerothcore/azerothcore-wotlk/tree/${revision}/data/sql/base/db_world`;
const types = {
  1: 'beast', 2: 'dragonkin', 3: 'demon', 4: 'elemental', 5: 'giant', 6: 'undead',
  7: 'humanoid', 8: 'critter', 9: 'mechanical', 11: 'totem', 12: 'non-combat-pet', 13: 'gas-cloud',
};

const [spawnsPath, templatesPath] = process.argv.slice(2);
if (!spawnsPath || !templatesPath) {
  throw new Error('Usage: node backend/scripts/importWorldAtlasCreatureTypes.mjs creature.sql creature_template.sql');
}

const spawns = parseSqlInserts(readFileSync(spawnsPath, 'utf8'), 'creature');
const ids = new Set(spawns.filter((row) => row.map === '0' || row.map === '1').map((row) => row.id1 ?? row.id));
const templates = parseSqlInserts(readFileSync(templatesPath, 'utf8'), 'creature_template');
const creatures = templates
  .filter((row) => ids.has(row.entry) && row.name && types[row.type])
  .map((row) => [Number(row.entry), row.name, types[row.type]])
  .sort(([left], [right]) => left - right);

if (!creatures.length) throw new Error('No classified open-world creatures were found.');

const data = JSON.stringify({ source, license: 'GPL-2.0 (AzerothCore world database)', creatures });
writeFileSync(new URL('../src/GameData/data/world-atlas-creature-types.json.gz', import.meta.url), gzipSync(data, { level: 9 }));
