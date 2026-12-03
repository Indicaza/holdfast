import { screen, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'

import { PublicDataContext } from '../../../Api/publicData.js'
import OBSERVED from '../__fixtures__/observedDungeonLoot.public.json'
import DungeonDetailModal from '../DungeonDetailModal.jsx'
import { mockApi, renderWithSession, resetHarness } from './harness.jsx'

// The public Dungeon Atlas as a guest sees it, from the response the
// backend's pipeline test serves after a run (backend/test/dungeonLootPipeline.test.js
// keeps this fixture current): drops confirmed on a corpse sit under that
// boss or creature; everything else seen in the dungeon (unattributed
// windows, loot messages, group rolls) sits in the dungeon's own section.

const named = (name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(,|$)`)
const slotIn = (scope, name) => within(scope).queryByRole('button', { name: named(name) })

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
beforeEach(() => resetHarness())
afterEach(() => vi.restoreAllMocks())

test('a guest sees dungeon-level observations in their own section, and confirmed drops on their boss and trash', async () => {
  const calls = mockApi([{ path: '/api/game-data/v1/dungeons/36', reply: () => OBSERVED }])
  renderWithSession(
    <PublicDataContext.Provider value>
      <DungeonDetailModal instanceId={36} dungeons={[]} character={null} characters={[]} onCharacter={() => {}} onNavigate={() => {}} onClose={() => {}} section="loot" />
    </PublicDataContext.Provider>,
  )
  const boss = await screen.findByRole('region', { name: 'Edwin VanCleef loot' })
  expect(calls.some((call) => call.path === '/api/game-data/v1/dungeons/36')).toBe(true)
  expect(slotIn(boss, 'Cape of the Brotherhood')).toBeTruthy()
  expect(slotIn(boss, 'Emberstone Staff')).toBeTruthy()
  expect(slotIn(screen.getByRole('region', { name: 'Defias Pirate loot' }), 'Phantom Shield')).toBeTruthy()

  const dungeon = screen.getByRole('region', { name: 'Unknown source' })
  expect(dungeon.textContent).toContain('no source recorded')
  for (const name of ['Gloomshard Band', 'Deviate Scale Belt', 'Corpse Rompers', 'Linen Cloth']) {
    expect(slotIn(dungeon, name), name).toBeTruthy()
    expect(slotIn(boss, name), `${name} is not VanCleef's`).toBeNull()
  }
  // Both rings the group rolled for (one name, two items) are the dungeon's, never the boss's.
  expect(within(dungeon).getAllByRole('button', { name: named('Band of Echoes') })).toHaveLength(2)
  expect(slotIn(boss, 'Band of Echoes')).toBeNull()
})
