import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { clearResources } from '../../Api/resourceCache.js'
import { SessionContext } from '../../Auth/sessionContext.js'
import { navigate } from '../../Navigation/navigation.js'
import Items from '../Items.jsx'

// The Item Catalog opens an item over itself: the grid, its search and
// page stay behind the dialog, and closing goes back to them.
const scope = { gameBuild: '70338', locale: 'en_US' }
const cloth = { itemId: 2589, name: 'Linen Cloth', qualityId: 1, ...scope }
const robe = { itemId: 4343, name: 'Brown Linen Pants', qualityId: 1, ...scope }
const detail = (item) => ({ item, sources: [], referenceSources: [], locations: [], createdBy: [], usedBy: [], references: [], truncated: {}, evidence: { note: '' } })

function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

beforeEach(() => {
  cleanup()
  clearResources()
  globalThis.fetch = vi.fn(async (input) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/scopes')) return reply({ scopes: [{ ...scope, itemCount: 2 }] })
    if (url.pathname.endsWith('/facets')) return reply({ ...scope, items: 2, categories: [], slots: [], professions: [] })
    if (url.pathname.endsWith('/items/2589')) return reply(detail(cloth))
    if (url.pathname.endsWith('/v1/items')) return reply({ items: [cloth, robe], nextAfter: null })
    return reply({ error: 'not_found' }, 404)
  })
})
afterEach(() => vi.restoreAllMocks())

// Follows navigate() the way the dashboard does: /items/:id is the item.
function Page() {
  const read = () => ({ itemId: Number(/^\/items\/(\d+)/.exec(window.location.pathname)?.[1]) || null, query: window.location.search.slice(1) })
  const [where, setWhere] = useState(read)
  useEffect(() => {
    const follow = () => setWhere(read())
    window.addEventListener('popstate', follow)
    return () => window.removeEventListener('popstate', follow)
  }, [])
  return <SessionContext.Provider value={{ user: null, refresh: async () => false, signIn: () => {} }}><Items itemId={where.itemId} queryString={where.query} /></SessionContext.Provider>
}

test('a card opens its item over the catalog; Close returns to the same search', async () => {
  window.history.replaceState(null, '', '/items?build=70338&locale=en_US&q=Linen')
  render(<Page />)
  const card = await screen.findByRole('link', { name: /Linen Cloth/ })
  fireEvent.click(card)
  expect(window.location.pathname).toBe('/items/2589')
  const dialog = await screen.findByRole('dialog', { name: 'Linen Cloth' })
  expect(within(dialog).getByRole('heading', { level: 2, name: 'Linen Cloth' })).toBeTruthy()
  // The catalog is still there behind it.
  expect(screen.getAllByRole('link', { name: /Brown Linen Pants/ }).length).toBeGreaterThan(0)
  const back = vi.spyOn(window.history, 'back').mockImplementation(() => navigate('/items?build=70338&locale=en_US&q=Linen', { replace: true }))
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Close' })) })
  expect(back).toHaveBeenCalled()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(window.location.search).toContain('q=Linen')
})

test('a direct /items/:id link shows the catalog with the item open; Escape lands on the catalog', async () => {
  window.history.replaceState(null, '', '/items/2589?build=70338&locale=en_US')
  render(<Page />)
  expect(await screen.findByRole('dialog', { name: 'Linen Cloth' })).toBeTruthy()
  expect(await screen.findByRole('link', { name: /Brown Linen Pants/ })).toBeTruthy()
  await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(window.location.pathname).toBe('/items')
  expect(window.location.search).toBe('?build=70338&locale=en_US')
})
