import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { clearResources } from '../../Api/resourceCache.js'
import { SessionContext } from '../../Auth/sessionContext.js'
import PlayerDashboard from '../PlayerDashboard.jsx'
import { DASHBOARD_VIEWS } from '../playerModel.js'
import { FIXTURE_DETAILS, FIXTURE_DUNGEON_LIST } from '../Dungeons/__fixtures__/atlas.js'

const guest = { status: 'ready', authenticated: false, user: null, guild: null, hasPermission: () => false, signIn: vi.fn(), refresh: vi.fn() }

function open(path, section, session = guest) {
  window.history.replaceState(null, '', path)
  return render(
    <SessionContext.Provider value={session}>
      <PlayerDashboard section={section} queryString={window.location.search} />
    </SessionContext.Provider>,
  )
}

beforeEach(() => {
  clearResources()
  vi.clearAllMocks()
  globalThis.fetch = vi.fn(async () => new Response('{}', { status: 401 }))
})
afterEach(cleanup)

test.each([...DASHBOARD_VIEWS.map((view) => view.id).filter((id) => !['overview', 'dungeons'].includes(id)), 'map'])('a guest on %s sees the workspace and requests nothing', async (section) => {
  open(`/dashboard/${section}?character=someone&run=1&open=36`, section)
  expect(screen.getByRole('navigation', { name: 'Dashboard workspaces' })).toBeTruthy()
  expect(within(screen.getByRole('main')).getByRole('button', { name: 'Sign in with Discord' })).toBeTruthy()
  // Search reads a private API, so neither its button nor its shortcut works.
  expect(screen.queryByRole('button', { name: /^Search/ })).toBeNull()
  fireEvent.keyDown(document, { key: 'k', metaKey: true })
  fireEvent.keyDown(document, { key: '/' })
  expect(screen.queryByRole('dialog')).toBeNull()
  await new Promise((resolve) => { setTimeout(resolve, 200) })
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test('the bare workspace opens the Dungeon Atlas, keeping the query', async () => {
  open('/dashboard?server=all', 'overview')
  expect(screen.getByRole('navigation', { name: 'Dungeon views' })).toBeTruthy()
  await waitFor(() => expect(`${window.location.pathname}${window.location.search}`).toBe('/dashboard/dungeons?server=all'))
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
    if (section === 'runs') expect(await screen.findByRole('heading', { name: 'Your runs' })).toBeTruthy()
    for (const image of view.container.querySelectorAll('img')) expect(image.getAttribute('src')).not.toMatch(/^.*\/api\/(intelligence|player)/)
    view.unmount()
  }
  expect(requests().length).toBeGreaterThan(0)
  for (const path of requests()) expect(path).toMatch(/^\/api\/game-data\/v1\/dungeons(\/|$)/)
})

test.each([['runs', 'My runs'], ['loot', 'Wishlist']])('a guest on the %s view is asked to sign in, and nothing is requested', async (view, title) => {
  open(`/dashboard/dungeons?view=${view}&run=1`, 'dungeons')
  expect(screen.getByRole('heading', { name: title })).toBeTruthy()
  await new Promise((resolve) => { setTimeout(resolve, 100) })
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test('a deep link stays put, and signing in returns to it', () => {
  const path = '/dashboard/auctions?item=2589'
  open(path, 'auctions')
  expect(`${window.location.pathname}${window.location.search}`).toBe(path)
  fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'Sign in with Discord' }))
  expect(guest.signIn).toHaveBeenCalledWith(path)
})

test('an unknown session is not treated as a guest', () => {
  open('/dashboard', 'overview', { ...guest, status: 'error' })
  expect(window.location.pathname).toBe('/dashboard')
  fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: 'Retry connection' }))
  expect(guest.refresh).toHaveBeenCalled()
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test('a signed-in player still loads their overview at the same address', async () => {
  open('/dashboard', 'overview', { ...guest, authenticated: true, user: { id: 'e2e', username: 'pip' } })
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
  expect(String(globalThis.fetch.mock.calls[0][0])).toContain('/api/player/overview')
  expect(window.location.pathname).toBe('/dashboard')
  expect(screen.getByRole('button', { name: /^Search/ })).toBeTruthy()
})
