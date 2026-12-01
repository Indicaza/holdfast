import assert from 'node:assert/strict'
import test from 'node:test'

import { auctionHref, collectionText, chartGaps, chartSegments, formatAge, formatChange, formatCoins, formatCoinsShort, formatDayLabel, isBlankState, niceMax, postingSuggestion, rarityList, rarityValue, readAuctionState, readRecentSearches, rememberSearch, resolutionLabel, resolveMarket, rollingMedian, seriesSummary, storeAuctionQuery, storedAuctionQuery, timeTicks, updatesText } from '../src/Market/marketFormat.js'

function memoryStorage() {
  const values = new Map()
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)) }
}

test('auction state round-trips through the URL and drops defaults', () => {
  const href = auctionHref({ tab: 'browse', market: 'api:us:house-113', q: 'linen', rarity: '2,3', minLevel: '10', below: true, sort: 'price', dir: 'desc', page: 2, item: 2589,
    key: 'i:2589', range: '7d', stack: false }, 'us:normal')
  assert.equal(href, '/dashboard/auctions?server=us%3Anormal&market=api%3Aus%3Ahouse-113&q=linen&rarity=2%2C3&minLevel=10&below=1&sort=price&dir=desc&page=2&item=2589&key=i%3A2589')
  const state = readAuctionState(href.split('?')[1])
  assert.equal(state.tab, 'browse')
  assert.equal(state.item, 2589)
  assert.equal(state.page, 2)
  assert.equal(state.below, true)
  assert.equal(state.rarity, '2,3')
  assert.equal(state.key, 'i:2589')
  assert.equal(readAuctionState('tab=evil&sort=drop&page=-3').tab, 'browse')
  assert.equal(readAuctionState('sort=drop').sort, '', 'an unknown sort lets the server choose (relevance or name)')
  assert.equal(readAuctionState('listed=1').listed, true)
  assert.equal(auctionHref({ tab: 'browse', listed: false, sort: '' }), '/dashboard/auctions', 'defaults stay out of the link')
  assert.equal(readAuctionState(`q=${'x'.repeat(300)}`).q.length, 100)
  assert.equal(readAuctionState('category=trade-goods&sub=metal-stone').sub, 'metal-stone')
  assert.equal(readAuctionState('page=-3').page, 1)
  assert.equal(readAuctionState('key=DROP TABLE').key, '', 'variant keys are validated')
  assert.equal(readAuctionState('minLevel=abc').minLevel, '')
  assert.equal(readAuctionState('rarity=9').rarity, '', 'unknown rarities are ignored')
  assert.equal(readAuctionState('rarity=4,1').rarity, '1,4')
  assert.equal(readAuctionState('rarity=0,1,2,3,4,5').rarity, '', 'all checked is the default')
  assert.equal(readAuctionState('rarity=none').rarity, 'none')
  assert.equal(readAuctionState('quality=3').rarity, '3,4,5', 'an old "Rare and better" link')
  assert.equal(readAuctionState('quality=9').rarity, '')
  assert.deepEqual(rarityList(''), ['0', '1', '2', '3', '4', '5'])
  assert.deepEqual(rarityList('none'), [])
  assert.equal(rarityValue(['5', '3']), '3,5')
  for (const old of ['sell', 'appraiser', 'buy']) assert.equal(readAuctionState(`tab=${old}`).tab, 'browse', `tab=${old}: legacy market links open Browse`)
  assert.equal(readAuctionState('tab=shopping&list=12&add=2770').list, '12')
  assert.equal(readAuctionState('tab=lists').tab, 'shopping')
  assert.equal(readAuctionState('tab=shopping&list=someone&add=invalid').add, '')
  assert.equal(auctionHref({ tab: 'shopping', list: '12', add: '2770' }), '/dashboard/auctions?tab=shopping&list=12&add=2770')
  assert.equal(readAuctionState('tab=diagnostics').tab, 'diagnostics')
  assert.equal(readAuctionState('tab=history&item=2589').tab, 'history')
  assert.equal(readAuctionState('tab=favorites').tab, 'browse')
  assert.equal(readAuctionState('sel=i%3A2589%3As-1081').sel, 'i:2589:s-1081', 'the selected row is kept in the link')
  assert.equal(readAuctionState('sel=c%3A4319').sel, 'c:4319')
  assert.equal(readAuctionState('sel=x%3Abad').sel, '', 'selections are validated')
  assert.equal(readAuctionState('category=armor&sub=mail&slot=chest').slot, 'chest')
  assert.equal(auctionHref({ tab: 'buy' }), '/dashboard/auctions', 'the old default tab is the new default')
  assert.equal(auctionHref(), '/dashboard/auctions')
})

