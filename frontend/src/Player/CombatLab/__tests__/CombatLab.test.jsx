import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { ActiveCharacterContext } from '../../activeCharacter.js'
import CombatLab from '../CombatLab.jsx'

const mocks = vi.hoisted(() => ({ resources: {}, requests: [], responses: {} }))

vi.mock('../../../Auth/sessionContext.js', () => ({ useSession: () => ({ refresh: vi.fn(), signIn: vi.fn() }) }))
vi.mock('../../../Live/useLiveResource.js', () => ({
  useLiveResource: (url) => mocks.resources[url.split('?')[0]] || { status: 'loading', data: null, reload: vi.fn() },
}))
vi.mock('../../../Api/apiClient.js', () => ({
  apiJson: async (url, options = {}) => {
    mocks.requests.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null })
    const response = mocks.responses[url.split('?')[0]]
    if (response instanceof Error) throw response
    return response
  },
}))
vi.mock('../../../Auth/authenticatedMutation.js', () => ({ runAuthenticatedMutation: ({ request }) => request() }))

const CASEY = { id: 'c1', name: 'Casey', className: 'Warrior', level: 60, realm: 'Doomhowl' }
const MIRA = { id: 'c2', name: 'Mira', className: 'Rogue', level: 31 }
const ready = (data) => ({ status: 'ready', data, reload: vi.fn() })

function renderLab(tab, character = CASEY) {
  return render(
    <ActiveCharacterContext.Provider value={{ character, characters: [character], mainCharacterId: '', select() {}, setMain() {} }}>
      <CombatLab tab={tab} />
    </ActiveCharacterContext.Provider>,
  )
}

afterEach(() => {
  cleanup()
  mocks.resources = {}
  mocks.requests.length = 0
  mocks.responses = {}
  globalThis.sessionStorage?.clear()
})

const OVERVIEW = {
  characterId: 'c1', days: 30, encounters: 13, activeMinutes: 13.5, deaths: 2, deathsPerHour: 8.92, completeRatio: 0.92, confidence: 'medium',
  byKind: [{ kind: 'boss', count: 6, activeMinutes: 9.1, completeRatio: 0.83, confidence: 'medium', dps: { p50: 343, p90: 359 }, hps: { p50: 0, p90: 26 },
    dtps: { p50: 518, p90: 647 }, deaths: 1, deathsPerHour: 6.59, trend: { previousCount: 3, previousDpsP50: 296, dpsP50ChangePct: 16, direction: 'up' } }],
  topDeaths: [{ spellId: 15708, name: 'Mortal Strike', npcId: 10440, npcName: 'Baron Rivendare', count: 1, kinds: ['boss'] }],
  provenance: 'observed',
}

describe('How am I doing', () => {
  test('explains combat logging when nothing is recorded', () => {
    mocks.resources['/api/combat-lab/characters/c1/overview'] = ready({ ...OVERVIEW, encounters: 0, byKind: [], topDeaths: [] })
    renderLab('overview')
    expect(screen.getByText('No fights recorded for Casey in the last 30 days.')).toBeTruthy()
    expect(screen.getByText('Record combat logs for Combat Lab')).toBeTruthy()
    expect(screen.getByText('/combatlog')).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
  })

  test('shows rates per kind with sample, confidence, provenance and deaths', () => {
    mocks.resources['/api/combat-lab/characters/c1/overview'] = ready(OVERVIEW)
    renderLab('overview')
    const row = screen.getByRole('row', { name: /Boss/ })
    expect(within(row).getByText('343')).toBeTruthy()
    expect(within(row).getByText('p90 359')).toBeTruthy()
    expect(within(row).getByText('6 fights · 9.1 min')).toBeTruthy()
    expect(within(row).getByText('Medium confidence')).toBeTruthy()
    expect(within(row).getByText(/\+16% median DPS/)).toBeTruthy()
    expect(screen.getAllByText('Observed').length).toBeGreaterThan(0)
    expect(screen.getByText('Mortal Strike')).toBeTruthy()
    expect(screen.getByText('Baron Rivendare')).toBeTruthy()
  })

  test('says when there is no character', () => {
    renderLab('overview', null)
    expect(screen.getByText('No character yet')).toBeTruthy()
  })
})

describe('Combat history', () => {
  test('lists fights and opens one in a dialog', async () => {
    mocks.resources['/api/combat-lab/characters/c1/encounters'] = ready({
      items: [{ encounterKey: 'ce-aaaaaaaaaaaaaaaaaaaaaaaa', startedAt: '2026-12-01T20:00:00Z', durationMs: 96_000, kind: 'boss', outcome: 'kill',
        encounter: { name: 'Ramstein the Gorger' }, zone: { name: 'Stratholme' }, rates: { dps: 347, hps: 0, dtps: 488 }, totals: { deaths: 0 },
        completeness: { missingStart: false, missingEnd: false, playerIdentified: true } }],
      nextCursor: null,
    })
    mocks.responses['/api/combat-lab/characters/c1/encounters/ce-aaaaaaaaaaaaaaaaaaaaaaaa'] = {
      encounterKey: 'ce-aaaaaaaaaaaaaaaaaaaaaaaa', kind: 'boss', outcome: 'kill', durationMs: 96_000, encounter: { name: 'Ramstein the Gorger' },
      zone: { name: 'Stratholme' }, rates: { dps: 347, hps: 0, dtps: 488 }, totals: { deaths: 0 },
      abilities: [{ spellId: 23925, name: 'Shield Slam', casts: 20, hits: 19, crits: 3, damage: 8000 }],
      incoming: [{ spellId: 0, name: 'Melee', npcId: 10439, hits: 40, damage: 30000, max: 1400, avoided: 12 }],
      enemies: [{ npcId: 10439, name: 'Ramstein the Gorger' }], auras: [], deathEvents: [],
      completeness: { missingStart: false, missingEnd: true, playerIdentified: true, advanced: true, linesUnparsed: 0, truncated: 0 },
    }
    renderLab('history')
    expect(screen.getByRole('region', { name: 'Fights' })).toBeTruthy()
    expect(screen.getByText('1 fight, all shown.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Ramstein the Gorger' }))
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(within(dialog).getByText('Shield Slam')).toBeTruthy())
    expect(within(dialog).getByText('The log ends before the fight did.')).toBeTruthy()
    expect(within(dialog).getByText('You did not die in this fight.')).toBeTruthy()
  })
})

