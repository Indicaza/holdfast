import test from 'node:test'
import assert from 'node:assert/strict'

import { authResultMessage } from '../src/Auth/authResult.js'
import { signInReturnTo } from '../src/Auth/returnTo.js'
import { readGuildFeatures, readGuildFeaturesMode } from '../src/Features/guildFeatures.js'
import {
  ALL_SERVERS,
  DASHBOARD_VIEWS,
  characterServerKey,
  charactersByServer,
  dashboardHref,
  onServerKey,
  playerApiUrl,
  resolveServer,
  serverLabel,
  serverParamValue,
  setupSteps,
  storeServer,
  storedServer,
  syncStatusCopy,
  withServer,
} from '../src/Player/playerModel.js'
import { matchRoute } from '../src/routing.js'

const servers = [
  { key: 'us:doomhowl', realm: 'Doomhowl', region: 'US', label: 'Doomhowl', characterCount: 2 },
  { key: 'us:shadowmoon', realm: 'Shadowmoon', region: 'US', label: 'Shadowmoon', characterCount: 1 },
]

function memoryStorage() {
  const values = new Map()
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  }
}

test('signing in from the front or download page returns to the workspace; deep links keep their destination', () => {
  assert.equal(signInReturnTo({ href: 'https://guildweaver.gg/' }), '/dashboard')
  assert.equal(signInReturnTo({ href: 'https://guildweaver.gg/download?auth=cancelled' }), '/dashboard')
  assert.equal(signInReturnTo({ href: 'https://guildweaver.gg/dashboard/farming?server=us%3Adoomhowl' }), '/dashboard/farming?server=us%3Adoomhowl')
  // The bridge's pairing page keeps its code through sign-in.
  assert.equal(signInReturnTo({ href: 'https://guildweaver.gg/guildweaver/connect?code=ABCD-EFGH&auth=failed' }), '/guildweaver/connect?code=ABCD-EFGH')
  assert.equal(signInReturnTo({ href: 'https://guildweaver.gg/items/2589#sources' }), '/items/2589#sources')
})

test('sign-in problems say what happened without guild jargon', () => {
  for (const code of ['cancelled', 'failed', 'invalid-state', 'missing-code', 'connected']) {
    const message = authResultMessage(code)
    assert.ok(message.title && message.intro && message.retry, code)
    assert.doesNotMatch(`${message.title} ${message.intro}`, /holdfast|member|guild|rank|permission/i, code)
  }
  assert.match(authResultMessage('invalid-state').title, /expired/)
  assert.match(authResultMessage('connected', 'error').title, /could not reach/i)
})

test('guild features are off unless the server says otherwise', () => {
  assert.equal(readGuildFeatures(null), false)
  assert.equal(readGuildFeatures({ querySelector: () => null }), false)
  assert.equal(readGuildFeatures({ querySelector: () => ({ getAttribute: () => 'on' }) }), true)
  assert.equal(readGuildFeatures({ querySelector: () => ({ getAttribute: () => 'off' }) }), false)
  const holdfast = { querySelector: () => ({ getAttribute: () => 'holdfast' }) }
  assert.equal(readGuildFeaturesMode(holdfast), 'holdfast')
  assert.equal(readGuildFeatures(holdfast), false, 'Holdfast-only is not full guild features')
})

test('every dashboard view has a real route and keeps the chosen server', () => {
  assert.deepEqual(DASHBOARD_VIEWS.map((view) => view.label), ['Dungeon Journal', 'World Atlas', 'Item Catalog', 'Auction House', 'Characters', 'Combat Lab', 'Settings & Sync', 'About Guildweaver'])
  assert.deepEqual(DASHBOARD_VIEWS.map((view) => view.group), ['explore', 'explore', 'explore', 'explore', 'personal', 'personal', 'personal', 'about'])
  for (const view of DASHBOARD_VIEWS) {
    assert.equal(matchRoute(dashboardHref(view.id))?.section, view.id)
  }
  assert.deepEqual(matchRoute('/map'), { name: 'dashboard', section: 'map' }, 'the map has its own address')
  assert.equal(matchRoute('/dashboard/map'), null)
  assert.equal(dashboardHref('farming', 'us:doomhowl'), '/map?view=drops&server=us%3Adoomhowl')
  assert.equal(dashboardHref('combat-shopping', 'us:doomhowl'), '/dashboard/combat?view=shopping&server=us%3Adoomhowl')
  assert.equal(withServer('/dashboard/characters?character=x#top', 'us:shadowmoon'), '/dashboard/characters?character=x&server=us%3Ashadowmoon#top')
  assert.equal(withServer('/dashboard?server=us%3Adoomhowl', ''), '/dashboard')
  assert.equal(playerApiUrl('craft-finder', 'us:doomhowl', { q: 'potion', empty: '' }), '/api/player/craft-finder?server=us%3Adoomhowl&q=potion')
  assert.equal(playerApiUrl('farming'), '/api/player/farming')
})

