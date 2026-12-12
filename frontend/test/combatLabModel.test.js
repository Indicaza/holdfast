import test from 'node:test'
import assert from 'node:assert/strict'

import {
  abilityRows,
  apiErrorMessage,
  bridgeHint,
  caveatLabel,
  completenessCaveats,
  encounterRowView,
  formatCopper,
  formatDuration,
  frontierRows,
  goldToCopper,
  metricRows,
  pollDelay,
  provenanceLabel,
  simulationSupport,
  sourceLabel,
  trendText,
  usefulLevelsText,
  wishlistSummary,
} from '../src/Player/CombatLab/combatLabModel.js'

test('gold typed by the player becomes whole copper, or null', () => {
  assert.equal(goldToCopper('150'), 1_500_000)
  assert.equal(goldToCopper(' 12.5 '), 125_000)
  assert.equal(goldToCopper('1,000'), 10_000_000)
  assert.equal(goldToCopper('0.0001'), 1)
  assert.equal(goldToCopper('0'), 0)
  for (const bad of ['', '-5', 'abc', '1e3', '12.34567', '10000001']) assert.equal(goldToCopper(bad), null, bad)
})

test('copper reads as coins without leading zero coins', () => {
  assert.equal(formatCopper(950_000), '95g')
  assert.equal(formatCopper(1_234_567), '123g 45s 67c')
  assert.equal(formatCopper(120_005), '12g 0s 5c')
  assert.equal(formatCopper(4_500), '45s')
  assert.equal(formatCopper(7), '7c')
  assert.equal(formatCopper(0), '0c')
  assert.equal(formatCopper(null), null)
})

test('provenance labels say where a number comes from', () => {
  assert.equal(provenanceLabel('observed'), 'Observed')
  assert.equal(provenanceLabel('estimated'), 'Estimate')
  assert.equal(provenanceLabel('simulated'), 'Simulated')
  assert.equal(provenanceLabel('reference'), 'Reference')
  assert.equal(provenanceLabel('bogus'), 'Unknown source')
})

test('an encounter row maps to the history list and says when its log is partial', () => {
  const row = encounterRowView({
    encounterKey: 'ce-1', startedAt: '2026-12-01T20:00:00Z', durationMs: 96_400, kind: 'boss', outcome: 'wipe',
    encounter: { encounterId: 484, name: 'Baron Rivendare' }, zone: { instanceId: 329, name: 'Stratholme' },
    rates: { dps: 322, hps: 0, dtps: 731 }, totals: { deaths: 1 }, player: { level: 60 },
    completeness: { missingStart: false, missingEnd: true, playerIdentified: true },
  })
  assert.equal(row.title, 'Baron Rivendare')
  assert.equal(row.where, 'Stratholme')
  assert.equal(row.kindLabel, 'Boss')
  assert.equal(row.outcomeLabel, 'Wipe')
  assert.equal(row.outcomeTone, 'bad')
  assert.equal(row.duration, '1:36')
  assert.deepEqual([row.dps, row.hps, row.dtps, row.deaths], [322, 0, 731, 1])
  assert.equal(row.complete, false)

  const trash = encounterRowView({ encounterKey: 'ce-2', kind: 'dungeon_trash', outcome: 'victory', durationMs: 4000, zone: { name: 'Scholomance' } })
  assert.equal(trash.title, 'Scholomance')
  assert.equal(trash.where, null)
  assert.equal(trash.duration, '4 s')
  assert.equal(trash.dps, null, 'a missing rate stays missing')
  assert.equal(encounterRowView({ kind: 'mystery' }).title, 'Other')
})

test('durations, trends and completeness are plain words', () => {
  assert.equal(formatDuration(3_725_000), '1:02:05')
  assert.equal(formatDuration(undefined), '—')
  assert.equal(trendText({ previousCount: 3, dpsP50ChangePct: 16, direction: 'up' }, 30), '+16% median DPS vs the 30 days before (3 fights)')
  assert.equal(trendText({ previousCount: 1, dpsP50ChangePct: -2, direction: 'flat' }), '−2% median DPS (flat) vs the 30 days before (1 fight)')
  assert.equal(trendText({ previousCount: 0 }, 30), 'No fights in the 30 days before to compare with.')
  assert.deepEqual(completenessCaveats({ missingStart: false, missingEnd: false, advanced: true, playerIdentified: true, linesUnparsed: 0, truncated: 0 }), [])
  assert.deepEqual(completenessCaveats({ missingStart: true, advanced: false, linesUnparsed: 1, truncated: 3 }), [
    'The log starts after the fight began.', 'Advanced combat logging was off, so some details are missing.',
    '1 log line could not be read.', '3 entries were cut to fit the summary.',
  ])
  const rows = abilityRows([{ spellId: 6603, name: 'Melee', hits: 10, crits: 2, damage: 300 }, { spellId: 23925, name: '', hits: 0, damage: 100 }])
  assert.equal(rows[0].critPct, 20)
  assert.equal(rows[0].share, 0.75)
  assert.equal(rows[1].name, 'Spell 23925')
  assert.equal(rows[1].critPct, null)
})

