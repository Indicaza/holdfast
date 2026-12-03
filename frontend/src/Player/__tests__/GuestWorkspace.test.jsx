import { useSyncExternalStore } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { clearResources } from '../../Api/resourceCache.js'
import { SessionContext } from '../../Auth/sessionContext.js'
import { subscribeLocation } from '../../Navigation/navigation.js'
import PlayerDashboard from '../PlayerDashboard.jsx'
import { FIXTURE_DETAILS, FIXTURE_DUNGEON_LIST } from '../Dungeons/__fixtures__/atlas.js'

const guest = { status: 'ready', authenticated: false, user: null, guild: null, hasPermission: () => false, signIn: vi.fn(), refresh: vi.fn() }

function RoutedDashboard({ section, aliasView }) {
  const queryString = useSyncExternalStore(subscribeLocation, () => window.location.search)
  return <PlayerDashboard section={section} aliasView={aliasView} queryString={queryString} />
}

function open(path, section, session = guest, aliasView) {
  window.history.replaceState(null, '', path)
  return render(
    <SessionContext.Provider value={session}>
      <RoutedDashboard section={section} aliasView={aliasView} />
    </SessionContext.Provider>,
  )
}

beforeEach(() => {
  clearResources()
  vi.clearAllMocks()
  globalThis.fetch = vi.fn(async () => new Response('{}', { status: 401 }))
})
afterEach(cleanup)