test('the server shown is the link\'s, then the remembered one, then the most recent; never one the player lacks', () => {
  assert.equal(resolveServer({ requested: 'us:shadowmoon', stored: 'us:doomhowl', servers }), 'us:shadowmoon')
  assert.equal(resolveServer({ requested: '', stored: 'us:doomhowl', servers }), 'us:doomhowl')
  assert.equal(resolveServer({ requested: 'us:someone-elses', stored: 'us:doomhowl', servers }), 'us:doomhowl')
  // Nothing chosen: the most recently active server (servers come most recent first), not all servers.
  assert.equal(resolveServer({ requested: 'us:someone-elses', stored: '', servers }), 'us:doomhowl')
  assert.equal(resolveServer({ requested: '', stored: 'us:gone', servers }), 'us:doomhowl')
  assert.equal(resolveServer({ requested: '', stored: '', servers: [] }), '')
  assert.equal(resolveServer({ requested: '', stored: '', servers: [{ key: 'unknown' }, ...servers] }), 'us:doomhowl', 'a known realm before unknown')
  assert.equal(resolveServer({ requested: '', stored: '', servers: [{ key: 'unknown' }] }), 'unknown')
  assert.equal(serverLabel(servers, ''), 'All servers')
  assert.equal(serverLabel(servers, 'us:doomhowl'), 'Doomhowl')
})

test('All servers is an explicit choice, in the link and remembered', () => {
  assert.equal(resolveServer({ requested: ALL_SERVERS, stored: 'us:doomhowl', servers }), '')
  assert.equal(resolveServer({ requested: '', stored: ALL_SERVERS, servers }), '')
  assert.equal(resolveServer({ requested: 'us:shadowmoon', stored: ALL_SERVERS, servers }), 'us:shadowmoon')
  assert.equal(serverParamValue(''), 'all')
  assert.equal(serverParamValue('us:doomhowl'), 'us:doomhowl')
  const storage = memoryStorage()
  storeServer('ash', serverParamValue(''), storage)
  assert.equal(resolveServer({ requested: '', stored: storedServer('ash', storage), servers }), '', 'switching to All servers survives a reload')
  storeServer('ash', serverParamValue('us:shadowmoon'), storage)
  assert.equal(resolveServer({ requested: '', stored: storedServer('ash', storage), servers }), 'us:shadowmoon', 'and so does a server')
  assert.equal(withServer('/dashboard/characters', serverParamValue('')), '/dashboard/characters?server=all')
})

test('the remembered server belongs to one account on one browser', () => {
  const storage = memoryStorage()
  storeServer('ash', 'us:doomhowl', storage)
  assert.equal(storedServer('ash', storage), 'us:doomhowl')
  assert.equal(storedServer('bram', storage), '')
  storeServer('ash', '', storage)
  assert.equal(storedServer('ash', storage), '')
  assert.equal(storedServer('', storage), '')
})

test('characters group by server identity, never by name', () => {
  const characters = [
    { id: 'a', name: 'Rook', realm: 'Doomhowl', region: 'US' },
    { id: 'b', name: 'Rook', realm: 'Shadowmoon', region: 'US' },
    { id: 'c', name: 'Fern', realm: 'doomhowl', region: 'us' },
  ]
  assert.equal(characterServerKey(characters[0]), 'us:doomhowl')
  assert.equal(characterServerKey({ realm: '' }), 'unknown')
  const groups = charactersByServer(characters, servers)
  assert.deepEqual(groups.map((group) => [group.server.key, group.characters.map((character) => character.id)]), [
    ['us:doomhowl', ['a', 'c']],
    ['us:shadowmoon', ['b']],
  ])
  assert.deepEqual(characters.filter((character) => onServerKey(character, 'us:shadowmoon')).map((character) => character.id), ['b'])
  assert.equal(characters.filter((character) => onServerKey(character, '')).length, 3)
})

test('first-run steps and sync messages follow what the website received', () => {
  assert.deepEqual(setupSteps({ state: 'no_device', connectedDevices: 0 }).map((step) => step.done), [false, false, false])
  assert.deepEqual(setupSteps({ state: 'waiting_for_data', connectedDevices: 1 }).map((step) => step.done), [true, true, false])
  assert.deepEqual(setupSteps({ state: 'synced', connectedDevices: 1, lastUploadAt: 'x' }).map((step) => step.done), [true, true, true])

  assert.equal(syncStatusCopy({ state: 'no_device' }).action.href, '/download')
  assert.match(syncStatusCopy({ state: 'no_device', disconnectedDevices: 1 }).title, /No computer is connected/)
  const waiting = syncStatusCopy({ state: 'waiting_for_data' })
  assert.match(waiting.body, /\/reload or log out/)
  assert.doesNotMatch(waiting.body, /instant|live while|real time/i)
  assert.equal(syncStatusCopy({ state: 'processing' }).title, 'Upload received.')
  assert.equal(syncStatusCopy({ state: 'stale', connectedDevices: 1 }).action.href, '/dashboard/sync')
  assert.equal(syncStatusCopy({ state: 'stale', connectedDevices: 0 }).action.href, '/download')
  assert.equal(syncStatusCopy({ state: 'synced' }).tone, 'ok')
})