test('upgrade sources, caveats and the frontier read like the game', () => {
  assert.equal(sourceLabel({ kind: 'auction', seenAgo: 'seen 3 h ago' }), 'Auction House · seen 3 h ago')
  assert.equal(sourceLabel({ kind: 'auction_typical', seenAgo: 'last seen 2 d ago' }), 'Auction House · typical price (last seen 2 d ago)')
  assert.equal(sourceLabel({ kind: 'dungeon', data: { where: 'Stratholme — Baron Rivendare' } }), 'Dungeon drop · Baron Rivendare, Stratholme')
  assert.equal(sourceLabel({ kind: 'quest', data: { where: 'The Key to Scholomance' } }), 'Quest reward · The Key to Scholomance')
  assert.equal(sourceLabel(null), 'Source unknown')
  assert.equal(caveatLabel('listing_may_be_gone'), 'The listing may be gone')
  assert.equal(caveatLabel('some_new_code'), 'Some new code')
  assert.equal(usefulLevelsText({ lifetimeLevels: null }), 'At the level cap')
  assert.equal(usefulLevelsText({ lifetimeLevels: 1, usableAt: 48 }), '1 level from 48')
  const rows = frontierRows([{ costCopper: 60_000, value: 19.2, itemIds: [11662] }, { costCopper: 180_000, value: 76.8, itemIds: [9479, 7] }], new Map([[11662, 'Ban\'thok Sash'], [9479, 'Embrace of the Lycan']]))
  assert.deepEqual(rows.map((row) => [row.cost, row.width, row.items]), [['6g', 25, ['Ban\'thok Sash']], ['18g', 100, ['Embrace of the Lycan', 'Item 7']]])
  assert.equal(wishlistSummary([{ itemId: 1, status: 'added' }, { itemId: 2, status: 'limit_exceeded' }], new Map([[2, 'Cape']])),
    'Added 1 item to the wishlist. Cape: the wishlist is full.')
})

test('simulation: who is supported, polling and Bridge explanations', () => {
  assert.equal(simulationSupport({ name: 'Casey', className: 'Warrior', level: 60 }).supported, true)
  assert.match(simulationSupport({ name: 'Mira', className: 'Rogue', level: 31 }).reason, /level 60 Warriors only/)
  assert.match(simulationSupport({ name: 'Corwin', className: 'Warrior', level: 46 }).reason, /level 60 only; Corwin is level 46/)
  assert.match(simulationSupport({ name: 'Owen', className: 'Paladin', level: 60 }).reason, /Warriors only/)
  assert.equal(pollDelay({ pollAfterMs: 15_000 }), 15_000)
  assert.equal(pollDelay({ pollAfterMs: 50 }), 1_000)
  assert.equal(pollDelay({ pollAfterMs: null }), null)
  assert.match(bridgeHint({ status: 'expired', error: { code: 'bridge_offline' } }), /gw sim install/)
  assert.match(bridgeHint({ status: 'failed', error: { code: 'engine_not_installed' } }), /not installed/)
  assert.equal(bridgeHint({ status: 'completed' }), '')
  assert.deepEqual(metricRows({ metrics: { threat: { mean: 410.2, stdev: 30 }, dps: { mean: 350.5, stdev: 22.1 } } }).map((row) => row.label), ['DPS', 'Threat per second'])
})

test('API errors show the server message, not an object', () => {
  assert.equal(apiErrorMessage({ status: 404, body: { error: { code: 'no_data', message: 'this character has no synced data yet' } } }), 'This character has no synced data yet')
  assert.equal(apiErrorMessage({ status: 429, body: null }), 'Too many requests right now. Try again in a minute.')
  assert.equal(apiErrorMessage(new Error('x'), 'Fallback'), 'Fallback')
})
