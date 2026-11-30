import assert from 'node:assert/strict';
import test from 'node:test';

import { withGuildDatabase } from '../src/Data/database.js';
import { withHttpApp } from '../testSupport/httpHarness.js';

const base = '/api/game-data/v1/world-atlas';
const herb = 'herbalism:herb-node:peacebloom';
const creature = 'loot:creature:npc-123';

function seed(db, { contributor, x = 0.1234, y = 0.4567, map = 1436, loot = false, instance = null, item = 2447 }) {
  const row = db.prepare(`INSERT INTO game_loot_observations
    (observation_key, contributor_key, game_build, locale, activity, discipline, source_kind, source_id,
      source_name, instance_id, instance_name, difficulty_id, map_id, zone, x, y, position_kind, captured_at)
    VALUES (hex(randomblob(16)), ?, '70338', 'en_US', ?, ?, ?, ?, ?, ?, 'Private instance', NULL, ?,
      'Westfall', ?, ?, ?, 'PRIVATE_TIMESTAMP')`)
    .run(contributor, loot ? 'corpse_loot' : 'gathering', loot ? 'loot' : 'herbalism',
      loot ? 'creature' : 'herb-node', loot ? 123 : 1618, loot ? 'Plains Stalker' : 'Peacebloom',
      instance, map, x, y, loot ? 'player_at_loot' : 'player_at_cast');
  db.prepare('INSERT OR IGNORE INTO public_game_items (item_id, game_build, locale, name, captured_at) VALUES (?, ?, ?, ?, ?)')
    .run(item, '70338', 'en_US', item === 2447 ? 'Peacebloom' : item === 2589 ? 'Linen Cloth' : 'Rare Leaf', 'PRIVATE_TIMESTAMP');
  db.prepare('INSERT INTO game_loot_outputs (observation_id, item_id, quantity) VALUES (?, ?, 1)').run(row.lastInsertRowid, item);
}

test('guest map and source details publish only coarse, independently contributed world evidence', () => withHttpApp(async ({ request }) => {
  withGuildDatabase((db) => {
    for (const contributor of ['PRIVATE_A', 'PRIVATE_A', 'PRIVATE_B']) seed(db, { contributor });
    for (const contributor of ['PRIVATE_A', 'PRIVATE_B', 'PRIVATE_C']) {
      seed(db, { contributor, x: 0.12, y: 0.45 });
      seed(db, { contributor, loot: true, instance: 36, item: 2589 });
      seed(db, { contributor, loot: true, x: null, y: null, item: 2589 });
    }
    db.exec("UPDATE game_loot_observations SET source_name = 'PRIVATE_CORPSE_NAME' WHERE instance_id IS NULL AND discipline = 'loot' AND contributor_key = 'PRIVATE_A'");
    seed(db, { contributor: 'PRIVATE_A', x: 0.9811, y: 0.0137, item: 999 });
    seed(db, { contributor: 'PRIVATE_A', map: 1437, item: 999 });
    seed(db, { contributor: 'PRIVATE_A', map: 1437, item: 999 });
    seed(db, { contributor: 'PRIVATE_B', map: 1437, item: 999 });
  });
  const map = await request(`${base}/map`);
  assert.equal(map.status, 200);
  assert.match(map.headers.get('cache-control'), /^public/);
  assert.deepEqual(Object.keys(map.json).sort(), ['coordinateSystem', 'grid', 'points', 'schemaVersion', 'sources', 'truncated', 'zones']);
  assert.deepEqual(map.json.points, [{ sourceKey: herb, mapId: 1436, x: 0.13, y: 0.45, observations: 6 }]);
  assert.deepEqual(map.json.zones, [{ mapId: 1436, zone: 'Westfall', observations: 6, sources: 1 }]);
  assert.deepEqual(map.json.sources.map((row) => [row.sourceKey, row.observations]), [[herb, 10], [creature, 3]]);
  const signedIn = await request(`${base}/map`, { persona: 'owner' });
  assert.deepEqual(signedIn.json, map.json);

  const filtered = await request(`${base}/map?q=Linen%20Cloth&item=item%3A2589`);
  assert.deepEqual(filtered.json.sources.map((row) => row.sourceKey), [creature]);
  assert.deepEqual(filtered.json.points, []);
  assert.deepEqual((await request(`${base}/map?item=name:linen-cloth`)).json, filtered.json);
  assert.deepEqual((await request(`${base}/map?item=999`)).json.sources, []);
  const plants = await request(`${base}/sources/${herb}?map=1436`);
  assert.deepEqual(plants.json.summary, { observations: 7 });
  assert.deepEqual(plants.json.outputs.map((row) => [row.itemKey, row.drops, row.rate]), [['item:2447', 6, 6 / 7]]);
  assert.equal((await request(`${base}/sources/${herb}?map=1437`)).status, 404);

  const drops = await request(`${base}/sources/${creature}`);
  assert.equal(drops.json.source.name, 'Creature 123');
  assert.deepEqual(drops.json.evidence, { dropRatesAvailable: false, basis: 'observed_loot_windows' });
  assert.deepEqual(drops.json.outputs, [{ qualityId: null, iconFileDataId: null, drops: 3, quantity: 3, itemId: 2589, itemKey: 'item:2589', name: 'Linen Cloth' }]);
  for (const response of [map, plants, drops]) {
    assert.doesNotMatch(response.text, /PRIVATE_|Private instance|contributor|captured|character|device|realm|0\.9811/);
  }
}));

