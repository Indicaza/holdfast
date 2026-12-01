import { useRef, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import CommandPalette, { SearchTrigger } from '../CommandPalette.jsx'

const copper = { sourceKey: 'mining:ore-vein:copper-vein', name: 'Copper Vein', discipline: 'mining', observations: 3, zones: 1 }
const spider = { sourceKey: 'loot:creature:npc-30', name: 'Copper Spider', discipline: 'loot', creatureType: 'beast', observations: 4, zones: 2 }
const ore = { itemId: 2770, itemKey: 'item:2770', name: 'Copper Ore', qualityId: 1, iconFileDataId: 134566, category: ['Trade Goods'] }
const character = { id: 'c1', name: 'Coppertop', className: 'Warrior', level: 12 }
const views = [{ id: 'map', label: 'World Atlas', description: 'Resources and creatures', icon: 'map', href: '/map' }]

function answer(url) {
  if (url.pathname.endsWith('/scopes')) return { scopes: [{ gameBuild: '1', locale: 'en_US' }] }
  if (url.pathname.endsWith('/items')) return { items: [ore] }
  if (url.pathname.endsWith('/world-atlas/map')) return { sources: url.searchParams.get('discipline') === 'loot' ? [spider] : [copper, spider] }
  if (url.pathname === '/api/intelligence/farming/sources') {
    return { sources: [{ ...copper, kind: 'ore-vein', primaryZone: 'Westfall', matches: [{ ...ore, rate: 0.9 }] }] }
  }
  return null
}

const asked = () => globalThis.fetch.mock.calls.map(([input, options]) => ({ url: new URL(String(input), 'http://localhost'), credentials: options.credentials }))

beforeEach(() => {
  window.history.replaceState(null, '', '/dashboard/dungeons')
  globalThis.fetch = vi.fn(async (input) => {
    const body = answer(new URL(String(input), 'http://localhost'))
    return new Response(JSON.stringify(body || {}), { status: body ? 200 : 401, headers: { 'Content-Type': 'application/json' } })
  })
})
afterEach(cleanup)

function Search(props) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef(null)
  return (
    <>
      <SearchTrigger ref={triggerRef} open={open} onOpen={() => setOpen(true)} />
      <CommandPalette open={open} onClose={() => setOpen(false)} triggerRef={triggerRef} views={views} onOpenCharacter={vi.fn()} {...props} />
    </>
  )
}

function openSearch(props) {
  render(<Search {...props} />)
  const trigger = screen.getByRole('button', { name: 'Search Guildweaver' })
  trigger.focus()
  fireEvent.click(trigger)
  return { trigger, field: screen.getByRole('combobox', { name: 'Search Guildweaver' }) }
}

const groups = () => screen.queryAllByRole('group').map((group) => group.getAttribute('aria-labelledby'))
  .map((id) => document.getElementById(id).textContent)

test('a guest finds items, resources and creatures with public requests only', async () => {
  const { field } = openSearch({ publicData: true })
  expect(globalThis.fetch).not.toHaveBeenCalled()
  fireEvent.change(field, { target: { value: 'co' } })
  fireEvent.change(field, { target: { value: 'copper' } })
  await screen.findByText('Copper Ore')
  expect(groups()).toEqual(['Items', 'Resources', 'Creatures'])
  expect(asked().map(({ url }) => url.pathname.replace('/api/game-data/v1', '')).sort()).toEqual(['/items', '/scopes', '/world-atlas/map'])
  expect(asked().every(({ credentials }) => credentials === 'omit')).toBe(true)
  for (const image of document.querySelectorAll('img')) expect(image.getAttribute('src')).not.toMatch(/\/api\/(intelligence|player)/)
})

test('a player gets drop rates, creatures and characters, with no item listed twice', async () => {
  const { field } = openSearch({ characters: [character] })
  fireEvent.change(field, { target: { value: 'copper' } })
  await screen.findByText('Copper Spider')
  expect(groups()).toEqual(['Items', 'Resources', 'Creatures', 'Your characters'])
  expect(screen.getAllByText('Copper Ore')).toHaveLength(1)
})