test.each([
  ['characters', '/dashboard/characters?character=someone', 'Your characters'],
  ['characters', '/dashboard/professions?character=someone', 'Your professions', 'professions'],
  ['map', '/dashboard/gathering', 'My gathering', 'gathering'],
  ['sync', '/dashboard/account', 'Account & privacy', 'account'],
])('guest personal view %s at %s requires sign-in without a fetch', async (section, path, title, aliasView) => {
  open(path, section, guest, aliasView)
  expect(screen.getByRole('navigation', { name: 'Dashboard workspaces' })).toBeTruthy()
  expect(screen.getByRole('heading', { name: title })).toBeTruthy()
  expect(screen.queryByRole('navigation', { name: 'Workspace views' })).toBeNull()
  fireEvent.keyDown(document, { key: 'k', metaKey: true })
  const search = screen.getByRole('dialog', { name: 'Search' })
  expect(within(search).getAllByRole('option').map((option) => option.textContent).join()).not.toContain('Characters')
  fireEvent.keyDown(within(search).getByRole('combobox'), { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  await new Promise((resolve) => { setTimeout(resolve, 20) })
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test('guests see only the sections they can use', () => {
  open('/dashboard/characters', 'characters')
  const nav = screen.getByRole('navigation', { name: 'Dashboard workspaces' })
  expect(within(nav).getAllByRole('link').map((link) => link.textContent)).toEqual(['Dungeon Journal', 'World Atlas', 'Item Catalog', 'Auction House', 'About Guildweaver'])
  expect(within(nav).queryByText('Personal')).toBeNull()
})

test('a guest can download Guildweaver from its old link, with nothing personal around it', () => {
  open('/download', 'sync', guest, 'sync')
  expect(screen.getByRole('heading', { level: 1, name: 'Download Guildweaver' })).toBeTruthy()
  expect(screen.getByRole('link', { name: 'About Guildweaver' }).getAttribute('aria-current')).toBe('page')
  expect(screen.getByRole('button', { name: 'Other platforms' })).toBeTruthy()
  expect(screen.queryByText('Connected computers')).toBeNull()
  expect(screen.getAllByRole('button', { name: /sign in/i })).toHaveLength(1)
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

const requests = () => globalThis.fetch.mock.calls.map(([url]) => new URL(String(url), 'http://localhost').pathname)

function servePublicAtlas() {
  globalThis.fetch = vi.fn(async (input) => {
    const { pathname } = new URL(String(input), 'http://localhost')
    const id = pathname.match(/^\/api\/game-data\/v1\/dungeons\/(.+)$/)?.[1]
    const body = pathname === '/api/game-data/v1/dungeons' ? { schemaVersion: 1, dungeons: FIXTURE_DUNGEON_LIST } : id && FIXTURE_DETAILS[id]
    return new Response(JSON.stringify(body || {}), { status: body ? 200 : 401, headers: { 'Content-Type': 'application/json' } })
  })
}

test('a guest browses dungeons, a dungeon and its quests through public data only', async () => {
  servePublicAtlas()
  open('/dashboard/dungeons?character=someone&server=us:x', 'dungeons')
  expect(await screen.findByText(new RegExp(`of ${FIXTURE_DUNGEON_LIST.length} dungeon`))).toBeTruthy()
  cleanup()

  const id = Object.keys(FIXTURE_DETAILS)[0]
  for (const section of ['journal', 'quests', 'runs']) {
    const view = open(`/dashboard/dungeons?view=explore&open=${id}&section=${section}&character=someone`, 'dungeons')
    expect(await screen.findByRole('navigation', { name: /sections$/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'My runs' })).toBeNull()
    expect(screen.getByRole('button', { name: section === 'quests' ? 'Quests' : 'Journal' }).getAttribute('aria-current')).toBe('page')
    expect(screen.queryByText(/wishlist|sign in to/i)).toBeNull()
    for (const image of view.container.querySelectorAll('img')) expect(image.getAttribute('src')).not.toMatch(/^.*\/api\/(intelligence|player)/)
    view.unmount()
  }
  expect(requests().length).toBeGreaterThan(0)
  for (const path of requests()) expect(path).toMatch(/^\/api\/game-data\/v1\/dungeons(\/|$)/)
})

test.each([['runs', 'My runs'], ['loot', 'Wishlist']])('a guest on the %s view is asked to sign in, and nothing is requested', async (view, title) => {
  open(`/dashboard/dungeons?view=${view}&run=1`, 'dungeons')
  expect(screen.getByRole('heading', { name: title })).toBeTruthy()
  expect(screen.queryByRole('navigation', { name: 'Dungeon views' })).toBeNull()
  await new Promise((resolve) => { setTimeout(resolve, 100) })
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test('a deep link stays put, and signing in returns to it', () => {
  const path = '/dashboard/auctions?item=2589'
  open(path, 'auctions')
  expect(`${window.location.pathname}${window.location.search}`).toBe(path)
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  expect(guest.signIn).toHaveBeenCalledWith(path)
})

test('an unknown session is not treated as a guest', () => {
  open('/dashboard/dungeons', 'dungeons', { ...guest, status: 'error' })
  expect(window.location.pathname).toBe('/dashboard/dungeons')
  fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: 'Retry connection' }))
  expect(guest.refresh).toHaveBeenCalled()
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test('a signed-in player still loads personal workspace context', async () => {
  open('/dashboard/dungeons', 'dungeons', { ...guest, authenticated: true, user: { id: 'e2e', username: 'pip' } })
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
  expect(String(globalThis.fetch.mock.calls[0][0])).toContain('/api/player/overview')
  expect(window.location.pathname).toBe('/dashboard/dungeons')
  expect(screen.getByRole('button', { name: /^Search/ })).toBeTruthy()
  expect(screen.getByRole('navigation', { name: 'Dashboard workspaces' }).textContent).toContain('Personal')
  expect(screen.getByRole('link', { name: 'Settings & Sync' })).toBeTruthy()
})

const marketApi = '/api/game-data/v1/auction-house'
const normal = 'game:us:normal:alliance'
const rp = 'game:us:rp-pvp:alliance'
const item = { itemId: 2589, name: 'Linen Cloth', nameKnown: true, qualityId: 1 }
const price = { itemKey: 'i:2589', quantity: 12, listings: 3, minUnitBuyout: 110, typicalUnitBuyout: 110, listing: 'listed' }

function servePublicMarket() {
  globalThis.fetch = vi.fn(async (input) => {
    const { pathname, searchParams } = new URL(String(input), 'http://localhost')
    const selected = searchParams.get('market')
    const markets = [
      { marketKey: normal, kind: 'client_house', realm: 'Normal', region: 'us', faction: 'alliance', name: 'Normal Alliance',
        items: 1, lastCheckedAt: 200000, ageSeconds: 200, collection: { state: 'collecting' } },
      { marketKey: rp, kind: 'client_house', realm: 'RP-PvP', region: 'us', faction: 'alliance', name: 'RP-PvP Alliance',
        items: 0, lastCheckedAt: 100000, ageSeconds: 200000, stale: true, collection: { state: 'paused_by_admin' } },
    ]
    const responses = {
      '/markets': { markets },
      '/search': { page: 1, pageSize: 50, total: selected === normal ? 1 : 0, pageLimit: 100, results: selected === normal ? [{ item, ...price }] : [] },
      '/suggest': { suggestions: [] },
      '/items/2589': { item, itemKey: price.itemKey, marketKey: selected, variants: [price], listing: 'listed' },
      '/items/2589/history': { series: [], range: searchParams.get('range') },
    }
    const body = pathname.startsWith(marketApi) && responses[pathname.slice(marketApi.length)]
    return new Response(JSON.stringify(body || {}), { status: body ? 200 : 401, headers: { 'Content-Type': 'application/json' } })
  })
}

test('a guest searches, opens prices and history, and changes realm using public reads only', async () => {
  servePublicMarket()
  open('/dashboard/auctions', 'auctions')
  expect(await screen.findByText(/^Updated .* ago$/)).toBeTruthy()
  fireEvent.change(screen.getByRole('combobox', { name: 'Name' }), { target: { value: 'Linen' } })
  fireEvent.click(screen.getByRole('button', { name: 'Search', exact: true }))
  expect(await screen.findByText('Results for “Linen”')).toBeTruthy()
  const linen = await screen.findByRole('button', { name: 'Linen Cloth' })
  fireEvent.click(linen)
  const inspector = await screen.findByRole('dialog', { name: /Linen Cloth/ })
  expect(await within(inspector).findByText('Lowest buyout')).toBeTruthy()
  fireEvent.click(within(inspector).getByRole('tab', { name: 'History' }))
  expect(await within(inspector).findByText(/No complete observations in this range/)).toBeTruthy()
  expect(within(inspector).queryByRole('button', { name: 'All' })).toBeNull()
  expect(screen.queryByRole('button', { name: /favorites/i })).toBeNull()
  fireEvent.click(linen.closest('tr'))
  fireEvent.keyDown(document, { key: 'f' })
  fireEvent.change(screen.getByRole('combobox', { name: 'Auction house' }), { target: { value: rp } })
  expect(await screen.findByText('Updates paused')).toBeTruthy()
  expect(screen.getByText(/^Updated .* ago$/)).toBeTruthy()
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Linen Cloth' })).toBeNull())
  expect(requests()).toContain(`${marketApi}/items/2589/history`)
  expect(requests().every((path) => path.startsWith(`${marketApi}/`))).toBe(true)
  expect(globalThis.fetch.mock.calls.every(([, options]) => options.credentials === 'omit')).toBe(true)
})

test('a public auction history link keeps its selected house and opens within the available range', async () => {
  servePublicMarket()
  const path = `/dashboard/auctions?market=${encodeURIComponent(normal)}&item=2589&tab=history&range=all`
  open(path, 'auctions')
  expect(await screen.findByRole('tabpanel', { name: 'History' })).toBeTruthy()
  await waitFor(() => expect(globalThis.fetch.mock.calls.some(([url]) => String(url).includes('range=1y'))).toBe(true))
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  expect(guest.signIn).toHaveBeenCalledWith(path)
})

test('a guest must choose another house when their linked house is unavailable', async () => {
  servePublicMarket()
  open('/dashboard/auctions?market=game:us:missing:alliance&item=2589', 'auctions')
  expect(await screen.findByText('That house is unavailable. Choose a house to browse.')).toBeTruthy()
  expect(screen.getByRole('combobox', { name: 'Auction house' }).value).toBe('')
  expect(requests()).toEqual([`${marketApi}/markets`])
})
