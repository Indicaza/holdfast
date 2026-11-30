import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import { ingestTelemetry } from '../src/Character/Telemetry/ingestTelemetry.js'
import { withGuildDatabase, withGuildTransaction } from '../src/Data/database.js'
import { memberIds, withHttpApp } from '../testSupport/httpHarness.js'

// Gathering telemetry from upload to both maps: what one player's report
// shows, what still needs three, and what a busy database must not hide.

const PUBLIC_MAP = '/api/game-data/v1/world-atlas/map'
const PUBLIC_SOURCE = '/api/game-data/v1/world-atlas/sources'
const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/guildweaver-${name}.v1.json`, import.meta.url), 'utf8'))
const gathering = fixture('gathering-loot')
const mob = fixture('mob-loot')

let sequence = 0
function upload(envelope, streamKey, { memberId = memberIds.member, revision = 1 } = {}) {
  sequence += 1
  const result = ingestTelemetry({ memberId, deviceId: `device-${memberId}`, idempotencyKey: `map-${sequence}`,
    body: { kind: 'event', revision, streamKey, envelope } })
  assert.equal(result.status, 'created', JSON.stringify(result))
  return result
}

function gather({ discipline, kind, name = null, objectId = null, npcId = null, location = {}, ...options }) {
  sequence += 1
  const envelope = structuredClone(gathering)
  Object.assign(envelope.payload, { discipline, observationId: `gather-${sequence}`, source: { kind, name, objectId, npcId } })
  envelope.payload.context.location = { mapId: 1436, zone: 'Westfall', x: 0.1234, y: 0.4567,
    coordinateSystem: 'ui_map_normalized', positionKind: 'player_at_cast', ...location }
  return upload(envelope, `gathering_loot:${sequence}`, options)
}

// Many stored facts at once: one per row of `count`, on consecutive cells.
function insertFacts({ count, discipline, kind, name = "''", sourceId = 'NULL', instance = 'NULL', contributor = "'bulk'", x = '(n % 50 + 0.5) / 50.0', y = '(n / 50 % 50 + 0.5) / 50.0', activity = 'harvest' }) {
  sequence += 1
  withGuildTransaction((db) => db.exec(`WITH RECURSIVE numbered(n) AS (VALUES(0) UNION ALL SELECT n + 1 FROM numbered WHERE n < ${count - 1})
    INSERT INTO game_loot_observations (observation_key, contributor_key, game_build, locale, activity, discipline, source_kind, source_id,
      source_name, instance_id, instance_name, map_id, zone, x, y, position_kind, captured_at)
    SELECT 'bulk-${sequence}-' || n, ${contributor}, '70338', 'en_US', '${activity}', '${discipline}', '${kind}', ${sourceId},
      ${name}, ${instance}, '', 1436, 'Westfall', ${x}, ${y}, 'player_at_cast', '' FROM numbered`))
}

const keys = (response) => response.json.sources.map((source) => source.sourceKey)
const point = (response, sourceKey) => response.json.points.find((entry) => entry.sourceKey === sourceKey)

test("one player's herb, ore and fishing pool reach both maps, coarsely and anonymously", () => withHttpApp(async ({ request }) => {
  gather({ discipline: 'herbalism', kind: 'herb_node', name: 'Peacebloom', objectId: 1617 })
  gather({ discipline: 'mining', kind: 'ore_vein', name: 'Copper Vein', objectId: 1731 })
  gather({ discipline: 'fishing', kind: 'fishing_pool', name: 'Oily Blackmouth School', objectId: 180582 })
  const expected = ['fishing:fishing-pool:oily-blackmouth-school:map-1436', 'herbalism:herb-node:peacebloom', 'mining:ore-vein:copper-vein']

  const guest = await request(PUBLIC_MAP)
  assert.deepEqual(keys(guest).sort(), expected)
  for (const key of expected) assert.deepEqual(point(guest, key), { sourceKey: key, mapId: 1436, x: 0.13, y: 0.45, observations: 1 })
  const details = await request(`${PUBLIC_SOURCE}/${expected[1]}?map=1436`)
  assert.equal(details.json.source.name, 'Peacebloom')
  assert.ok(details.json.outputs.length > 0)
  const signedIn = await request('/api/intelligence/farming/map', { persona: 'member' })
  assert.deepEqual(keys(signedIn).sort(), expected)
  for (const key of expected) assert.ok(point(signedIn, key), key)

  for (const response of [guest, details]) {
    assert.doesNotMatch(response.text, /0\.1234|0\.4567|contributor|captured|member|character|device|realm|observationId/i)
    assert.equal(response.text.includes(memberIds.member), false)
  }
}))

test('what shows where a player was still needs three contributors', () => withHttpApp(async ({ request }) => {
  const water = { discipline: 'fishing', kind: 'fishing_water', name: 'Open Water' }
  const skinned = { discipline: 'skinning', kind: 'creature', name: 'Privatename', npcId: 1508 }
  const corpse = () => insertFacts({ count: 1, discipline: 'loot', kind: 'creature', activity: 'corpse_loot', sourceId: 123, name: "'Privatename'", contributor: `'corpse-${sequence}'` })
  const contributors = [memberIds.member, memberIds.officer, memberIds.owner]
  for (const [index, memberId] of contributors.entries()) {
    const before = await request(PUBLIC_MAP)
    assert.deepEqual([before.json.sources, before.json.points, before.json.zones], [[], [], []], `${index} contributors`)
    assert.doesNotMatch(before.text, /privatename/i)
    for (const key of ['skinning:creature:privatename', 'fishing:fishing-water:map-1436', 'loot:creature:npc-123']) {
      assert.equal((await request(`${PUBLIC_SOURCE}/${key}`)).status, 404, key)
    }
    gather({ ...water, memberId })
    gather({ ...skinned, memberId })
    // The same player again adds nothing.
    gather({ ...water, memberId })
    gather({ ...skinned, memberId })
    corpse()
  }
  const after = await request(PUBLIC_MAP)
  assert.equal(after.json.sources.length, 3)
  assert.equal(after.json.points.length, 3)
}))

test('item pages show where fixed resources are, and still protect where players were', () => withHttpApp(async ({ request }) => {
  gather({ discipline: 'herbalism', kind: 'herb_node', name: 'Peacebloom', objectId: 1617 })
  gather({ discipline: 'skinning', kind: 'creature', name: 'Wolf', npcId: 1508, location: { x: 0.9, y: 0.9 } })
  const { item_id: itemId, game_build: build, locale } = withGuildDatabase((db) => db.prepare(`SELECT out.item_id, o.game_build, o.locale
    FROM game_loot_outputs out JOIN game_loot_observations o ON o.id = out.observation_id WHERE o.discipline = 'herbalism' LIMIT 1`).get())
  const response = await request(`/api/game-data/v1/items/${itemId}?build=${build}&locale=${locale}`)
  assert.equal(response.status, 200, response.text)
  assert.deepEqual(response.json.locations.map((row) => [row.discipline, row.x, row.y]), [['herbalism', 0.13, 0.45]])
}))

test('busy combat and dungeons cannot push resources off the public map', () => withHttpApp(async ({ request }) => {
  gather({ discipline: 'herbalism', kind: 'herb_node', name: 'Peacebloom', objectId: 1617 })
  insertFacts({ count: 30000, discipline: 'loot', kind: 'creature', activity: 'corpse_loot', sourceId: '1 + n % 400', contributor: "'c' || (n / 400 % 3)" })
  insertFacts({ count: 30000, discipline: 'herbalism', kind: 'herb-node', name: "'Dungeon Herb'", instance: 36 })
  for (const query of ['', '?discipline=herbalism', '?source=herbalism:herb-node:peacebloom', '?q=Peacebloom']) {
    const response = await request(`${PUBLIC_MAP}${query}`)
    assert.ok(point(response, 'herbalism:herb-node:peacebloom'), query)
    assert.equal(response.text.includes('Dungeon Herb'), false)
  }
  assert.equal((await request(`${PUBLIC_SOURCE}/herbalism:herb-node:peacebloom`)).status, 200)
  // Pages cover the map with a notice when results are cut. Older observations
  // outside the sample are not that: searching would not bring them back.
  assert.equal((await request(`${PUBLIC_MAP}?discipline=herbalism`)).json.truncated, false)
}))

test('a common resource cannot use up every spot on either map', () => withHttpApp(async ({ request }) => {
  insertFacts({ count: 2500, discipline: 'herbalism', kind: 'herb-node', name: "'Common Herb'" })
  insertFacts({ count: 2500, discipline: 'herbalism', kind: 'herb-node', name: "'Common Herb'" })
  for (let map = 0; map < 3; map += 1) {
    insertFacts({ count: 5000, discipline: 'mining', kind: 'ore-vein', name: `'Common Ore ${map}'` })
    insertFacts({ count: 2500, discipline: 'herbalism', kind: 'herb-node', name: `'Common Herb ${map}'` })
    insertFacts({ count: 2500, discipline: 'herbalism', kind: 'herb-node', name: `'Common Herb ${map}'` })
  }
  gather({ discipline: 'herbalism', kind: 'herb_node', name: 'Rare Herb', objectId: 5 })
  const guest = await request(PUBLIC_MAP)
  assert.ok(point(guest, 'herbalism:herb-node:rare-herb'))
  assert.ok(guest.json.points.length <= 5000)

  const copies = (name, count) => withGuildTransaction((db) => db.exec(`WITH RECURSIVE numbered(n) AS (VALUES(0) UNION ALL SELECT n + 1 FROM numbered WHERE n < ${count - 1})
    INSERT INTO economic_observations SELECT ${withGuildDatabase((d) => d.prepare("PRAGMA table_info(economic_observations)").all()).map(({ name: column }) => ({
    id: 'NULL', record_id: 'NULL', observation_key: `'${name}-' || n`, source_key: `'herbalism:herb-node:${name}'`, x: '(n / 2 % 100) / 200.0', y: '(n / 2 / 100) / 200.0' }[column] ?? column)).join(', ')}
    FROM numbered, (SELECT * FROM economic_observations ORDER BY id LIMIT 1)`))
  copies('everywhere', 1000)
  const signedIn = await request('/api/intelligence/farming/map?limit=100', { persona: 'member' })
  assert.equal(signedIn.json.points.length, 100)
  assert.equal(signedIn.json.truncated, true)
  assert.ok(point(signedIn, 'herbalism:herb-node:rare-herb'))
}))

test('many creatures cannot crowd resources out of the public source list', () => withHttpApp(async ({ request }) => {
  insertFacts({ count: 9000, discipline: 'loot', kind: 'creature', activity: 'corpse_loot', sourceId: '1 + n % 1000', contributor: "'c' || (n / 1000 % 3)" })
  gather({ discipline: 'mining', kind: 'ore_vein', name: 'Rare Ore', objectId: 7 })
  const response = await request(PUBLIC_MAP)
  assert.ok(keys(response).includes('mining:ore-vein:rare-ore'))
  assert.equal(response.json.sources.length, 300)
}))

test('an unnamed herb or vein joins the named resource with the same object', () => withHttpApp(async ({ request }) => {
  gather({ discipline: 'herbalism', kind: 'herb_node', name: 'Peacebloom', objectId: 1617 })
  gather({ discipline: 'herbalism', kind: 'herb_node', objectId: 1617, location: { x: 0.5, y: 0.5 } })
  // A vein that shares the object ID is another resource.
  gather({ discipline: 'mining', kind: 'ore_vein', objectId: 1617 })
  for (const response of [await request(PUBLIC_MAP), await request('/api/intelligence/farming/map', { persona: 'member' })]) {
    assert.deepEqual(keys(response).sort(), ['herbalism:herb-node:peacebloom', 'mining:ore-vein:object-1617'])
    assert.equal(response.json.points.filter((entry) => entry.sourceKey === 'herbalism:herb-node:peacebloom').length, 2)
  }
  assert.equal((await request(`${PUBLIC_SOURCE}/herbalism:herb-node:peacebloom`)).json.summary.observations, 2)
}))

test("a corpse first seen without a position takes it from the same player's later report, never another's", () => withHttpApp(async () => {
  const report = (location, options) => {
    const envelope = structuredClone(mob)
    envelope.payload.context.location = location
    return upload(envelope, `mob_loot:rook:${envelope.payload.source.guid}`, options)
  }
  const at = (x) => ({ mapId: 1436, zone: 'Westfall', x, y: 0.5, coordinateSystem: 'ui_map_normalized', positionKind: 'player_at_loot' })
  const stored = () => withGuildDatabase((db) => ({ ...db.prepare('SELECT map_id, zone, x, y, position_kind FROM game_loot_observations').get() }))
  report({ zone: 'Unknown' })
  assert.equal(stored().x, null)
  report(at(0.9), { memberId: memberIds.officer })
  assert.equal(stored().x, null, "another player's position would break the contributor count")
  report(at(0.25), { revision: 2 })
  assert.deepEqual(stored(), { map_id: 1436, zone: 'Westfall', x: 0.25, y: 0.5, position_kind: 'player_at_loot' })
  report(at(0.75), { revision: 3 })
  assert.equal(stored().x, 0.25, 'a known position is kept')
}))
