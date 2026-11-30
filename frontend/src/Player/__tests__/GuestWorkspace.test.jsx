import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { clearResources } from '../../Api/resourceCache.js'
import { SessionContext } from '../../Auth/sessionContext.js'
import PlayerDashboard from '../PlayerDashboard.jsx'
import { DASHBOARD_VIEWS } from '../playerModel.js'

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

test.each([...DASHBOARD_VIEWS.map((view) => view.id), 'map'])('a guest on %s sees the workspace and requests nothing', async (section) => {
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
  expect(screen.getByRole('heading', { name: 'Dungeon Atlas' })).toBeTruthy()
  await waitFor(() => expect(`${window.location.pathname}${window.location.search}`).toBe('/dashboard/dungeons?server=all'))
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
