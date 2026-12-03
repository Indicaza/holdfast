import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import {
  FIXTURE_DEADMINES_DETAIL,
  FIXTURE_DUNGEON_LIST,
  FIXTURE_DUNGEON_LIST_SPRINT1,
  FIXTURE_WISHLIST,
} from '../__fixtures__/atlas.js'
import AtlasModalHost, { AtlasPageSwitch } from '../AtlasModalHost.jsx'
import DungeonExplore from '../DungeonExplore.jsx'
import { navigate } from '../../../Navigation/navigation.js'
import { ActiveCharacterContext } from '../../activeCharacter.js'
import { BRICK, ROOK, Routed, mockApi, renderWithSession, resetHarness } from './harness.jsx'

const RUNS = [
  { id: 1, status: 'completed', startedAt: Math.floor(Date.now() / 1000) - 86400, durationSeconds: 1800, timer: { seconds: 1700 }, dungeon: { name: 'The Deadmines', instanceId: 36 } },
  { id: 2, status: 'abandoned', startedAt: Math.floor(Date.now() / 1000) - 3600, durationSeconds: 600, dungeon: { name: 'The Deadmines', instanceId: 36 } },
]

function api({ list = FIXTURE_DUNGEON_LIST, wishlists = {}, runs = RUNS } = {}) {
  return mockApi([
    { path: '/api/player/loot/dungeons', reply: () => ({ dungeons: list }) },
    { path: '/api/player/loot/dungeons/36', reply: () => FIXTURE_DEADMINES_DETAIL },
    { path: /^\/api\/player\/loot\/dungeons\/\d+$/, reply: () => ({ status: 404, body: { error: 'not_found' } }) },
    { path: /^\/api\/player\/wishlists\/[^/]+$/, reply: (request) => wishlists[request.path.split('/').pop()] || { limit: 50, items: [] } },
    { path: '/api/player/dungeon-runs', reply: (request) => ({ runs: request.query.get('character') === 'char-1' ? runs : [], comparisons: [], filters: {} }) },
  ])
}

// The shell's active character, as PlayerDashboard provides it.
function shell(character, select = vi.fn()) {
  return { character, characters: [ROOK, BRICK], mainCharacterId: '', select, setMain() {} }
}

function Page({ characters = [ROOK, BRICK], active = null }) {
  const page = (
    <Routed>
      {(query) => (
        <>
          <DungeonExplore queryString={query} characters={characters} />
          <AtlasModalHost queryString={query} characters={characters} />
        </>
      )}
    </Routed>
  )
  return active ? <ActiveCharacterContext.Provider value={active}>{page}</ActiveCharacterContext.Provider> : page
}

// The secondary filters sit behind the Filters button.
function openFilters() {
  const toggle = screen.getByRole('button', { name: /^Filters/ })
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle)
}

const card = (name) => screen.getByRole('link', { name: new RegExp(`^${name}`) }).closest('li')

beforeEach(() => resetHarness())
afterEach(() => vi.restoreAllMocks())

