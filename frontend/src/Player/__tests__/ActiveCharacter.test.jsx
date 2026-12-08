import { useSyncExternalStore } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { clearResources } from '../../Api/resourceCache.js'
import { SessionContext } from '../../Auth/sessionContext.js'
import { subscribeLocation } from '../../Navigation/navigation.js'
import PlayerDashboard from '../PlayerDashboard.jsx'
import {
  mainFirst,
  pickActive,
  resolveActive,
  resolveMain,
  storeMain,
  storeSelection,
  storedMain,
  storedSelection,
} from '../activeCharacter.js'

function memoryStorage() {
  const values = new Map()
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    keys: () => [...values.keys()],
  }
}

const rook = { id: 'rook', name: 'Rook', className: 'Warrior', level: 60, realm: 'Doomhowl', region: 'us' }
const fern = { id: 'fern', name: 'Fern', className: 'Mage', level: 18, realm: 'Doomhowl', region: 'us', isMain: true }
const ash = { id: 'ash', name: 'Ash', className: 'Priest', level: 40, realm: 'Shadowmoon', region: 'us' }

describe('remembered choices', () => {
  test('are kept per account', () => {
    const storage = memoryStorage()
    storeMain('a', 'rook', storage)
    storeSelection('a', 'us:doomhowl', 'fern', storage)
    expect(storedMain('a', storage)).toBe('rook')
    expect(storedMain('b', storage)).toBe('')
    expect(storedSelection('b', 'us:doomhowl', storage)).toBe('')
    expect(storage.keys().every((key) => key.includes(':a'))).toBe(true)
  })

  test('nothing is remembered without an account', () => {
    const storage = memoryStorage()
    storeMain('', 'rook', storage)
    storeSelection('', '', 'rook', storage)
    expect(storage.keys()).toEqual([])
    expect(storedMain('', storage)).toBe('')
  })

  test('the active character is remembered per server, all servers included', () => {
    const storage = memoryStorage()
    storeSelection('a', 'us:doomhowl', 'fern', storage)
    storeSelection('a', '', 'ash', storage)
    expect(storedSelection('a', 'us:doomhowl', storage)).toBe('fern')
    expect(storedSelection('a', 'us:shadowmoon', storage)).toBe('')
    expect(storedSelection('a', '', storage)).toBe('ash')
  })

  test('broken storage is only a lost convenience', () => {
    const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') }, removeItem() {} }
    expect(() => storeMain('a', 'rook', broken)).not.toThrow()
    expect(storedMain('a', broken)).toBe('')
  })
})

describe('resolving the main and the active character', () => {
  test('the starred main wins, else the synced main, and a cleared main stays cleared', () => {
    expect(resolveMain([rook, fern], 'rook')).toBe('rook')
    expect(resolveMain([rook, fern], '')).toBe('fern')
    expect(resolveMain([rook, fern], 'gone')).toBe('fern')
    expect(resolveMain([rook, fern], 'none')).toBe('')
    expect(resolveMain([rook], '')).toBe('')
  })

  test('a link beats the remembered choice, which beats the main, which beats the first', () => {
    const characters = [rook, fern]
    expect(pickActive({ characters, requested: 'fern', selected: 'rook', mainId: 'rook' })).toBe(fern)
    expect(pickActive({ characters, selected: 'fern', mainId: 'rook' })).toBe(fern)
    expect(pickActive({ characters: [fern, rook], mainId: 'rook' })).toBe(rook)
    expect(pickActive({ characters, requested: 'stale', selected: 'gone', mainId: 'ash' })).toBe(rook)
    expect(pickActive({ characters: [] })).toBeNull()
  })

  test('pages resolve the URL, then the shell, then the first', () => {
    expect(resolveActive([rook, fern], 'fern', rook)).toBe(fern)
    expect(resolveActive([rook, fern], '', fern)).toBe(fern)
    expect(resolveActive([rook, fern], 'stale', ash)).toBe(rook)
  })

  test('lists put the main first', () => {
    expect(mainFirst([rook, fern, ash], 'ash')).toEqual([ash, rook, fern])
    expect(mainFirst([rook, fern], 'gone')).toEqual([rook, fern])
  })
})

const guest = { status: 'ready', authenticated: false, user: null, guild: null, hasPermission: () => false, signIn: vi.fn(), refresh: vi.fn() }
const player = {
  status: 'ready', authenticated: true, user: { id: 'u1', username: 'pip', displayName: 'Pip' }, guild: null,
  hasPermission: () => false, signIn: vi.fn(), signOut: vi.fn(), refresh: vi.fn(),
}
const overview = {
  sync: { state: 'synced' },
  servers: [{ key: 'us:doomhowl', label: 'Doomhowl', characterCount: 2 }, { key: 'us:shadowmoon', label: 'Shadowmoon', characterCount: 1 }],
  characters: [rook, fern, ash],
  devices: [],
}

function RoutedDashboard({ section }) {
  const queryString = useSyncExternalStore(subscribeLocation, () => window.location.search)
  return <PlayerDashboard section={section} queryString={queryString} />
}

function open(path, section, session) {
  window.history.replaceState(null, '', path)
  return render(
    <SessionContext.Provider value={session}>
      <RoutedDashboard section={section} />
    </SessionContext.Provider>,
  )
}