describe('What should I buy', () => {
  test('plans in copper and adds the list to the wishlist', async () => {
    mocks.responses['/api/combat-lab/characters/c1/shopping-list'] = {
      model: { unit: 'score', confidence: 'medium', weightsVersion: 'upgrade-weights/2026-12-11.1' }, market: { marketKey: 'game:us:doomhowl:alliance' },
      budgetCopper: 1_000_000, spentCopper: 950_000, totalValue: 165,
      items: [{ itemId: 13372, slot: 'mainHand', hand: 'twoHand', qualityId: 3, usableAt: 55, gainPct: 12.7, lifetimeLevels: null, value: 165,
        source: { kind: 'auction', priceCopper: 950_000, seenAgo: 'seen 3 h ago', provenance: 'observed' }, caveats: ['listing_may_be_gone'], data: { name: "Slavedriver's Cane" } }],
      frontier: [{ costCopper: 85_000, value: 6.3, itemIds: [11675] }, { costCopper: 950_000, value: 165, itemIds: [13372] }],
      notes: ['A note.'], caveats: ['Gains are estimates.'],
    }
    mocks.responses['/api/combat-lab/characters/c1/shopping-list/wishlist'] = { results: [{ itemId: 13372, status: 'added' }] }
    renderLab('shopping')
    fireEvent.change(screen.getByLabelText(/^Budget/), { target: { value: '100' } })
    fireEvent.click(screen.getByRole('button', { name: 'Plan purchases' }))
    await screen.findAllByText("Slavedriver's Cane")
    expect(mocks.requests[0].body).toEqual({ budgetCopper: 1_000_000, horizonLevels: 5 })
    expect(screen.getByText(/Auction House · seen 3 h ago/)).toBeTruthy()
    expect(screen.getByText('The listing may be gone')).toBeTruthy()
    expect(screen.getByText('Estimate')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: "Add it to Casey's wishlist" }))
    await screen.findByText('Added 1 item to the wishlist.')
    expect(mocks.requests.at(-1)).toMatchObject({ method: 'POST', body: { itemIds: [13372] } })
  })

  test('refuses a budget that is not gold', () => {
    renderLab('shopping')
    fireEvent.change(screen.getByLabelText(/^Budget/), { target: { value: 'lots' } })
    expect(screen.getByRole('button', { name: 'Plan purchases' }).disabled).toBe(true)
    expect(screen.getByText('Enter a gold amount, for example 150 or 12.5.')).toBeTruthy()
  })
})

describe('Simulation', () => {
  test('one line for a character the engine cannot simulate', () => {
    renderLab('simulation', MIRA)
    expect(screen.getByText(/level 60 Warriors only/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Simulate current gear' })).toBeNull()
  })

  test('queues a simulation and explains an expired job', async () => {
    mocks.responses['/api/combat-lab/characters/c1/simulations'] = {
      jobId: 'sim-1', status: 'expired', pollAfterMs: null, error: { code: 'bridge_offline', message: '' }, caveats: [], warnings: [], result: null, engine: {},
    }
    renderLab('simulation')
    expect(screen.getByRole('link', { name: 'wowsims' }).getAttribute('href')).toBe('https://github.com/wowsims/forever')
    fireEvent.click(screen.getByRole('button', { name: 'Simulate current gear' }))
    await screen.findByText('Expired')
    expect(screen.getByText('gw sim install')).toBeTruthy()
  })

  test('shows simulated metrics with their spread', async () => {
    mocks.responses['/api/combat-lab/characters/c1/simulations'] = {
      jobId: 'sim-2', status: 'completed', pollAfterMs: null, error: null, warnings: [], engine: { version: 'v1.0.38' },
      caveats: [{ kind: 'talent', id: 'traits', reason: 'simulated without talents' }],
      result: { iterations: 2000, errorPct: 0.4, confidence: 'medium', metrics: { dps: { mean: 612.3, stdev: 40.1 }, threat: { mean: 980, stdev: 70 } } },
      settings: { encounter: 'single_target', buffs: 'party' },
    }
    renderLab('simulation')
    fireEvent.click(screen.getByRole('button', { name: 'Simulate current gear' }))
    const row = (await screen.findByText('DPS')).closest('tr')
    expect(within(row).getByText('612.3')).toBeTruthy()
    expect(within(row).getByText('± 40.1')).toBeTruthy()
    expect(screen.getByText(/2,000 iterations, Single target, party buffs/)).toBeTruthy()
    expect(screen.getByText('simulated without talents')).toBeTruthy()
  })
})