test('the last search is remembered and restored only for a blank visit', () => {
  const storage = memoryStorage()
  assert.equal(isBlankState(''), true)
  assert.equal(isBlankState('market=api%3Aus%3Ahouse-113'), true, 'a market alone is still a blank visit')
  assert.equal(isBlankState('q=linen'), false)
  storeAuctionQuery('server=us&market=game%3Aus%3Arp-pvp%3Ahorde&q=linen&page=2', storage)
  assert.equal(storedAuctionQuery(storage), 'q=linen&page=2', 'the server is not remembered with the search')
})

test('coins, ages and changes read like the game', () => {
  assert.equal(formatCoins(1234567), '123g 45s 67c')
  assert.equal(formatCoins(505), '5s 5c')
  assert.equal(formatCoins(-99), '−99c')
  assert.equal(formatCoins(null), '—', 'unknown is not zero')
  assert.equal(formatAge(30), 'just now')
  assert.equal(formatAge(7200), '2 h ago')
  assert.equal(formatAge(null), 'never')
  assert.deepEqual(formatChange(-12.34), { text: '−12.3%', direction: 'down' })
  assert.equal(formatChange(null), null)
})

test('posting suggestion undercuts by a copper but never below vendor value', () => {
  assert.deepEqual(postingSuggestion({ minUnitBuyout: 500, sellPrice: 100 }), { unitPrice: 499, belowVendor: false })
  assert.deepEqual(postingSuggestion({ minUnitBuyout: 50, sellPrice: 100 }), { unitPrice: 100, belowVendor: true })
  assert.equal(postingSuggestion({ minUnitBuyout: null, typicalUnitBuyout: null }), null)
})

test('market choice: URL, then remembered, then freshest with data', () => {
  const markets = [{ marketKey: 'a', items: 0, lastSnapshotAt: 9 }, { marketKey: 'b', items: 5, lastSnapshotAt: 5 }, { marketKey: 'c', items: 3, lastSnapshotAt: 8 }]
  assert.equal(resolveMarket(markets, 'b', 'c'), 'b')
  assert.equal(resolveMarket(markets, 'zzz', 'c'), 'c')
  assert.equal(resolveMarket(markets, '', ''), 'c')
  assert.equal(resolveMarket([], '', ''), '')
})

test('recent searches are bounded and deduplicated', () => {
  const storage = memoryStorage()
  for (let index = 0; index < 12; index += 1) rememberSearch(`item ${index}`, storage)
  rememberSearch('ITEM 11', storage)
  const recent = readRecentSearches(storage)
  assert.equal(recent.length, 8)
  assert.equal(recent[0], 'ITEM 11')
  assert.equal(recent.filter((entry) => entry.toLowerCase() === 'item 11').length, 1)
})

test('chart lines break at gaps and missing values; nothing is drawn across them', () => {
  const points = [{ t: 0, min: 10 }, { t: 3600, min: 12 }, { t: 7200, min: null }, { t: 10800, min: 11 }, { t: 50000, min: 9 }]
  assert.deepEqual(chartSegments(points, 'min', 9000).map((segment) => segment.map((point) => point.t)), [[0, 3600], [10800], [50000]])
  assert.deepEqual(chartGaps(points, 9000), [[10800, 50000]])
  assert.deepEqual(chartSegments([], 'min', 1), [])
})