test('public World Atlas validates filters, bounds database work and leaves private endpoints gated', () => withHttpApp(async ({ request }) => {
  const empty = await request(`${base}/map`);
  assert.deepEqual(empty.json, { schemaVersion: 1, coordinateSystem: 'ui_map_normalized', grid: 0.02, truncated: false, zones: [], sources: [], points: [] });
  for (const query of ['member=private', 'limit=20000', 'discipline=other', 'item=-1', 'item=1&item=2', 'q=' + 'x'.repeat(101),
    'source=' + Array(51).fill(herb).join(','), 'source=invalid']) {
    const invalid = await request(`${base}/map?${query}`);
    assert.equal(invalid.status, 400, query);
    assert.equal(invalid.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await request(`${base}/sources/${herb}?map=0`)).status, 400);
  assert.equal((await request(`${base}/sources/${herb}?realm=private`)).status, 400);
  assert.equal((await request(`${base}/sources/${herb}`)).status, 404);
  for (const route of ['/api/intelligence/farming/map', '/api/intelligence/farming/sessions', `/api/intelligence/farming/sources/${herb}`]) {
    assert.equal((await request(route)).status, 401, route);
  }

  withGuildDatabase((db) => {
    for (const contributor of ['a', 'b', 'c']) seed(db, { contributor });
    db.exec(`WITH RECURSIVE numbered(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM numbered WHERE n < 25000)
      INSERT INTO game_loot_observations
        (observation_key, contributor_key, game_build, locale, activity, discipline, source_kind, source_name, instance_name, zone, position_kind, captured_at)
      SELECT 'padding-' || n, 'a', '70338', 'en_US', 'gathering', 'other', 'other', '', '', '', 'player_at_cast', '' FROM numbered`);
  });
  assert.deepEqual((await request(`${base}/map?source=${herb}`)).json.sources, []);
}));

test('world and source responses enforce deterministic result caps', () => withHttpApp(async ({ request }) => {
  withGuildDatabase((db) => {
    for (const contributor of ['a', 'b', 'c']) {
      seed(db, { contributor });
      const observationId = db.prepare('SELECT MAX(id) AS id FROM game_loot_observations').get().id;
      db.prepare(`WITH RECURSIVE items(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM items WHERE n < 101)
        INSERT INTO game_loot_outputs (observation_id, item_id, quantity) SELECT ?, n, 1 FROM items`).run(observationId);
    }
    db.exec(`WITH RECURSIVE numbered(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM numbered WHERE n < 151),
      contributors(value) AS (VALUES('a'), ('b'), ('c'))
      INSERT INTO game_loot_observations
        (observation_key, contributor_key, game_build, locale, activity, discipline, source_kind, source_name, instance_name, zone, position_kind, captured_at)
      SELECT 'resource-' || n || value, value, '70338', 'en_US', 'gathering', 'herbalism', 'herb-node', 'Herb ' || n,
        '', '', 'player_at_cast', '' FROM numbered CROSS JOIN contributors`);
    db.exec(`WITH RECURSIVE cells(n) AS (VALUES(0) UNION ALL SELECT n + 1 FROM cells WHERE n < 2500),
      contributors(value) AS (VALUES('a'), ('b'), ('c'))
      INSERT INTO game_loot_observations
        (observation_key, contributor_key, game_build, locale, activity, discipline, source_kind, source_name,
          instance_name, map_id, zone, x, y, position_kind, captured_at)
      SELECT 'cell-' || n || value, value, '70338', 'en_US', 'gathering', 'herbalism', 'herb-node', 'Spotted Herb',
        '', 1436 + n / 2500, '', (n % 50 + 0.2) / 50.0, (n / 50 % 50 + 0.2) / 50.0, 'player_at_cast', ''
      FROM cells CROSS JOIN contributors`);
  });
  const map = (await request(`${base}/map`)).json;
  assert.equal(map.sources.length, 150);
  assert.equal(map.truncated, true);
  assert.equal(map.sources[0].sourceKey, 'herbalism:herb-node:spotted-herb');
  assert.equal(map.sources[1].sourceKey, 'herbalism:herb-node:herb-1');
  const onlySpots = (await request(`${base}/map?source=herbalism:herb-node:spotted-herb`)).json;
  assert.equal(onlySpots.points.length, 2500);
  assert.equal(onlySpots.truncated, true);
  assert.equal(onlySpots.zones[0].observations, 7500);
  const source = (await request(`${base}/sources/${herb}`)).json;
  assert.equal(source.outputs.length, 100);
  assert.equal(source.truncated, true);
  assert.deepEqual(source.outputs.map(({ itemId }) => itemId), Array.from({ length: 100 }, (_, index) => index + 1));
}));