test('focus enters the field, stays in the palette and goes back to the button', () => {
  const outer = vi.fn()
  document.addEventListener('keydown', outer)
  const { trigger, field } = openSearch({ publicData: true })
  expect(document.activeElement).toBe(field)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  fireEvent.keyDown(field, { key: 'Tab' })
  const close = screen.getByRole('button', { name: 'Close search' })
  expect(document.activeElement).toBe(close)
  fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
  expect(document.activeElement).toBe(field)
  fireEvent.keyDown(field, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  expect(trigger.style.opacity).toBe('')
  // A modal under the palette listens on the document, and stays open.
  expect(outer).not.toHaveBeenCalled()
  document.removeEventListener('keydown', outer)
})

test('Enter waits for the search that was typed, and arrow keys pick a row', async () => {
  const { field } = openSearch({ publicData: true })
  fireEvent.change(field, { target: { value: 'copper' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(window.location.pathname).toBe('/dashboard/dungeons')
  await waitFor(() => expect(window.location.pathname).toBe('/items/2770'))
  expect(screen.queryByRole('dialog')).toBeNull()
  cleanup()

  const again = openSearch({ publicData: true }).field
  fireEvent.change(again, { target: { value: 'copper' } })
  await screen.findByText('Copper Ore')
  fireEvent.keyDown(again, { key: 'ArrowDown' })
  expect(document.getElementById(again.getAttribute('aria-activedescendant')).textContent).toContain('Copper Vein')
  fireEvent.keyDown(again, { key: 'Enter' })
  expect(`${window.location.pathname}${window.location.search}`).toBe('/map?resource=mining%3Aore-vein%3Acopper-vein')
})

test('a failed search says so instead of finding nothing', async () => {
  globalThis.fetch = vi.fn(async () => new Response('{}', { status: 500 }))
  const { field } = openSearch({ publicData: true })
  fireEvent.change(field, { target: { value: 'linen' } })
  expect(await screen.findByText(/Search could not load/)).toBeTruthy()
  expect(screen.queryByText(/Nothing matches/)).toBeNull()
})

// jsdom has no Web Animations, so this stands in for the parts in use.
function animationsThatWait() {
  const animations = []
  const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 10, top: 10, right: 110, bottom: 50, width: 100, height: 40 })
  Element.prototype.animate = function animate() {
    const animation = { effect: { updateTiming: vi.fn() }, finish: vi.fn(), cancel: vi.fn(), reverse: vi.fn() }
    animation.finished = new Promise((resolve) => { animation.end = resolve })
    animations.push(animation)
    return animation
  }
  return {
    animations,
    end: () => act(async () => { animations.forEach((animation) => animation.end()) }),
    restore: () => { delete Element.prototype.animate; rect.mockRestore() },
  }
}

test('the button gives way to the palette, and a transition that is interrupted turns back', async () => {
  const motion = animationsThatWait()
  try {
    const { trigger, field } = openSearch({ publicData: true })
    const started = motion.animations.length
    expect(started).toBeGreaterThan(0)
    expect(trigger.style.opacity).toBe('0')
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(motion.animations).toHaveLength(started)
    expect(motion.animations.every((animation) => animation.reverse.mock.calls.length === 1)).toBe(true)
    expect(document.activeElement).toBe(trigger)
    expect(document.querySelector('.gw-palette-layer').hasAttribute('inert')).toBe(true)
    await motion.end()
    expect(document.querySelector('.gw-palette-layer')).toBeNull()
    expect(trigger.style.opacity).toBe('')
  } finally {
    motion.restore()
  }
})

test('reduced motion opens and closes the palette at once', () => {
  const motion = animationsThatWait()
  const { matchMedia } = window
  window.matchMedia = () => ({ matches: true })
  try {
    const { field } = openSearch({ publicData: true })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(motion.animations).toHaveLength(0)
    expect(screen.queryByRole('dialog')).toBeNull()
  } finally {
    window.matchMedia = matchMedia
    motion.restore()
  }
})
