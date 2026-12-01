import test from 'node:test'
import assert from 'node:assert/strict'

import {
  bestPlacesToFarm,
  confidenceRank,
  paletteEntries,
  rateScale,
  sortSources,
  sourceHref,
} from '../src/Player/exploreModel.js'

const lichen = { itemKey: 'item:1', itemId: 1, name: 'Frilled Lichen', qualityId: 2 }
const thistle = { itemKey: 'item:2', itemId: 2, name: 'Swiftthistle', qualityId: 1 }

function source(name, drops, extra = {}) {
  return { sourceKey: `herbalism:herb-node:${name.toLowerCase()}`, name, discipline: 'herbalism', observations: 100, primaryZone: 'Elwynn Forest', drops, ...extra }
}

test('confidence ranks low to very high, unknown as low', () => {
  assert.deepEqual(['low', 'medium', 'high', 'very_high', undefined].map(confidenceRank), [0, 1, 2, 3, 0])
})

test('best places to farm: a thin sample never outranks a trustworthy rate', () => {
  const rows = bestPlacesToFarm([
    source('Kingsblood', [{ ...lichen, rate: 0.07, confidence: 'low', observations: 14 }]),
    source('Earthroot', [{ ...lichen, rate: 0.047, confidence: 'high', observations: 900 }]),
    source('Peacebloom', [{ ...lichen, rate: 0.024, confidence: 'very_high', observations: 8000 }, { ...thistle, rate: 0.08, confidence: 'high' }]),
  ])
  assert.deepEqual(rows.map((row) => row.item.name), ['Frilled Lichen', 'Swiftthistle'], 'higher quality first')
  assert.equal(rows[0].best.source.name, 'Earthroot')
  assert.deepEqual(rows[0].places.map((place) => place.source.name), ['Earthroot', 'Peacebloom', 'Kingsblood'])
  assert.deepEqual(bestPlacesToFarm([source('Empty', [])]), [])
})

test('rate scale covers every likely range and is never zero', () => {
  assert.equal(rateScale([{ rate: 0.02, high: 0.03 }, { rate: 0.05, high: 0.04 }]), 0.05)
  assert.equal(rateScale([]), 1)
  assert.equal(rateScale([{ rate: 1, high: 1.2 }]), 1)
})

test('sources sort by any column, ties by name', () => {
  const sources = [
    source('Silverleaf', [{ rate: 0.02 }], { observations: 50, primaryZone: 'Teldrassil', lastObservedAt: '2026-10-02T00:00:00Z' }),
    source('Briarthorn', [{ rate: 0.07 }], { observations: 50, primaryZone: 'Ashenvale', lastObservedAt: '2026-10-05T00:00:00Z' }),
    source('Peacebloom', [], { observations: 80, primaryZone: 'Durotar', lastObservedAt: '2026-10-01T00:00:00Z', matches: [{ rate: 0.5 }] }),
  ]
  const names = (key, direction) => sortSources(sources, { key, direction }).map((entry) => entry.name)
  assert.deepEqual(names('observations', 'desc'), ['Peacebloom', 'Briarthorn', 'Silverleaf'])
  assert.deepEqual(names('name', 'asc'), ['Briarthorn', 'Peacebloom', 'Silverleaf'])
  assert.deepEqual(names('zone', 'asc'), ['Briarthorn', 'Peacebloom', 'Silverleaf'])
  assert.deepEqual(names('chance', 'desc'), ['Peacebloom', 'Briarthorn', 'Silverleaf'], 'a searched item ranks by its own rate')
  assert.deepEqual(names('recent', 'desc'), ['Briarthorn', 'Silverleaf', 'Peacebloom'])
})

test('a source link opens its page in Drop rates, keeping the item and server', () => {
  const previous = globalThis.location
  globalThis.location = { search: '?server=us%3Adoomhowl' }
  try {
    assert.equal(sourceHref('herbalism:herb-node:peacebloom', { item: 'item:1' }), '/map?source=herbalism%3Aherb-node%3Apeacebloom&item=item%3A1&server=us%3Adoomhowl&view=drops')
  } finally {
    globalThis.location = previous
  }
  assert.equal(sourceHref('mining:ore-vein:copper'), '/map?source=mining%3Aore-vein%3Acopper&view=drops')
})

test('the palette lists items, then resources, creatures, characters and pages', () => {
  const sources = [
    source('Peacebloom', [], { matches: [{ ...lichen, rate: 0.024 }] }),
    source('Earthroot', [], { matches: [{ ...lichen, rate: 0.047 }] }),
    { sourceKey: 'loot:creature:npc-30', name: 'Lichen Spider', discipline: 'loot', creatureType: 'beast', observations: 3, zones: 2 },
  ]
  const items = [{ itemId: 99, name: 'Lichen Salve', category: ['Consumables', 'Potions'] }]
  const characters = [{ id: 'c1', name: 'Lichenna', className: 'Druid', level: 20 }, { id: 'c2', name: 'Mira', className: 'Rogue' }]
  const views = [{ id: 'farming', label: 'Drop rates', description: 'Every node', href: '/dashboard/farming' }]
  const entries = paletteEntries({ query: 'lichen', sources, items, itemHref: (item) => `/items/${item.itemId}`, characters, views })
  assert.deepEqual(entries.map((entry) => entry.group), ['Items', 'Items', 'Items', 'Resources', 'Resources', 'Creatures', 'Your characters'])
  assert.deepEqual(entries.map((entry) => entry.kind), ['item', 'item', 'item', 'resource', 'resource', 'creature', 'character'])
  assert.equal(entries[0].detail, '4.70% from Earthroot · Elwynn Forest')
  assert.match(entries[0].href, /source=herbalism%3Aherb-node%3Aearthroot&item=item%3A1/)
  assert.equal(entries[2].href, '/items/99')
  assert.equal(entries[2].detail, 'Consumables · Potions')
  assert.equal(entries[3].type, 'Herb')
  // Drop rates do not cover creatures' loot, so they open on the map.
  assert.equal(entries[5].href, '/map?resource=loot%3Acreature%3Anpc-30')
  assert.equal(entries[5].detail, 'Beast · 2 zones · 3 loots')
  assert.equal(entries[6].character.id, 'c1')

  const idle = paletteEntries({ query: '', sources: sources.slice(0, 2), characters, views })
  assert.deepEqual(idle.map((entry) => entry.group), ['Most observed', 'Most observed', 'Your characters', 'Your characters', 'Go to'])
})

test('the palette opens every source on the map for a guest, and matches pages before the server answers', () => {
  const views = [{ id: 'map', label: 'World Atlas', href: '/map' }, { id: 'items', label: 'Item Catalog', href: '/items' }]
  const [vein] = paletteEntries({ query: 'copper', sources: [{ sourceKey: 'mining:ore-vein:copper-vein', name: 'Copper Vein', discipline: 'mining', observations: 1 }], publicData: true })
  assert.equal(vein.href, '/map?resource=mining%3Aore-vein%3Acopper-vein')
  assert.equal(vein.type, 'Vein')

  const typing = paletteEntries({ query: 'atlas', remoteQuery: null, views })
  assert.deepEqual(typing.map((entry) => entry.label), ['World Atlas'])
})