describe('character-aware discovery', () => {
  test('cards show level fit, wishlist targets, usable drops and previous runs', async () => {
    api({ wishlists: { 'char-1': FIXTURE_WISHLIST } })
    renderWithSession(<Page />)
    await screen.findByRole('link', { name: /^The Deadmines/ })
    const deadmines = card('The Deadmines')
    // 2 wishlist items list Deadmines as a source; Corsair's Overshirt
    // matches by its reference item id.
    await waitFor(() => expect(deadmines.textContent).toContain('3 wishlist drops'))
    await waitFor(() => expect(deadmines.textContent).toMatch(/\d+ usable/))
    await waitFor(() => expect(deadmines.textContent).toContain('Run 2×'))
    expect(deadmines.textContent).toContain('best 28:20')
    expect(card('Wailing Caverns').textContent).toContain('Not run yet')
  })

  test('"Recommended for me" keeps level fits and wishlist dungeons, and says why', async () => {
    api({ wishlists: { 'char-1': FIXTURE_WISHLIST } })
    renderWithSession(<Page />)
    await screen.findByRole('link', { name: /^The Deadmines/ })
    openFilters()
    const toggle = await screen.findByRole('checkbox', { name: /Recommended for Rook/ })
    await waitFor(() => expect(toggle.closest('label').textContent).toContain('(2)'))
    fireEvent.click(toggle)
    await waitFor(() => expect(window.location.search).toContain('rec=1'))
    const links = screen.getAllByRole('link').map((link) => link.getAttribute('aria-label'))
    expect(links).toEqual([expect.stringMatching(/^The Deadmines.*recommended$/), expect.stringMatching(/^Wailing Caverns.*recommended$/)])
    const why = within(card('The Deadmines')).getByText('Recommended').getAttribute('title')
    expect(why).toContain('Levels 17–26 suits Rook (level 20)')
    expect(why).toContain('3 wishlist items drop here')
    expect(why).toMatch(/\d+ drops a Rogue can use/)
    // No invented numbers: no percentages or scores anywhere.
    expect(why).not.toMatch(/%|score/i)
  })

  test('the shell\'s active character drives fit and recommendations, with no selector of its own', async () => {
    api()
    renderWithSession(<Page active={shell(BRICK)} />)
    await screen.findByRole('link', { name: /^The Deadmines/ })
    expect(screen.queryByRole('combobox', { name: 'Character' })).toBeNull()
    openFilters()
    fireEvent.click(await screen.findByRole('checkbox', { name: /Recommended for Brick/ }))
    await waitFor(() => expect(screen.getAllByRole('link').map((link) => link.getAttribute('aria-label'))).toEqual([expect.stringMatching(/^Molten Core/)]))
    expect(within(card('Molten Core')).getByText('Recommended').getAttribute('title')).toContain('Level 60 suits Brick')
    // The sidebar's choice is not pinned into the URL.
    expect(window.location.search).not.toContain('character=')
  })

  test('a ?character= deep link wins; with a shell it is adopted and dropped from the URL', async () => {
    api()
    resetHarness('?character=char-2')
    renderWithSession(<Page />)
    await screen.findByRole('link', { name: /^The Deadmines/ })
    openFilters()
    expect(await screen.findByRole('checkbox', { name: /Recommended for Brick/ })).toBeTruthy()

    resetHarness('?character=char-2&kind=raid')
    const select = vi.fn()
    renderWithSession(<Page active={shell(ROOK, select)} />)
    await waitFor(() => expect(select).toHaveBeenCalledWith('char-2'))
    await waitFor(() => expect(window.location.search).toBe('?kind=raid'))
  })

  test('dungeons come first by recommended level, then raids under their own heading', async () => {
    api()
    renderWithSession(<Page />)
    await screen.findByRole('link', { name: /^The Deadmines/ })
    const sections = screen.getAllByRole('region')
    expect(sections.map((section) => section.getAttribute('aria-labelledby'))).toEqual(['gw-atlas-section-dungeons', 'gw-atlas-section-raids'])
    expect(within(sections[1]).getAllByRole('link').map((link) => link.getAttribute('aria-label'))).toEqual([expect.stringMatching(/^Molten Core/)])
    const levels = within(sections[0]).getAllByRole('link').map((link) => Number(/Levels? (\d+)/.exec(link.getAttribute('aria-label'))?.[1] ?? Infinity))
    expect(levels).toEqual([...levels].sort((a, b) => a - b))
  })

  test('without reference fields (sprint-1 backend) the cards still work', async () => {
    api({ list: FIXTURE_DUNGEON_LIST_SPRINT1, wishlists: { 'char-1': FIXTURE_WISHLIST } })
    renderWithSession(<Page />)
    await screen.findByRole('link', { name: /^The Deadmines/ })
    await waitFor(() => expect(card('The Deadmines').textContent).toContain('2 wishlist drops'))
    expect(card('The Deadmines').textContent).not.toContain('reference')
  })

  test('filters combine; nothing matching offers a way back', async () => {
    api()
    renderWithSession(<Page />)
    await screen.findByRole('link', { name: /^The Deadmines/ })
    fireEvent.click(screen.getByRole('button', { name: 'Raids' }))
    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(1))
    expect(screen.getByRole('button', { name: 'Raids' }).getAttribute('aria-pressed')).toBe('true')
    openFilters()
    fireEvent.change(screen.getByRole('combobox', { name: 'Zone' }), { target: { value: 'Westfall' } })
    expect(screen.getByRole('button', { name: /^Filters/ }).textContent).toContain('1')
    expect(await screen.findByText('No dungeons match these filters.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(screen.getAllByRole('link').length).toBe(FIXTURE_DUNGEON_LIST.length))
  })

  test('without characters there is no recommendation and Plan my gear is off', async () => {
    api()
    renderWithSession(<Page characters={[]} />)
    await screen.findByRole('link', { name: /^The Deadmines/ })
    expect(screen.queryByRole('checkbox', { name: /Recommended/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Plan my gear' })).toHaveProperty('disabled', true)
  })
})

describe('the modal from the URL', () => {
  test('?open= opens a dungeon over Explore; closing keeps the filters', async () => {
    api()
    resetHarness('?character=char-1&kind=dungeon&open=36&section=bosses&boss=2747')
    renderWithSession(<Page />)
    expect(await screen.findByRole('dialog', { name: 'The Deadmines' })).toBeTruthy()
    expect(await screen.findByRole('article', { name: 'Edwin VanCleef' })).toBeTruthy()
    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(window.location.search).toBe('?character=char-1&kind=dungeon')
  })

  test('the modal is for the active character and has no character selector', async () => {
    api()
    resetHarness('?open=36')
    renderWithSession(<Page active={shell(BRICK)} />)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByRole('combobox', { name: 'Character' })).toBeNull()
    expect(dialog.textContent).toContain('For Brick')
  })
})

// The Dungeons page: an open dungeon is a page in place of the grid.
function Dungeons({ characters = [ROOK, BRICK] }) {
  return (
    <Routed>
      {(query) => (
        <AtlasPageSwitch queryString={query} characters={characters}>
          <DungeonExplore queryString={query} characters={characters} />
        </AtlasPageSwitch>
      )}
    </Routed>
  )
}

describe('the dungeon page', () => {
  test('?open= shows the dungeon as its own page; an old boss link still opens that boss', async () => {
    api()
    resetHarness('?character=char-1&kind=dungeon&open=36&section=bosses&boss=2747')
    renderWithSession(<Dungeons />)
    const page = await screen.findByRole('region', { name: 'The Deadmines' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('link', { name: /^Wailing Caverns/ })).toBeNull()
    expect(await within(page).findByRole('article', { name: 'Edwin VanCleef' })).toBeTruthy()
    expect(within(page).getByRole('navigation', { name: 'Bosses' }).textContent).toContain('Rhahk\'Zor')
    // A page is not dismissed by Escape.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('region', { name: 'The Deadmines' })).toBeTruthy()
    const back = within(page).getByRole('link', { name: /All dungeons/ })
    expect(back.getAttribute('href')).toBe('/dashboard/dungeons?character=char-1&kind=dungeon')
    await act(async () => { navigate(back.getAttribute('href')) })
    expect(await screen.findByRole('link', { name: /^The Deadmines/ })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'The Deadmines' })).toBeNull()
  })

  test('sections and bosses change the URL in place, so the page can be linked', async () => {
    api()
    resetHarness('?character=char-1&open=36')
    renderWithSession(<Dungeons />)
    const page = await screen.findByRole('region', { name: 'The Deadmines' })
    fireEvent.click(within(within(page).getByRole('navigation', { name: 'Bosses' })).getByRole('button', { name: /Cookie/ }))
    await waitFor(() => expect(window.location.search).toBe('?character=char-1&open=36&boss=2746'))
    expect(await screen.findByRole('article', { name: 'Cookie' })).toBeTruthy()
    fireEvent.click(within(page).getByRole('button', { name: 'All loot' }))
    await waitFor(() => expect(window.location.search).toBe('?character=char-1&open=36&boss=2746&loot=all'))
    expect(await screen.findByRole('region', { name: 'Edwin VanCleef loot' })).toBeTruthy()
  })
})

// Production, Nov 2026: the image lacked the atlas datasets and the list
// answered 500 loot_dungeons_unavailable. The page must say what failed and
// let the player try again.
describe('when the dungeon list fails', () => {
  test('the error names the HTTP status and code, and Try again loads the list', async () => {
    let failing = true
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockApi([
      { path: '/api/player/loot/dungeons', reply: () => (failing ? { status: 500, body: { error: 'loot_dungeons_unavailable' } } : { dungeons: FIXTURE_DUNGEON_LIST }) },
      { path: /^\/api\/player\/loot\/dungeons\/\d+$/, reply: () => ({ status: 404, body: { error: 'not_found' } }) },
      { path: /^\/api\/player\/wishlists\/[^/]+$/, reply: () => ({ limit: 50, items: [] }) },
      { path: '/api/player/dungeon-runs', reply: () => ({ runs: [], comparisons: [], filters: {} }) },
    ])
    renderWithSession(<Page />)
    const alert = await screen.findByRole('alert', {}, { timeout: 5000 })
    expect(alert.textContent).toContain('The dungeon list could not be loaded (HTTP 500, loot_dungeons_unavailable).')
    expect(errors).toHaveBeenCalled()
    failing = false
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('link', { name: /^The Deadmines/ })).toBeTruthy()
  })

  test('a degraded list (observed loot unavailable) still shows the reference dungeons and says so', async () => {
    const atlasOnly = FIXTURE_DUNGEON_LIST.filter((entry) => entry.atlas)
    mockApi([
      { path: '/api/player/loot/dungeons', reply: () => ({ dungeons: [], atlasDungeons: atlasOnly, degraded: ['catalog'] }) },
      { path: /^\/api\/player\/loot\/dungeons\/\d+$/, reply: () => ({ status: 404, body: { error: 'not_found' } }) },
      { path: /^\/api\/player\/wishlists\/[^/]+$/, reply: () => ({ limit: 50, items: [] }) },
      { path: '/api/player/dungeon-runs', reply: () => ({ runs: [], comparisons: [], filters: {} }) },
    ])
    renderWithSession(<Page />)
    expect(await screen.findByRole('link', { name: /^The Deadmines/ })).toBeTruthy()
    expect(screen.getByRole('note').textContent).toContain('showing reference data only')
  })
})