const asked = () => globalThis.fetch.mock.calls.map(([url]) => new URL(String(url), 'http://localhost').pathname)
const sidebar = () => screen.getByRole('complementary', { name: 'Dashboard' })

describe('the sidebar selectors', () => {
  beforeEach(() => {
    clearResources()
    window.localStorage.clear()
    globalThis.fetch = vi.fn(async (input) => {
      const { pathname } = new URL(String(input), 'http://localhost')
      if (pathname === '/api/player/overview') return new Response(JSON.stringify(overview), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (pathname === '/api/player/characters') return new Response(JSON.stringify({ characters: [rook, fern] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    })
  })
  afterEach(cleanup)

  test.each([
    ['items', '/items'],
    ['about', '/guildweaver'],
    ['sync', '/dashboard/sync'],
    ['characters', '/dashboard/characters'],
  ])('the server and the character show on %s', async (section, path) => {
    open(path, section, player)
    const side = sidebar()
    const server = within(side).getByRole('combobox', { name: 'Server' })
    await waitFor(() => expect(server.value).toBe('us:doomhowl'))
    // Doomhowl's synced main, Fern, is active by default.
    expect(within(side).getByRole('button', { name: /^Active character: Fern \(main\)/ })).toBeTruthy()
  })

  test('choosing a character or a main is remembered for this account and server', async () => {
    open('/items', 'items', player)
    const trigger = await within(sidebar()).findByRole('button', { name: /^Active character: Fern/ })
    fireEvent.click(trigger)
    const menu = screen.getByRole('dialog', { name: 'Choose your character' })
    fireEvent.click(within(menu).getByRole('button', { name: /^Rook/ }))
    expect(within(sidebar()).getByRole('button', { name: /^Active character: Rook\./ })).toBeTruthy()
    expect(window.localStorage.getItem('guildweaver:character:u1:us:doomhowl')).toBe('rook')

    fireEvent.click(within(sidebar()).getByRole('button', { name: /^Active character: Rook/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Set Rook as main' }))
    expect(window.localStorage.getItem('guildweaver:main:u1')).toBe('rook')
    expect(screen.getByRole('button', { name: 'Rook is your main. Clear main' }).getAttribute('aria-pressed')).toBe('true')
  })

  test('changing the server on the Item Catalog remembers it without leaving the page', async () => {
    open('/items', 'items', player)
    const server = within(sidebar()).getByRole('combobox', { name: 'Server' })
    await waitFor(() => expect(server.value).toBe('us:doomhowl'))
    fireEvent.change(server, { target: { value: 'us:shadowmoon' } })
    expect(window.location.pathname).toBe('/items')
    expect(window.localStorage.getItem('guildweaver:server:u1')).toBe('us:shadowmoon')
    await waitFor(() => expect(server.value).toBe('us:shadowmoon'))
    expect(within(sidebar()).getByRole('button', { name: /^Active character: Ash\./ })).toBeTruthy()
  })

  test('a main starred in the character collection leads the sidebar and survives a reload', async () => {
    const page = open('/dashboard/characters?server=us:doomhowl', 'characters', player)
    fireEvent.click(await screen.findByRole('button', { name: 'Set Rook as main' }))
    expect(window.localStorage.getItem('guildweaver:main:u1')).toBe('rook')
    // Rook was never chosen on this server, so the new main becomes active.
    await waitFor(() => expect(within(sidebar()).getByRole('button', { name: /^Active character: Rook \(main\)/ })).toBeTruthy())
    page.unmount()

    open('/items', 'items', player)
    expect(await within(sidebar()).findByRole('button', { name: /^Active character: Rook \(main\)/ })).toBeTruthy()
  })

  test('the chosen server and character follow the player to every page', async () => {
    window.localStorage.setItem('guildweaver:server:u1', 'us:shadowmoon')
    window.localStorage.setItem('guildweaver:character:u1:us:shadowmoon', 'ash')
    for (const [section, path] of [['items', '/items'], ['sync', '/dashboard/sync'], ['about', '/guildweaver']]) {
      const page = open(path, section, player)
      const server = within(sidebar()).getByRole('combobox', { name: 'Server' })
      await waitFor(() => expect(server.value).toBe('us:shadowmoon'))
      expect(within(sidebar()).getByRole('button', { name: /^Active character: Ash\./ })).toBeTruthy()
      page.unmount()
    }
  })

  test('the sync status holds its place in the sidebar while the overview loads', async () => {
    let release
    const pending = new Promise((resolve) => { release = resolve })
    globalThis.fetch = vi.fn(async () => {
      await pending
      return new Response(JSON.stringify(overview), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    const { container } = open('/items', 'items', player)
    expect(container.querySelector('.gw-side__foot .gw-sync--pending')).not.toBeNull()
    release()
    expect(await within(sidebar()).findByRole('link', { name: /Open devices and sync$/ })).toBeTruthy()
    expect(container.querySelector('.gw-sync--pending')).toBeNull()
  })

  test('guests keep the same sidebar shape with nothing personal', async () => {
    open('/items', 'items', guest)
    const side = sidebar()
    expect(within(side).queryByRole('combobox', { name: 'Server' })).toBeNull()
    expect(within(side).queryByRole('button', { name: /Active character/ })).toBeNull()
    expect(within(side).getByText('Browsing as a guest')).toBeTruthy()
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    expect(asked().filter((path) => path.startsWith('/api/player'))).toEqual([])
  })
})