test('rolling median uses observed points only and needs three of them', () => {
  const points = [{ t: 0, typical: 100 }, { t: 1, typical: 300 }, { t: 2, typical: 200 }, { t: 100, typical: 50 }]
  assert.deepEqual(rollingMedian(points, 10).map((point) => point.median), [null, null, 200, null])
})

test('axes: time ticks on whole steps, round maxima, short coin labels', () => {
  const { step, ticks } = timeTicks(0, 7 * 86400, 7)
  assert.equal(step, 86400)
  assert.ok(ticks.length >= 6 && ticks.length <= 8)
  assert.deepEqual(timeTicks(10, 5).ticks, [])
  assert.equal(niceMax(173), 200)
  assert.equal(niceMax(0), 1)
  assert.equal(formatCoinsShort(123456), '12g')
  assert.equal(formatCoinsShort(45000), '4.5g')
  assert.equal(formatCoinsShort(850), '9s')
  assert.equal(formatCoinsShort(35), '35c')
  assert.equal(formatCoinsShort(null), '')
})

test('series summary describes the visible window', () => {
  assert.deepEqual(seriesSummary([{ typical: 100 }, { typical: null, min: 80 }, { typical: 150 }]), { first: 100, last: 150, low: 80, high: 150, observations: 3, changePct: 50 })
  assert.equal(seriesSummary([]), null)
})

test('history points are labelled by their resolution, months included', () => {
  assert.equal(formatDayLabel('2026-11-08'), 'Nov 8')
  assert.equal(formatDayLabel('2026-11-02', 'week'), 'Week of Nov 2')
  assert.equal(formatDayLabel('2026-11-01', 'month'), 'Nov 2026')
  assert.deepEqual(['hour', 'day', 'week', 'month'].map(resolutionLabel), ['hourly', 'daily', 'weekly', 'monthly'])
})

test('collection status reads as collecting, paused (and by whom) or stale since a time', () => {
  const now = 1_800_000_000
  assert.equal(collectionText(null, now), null)
  assert.deepEqual(collectionText({ state: 'collecting', lastObservedAt: now - 600 }, now), { text: 'Collecting', warn: false })
  assert.deepEqual(collectionText({ state: 'paused_by_admin', reason: 'kill_switch', lastObservedAt: now - 600 }, now),
    { text: 'Collection paused by an administrator (all Auction House ingestion stopped)', warn: true })
  assert.deepEqual(collectionText({ state: 'paused_by_admin', reason: 'source_disabled' }, now), { text: 'Collection paused by an administrator', warn: true })
  assert.deepEqual(collectionText({ state: 'paused_by_storage', reason: 'low_disk' }, now), { text: 'Collection paused by storage protection', warn: true })
  assert.deepEqual(collectionText({ state: 'paused_by_archive_hold' }, now), { text: 'Collection paused while history is archived', warn: true })
  assert.deepEqual(collectionText({ state: 'not_in_rollout' }, now), { text: 'Not collected for this house yet', warn: true })
  const stale = collectionText({ state: 'stale', lastObservedAt: now - 3 * 86400, staleSince: now - 2 * 86400 }, now)
  assert.equal(stale.warn, true)
  assert.match(stale.text, /^Stale since /)
  assert.equal(collectionText({ state: 'stale', lastObservedAt: null }, now).text, 'No observations yet')
  for (const state of ['collecting', 'paused_by_admin', 'paused_by_storage', 'stale', 'not_in_rollout', 'not_configured']) {
    assert.doesNotMatch(collectionText({ state }, now).text, /\bsales?\b|\bsold\b/i)
  }
})

test('players get a short update status, without the administrator\'s reason', () => {
  assert.equal(updatesText(null), null)
  for (const state of ['collecting', 'stale']) assert.equal(updatesText({ state }), null)
  for (const state of ['paused_by_admin', 'paused_by_storage', 'paused_by_archive_hold']) {
    assert.equal(updatesText({ state, reason: 'kill_switch' }), 'Updates paused')
  }
  assert.equal(updatesText({ state: 'not_in_rollout' }), 'Updates not started')
  for (const state of ['not_configured', 'something_new']) assert.equal(updatesText({ state }), 'Updates unavailable')
})
