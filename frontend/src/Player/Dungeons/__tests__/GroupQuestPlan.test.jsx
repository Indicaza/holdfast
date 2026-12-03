import { fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import GroupQuestPlan from '../GroupQuestPlan.jsx'
import { enteredMember, groupQuestPlanModel } from '../groupQuestPlanModel.js'
import { BRICK, ROOK, mockApi, renderWithSession, resetHarness } from './harness.jsx'

// The group plan as POST /api/player/loot/dungeons/36/group-plan answers it
// (backend/src/Atlas/atlasGroupQuestPlan.js): Rook holds 166 and could share
// it with Brick; Pug was added by hand, so nothing about Pug is known.
const GIVER = { name: 'Gryan Stoutmantle', location: { mapId: 1436, x: 0.5633, y: 0.4752, zoneName: 'Westfall' }, editorial: false, verified: false, kind: 'npc' }
const GROUP_PLAN = {
  schemaVersion: 1,
  dungeon: { instanceId: 36, name: 'The Deadmines' },
  members: [
    { key: 'char-1', name: 'Rook', source: 'synced', synced: true, readiness: { readiness: 'missing' } },
    { key: 'char-2', name: 'Brick', source: 'synced', synced: true, readiness: { readiness: 'missing' } },
    { key: 'entered:0', name: 'Pug', source: 'entered', synced: false, readiness: { readiness: 'unknown' } },
  ],
  quests: [
    { questId: 166, name: 'The Defias Brotherhood', relevance: 'dungeon', shareable: 'yes', objectivesInside: true, giver: GIVER, turnIn: null,
      members: [{ key: 'char-1', state: 'accepted', objectivesComplete: true }, { key: 'char-2', state: 'available' }, { key: 'entered:0', state: 'unknown' }],
      holders: ['char-1'], sharers: ['char-1'], receive: ['char-2'], pickup: [], blocked: [], unknown: ['entered:0'], action: 'share' },
    { questId: 167, name: 'Oh Brother. . .', relevance: 'dungeon', shareable: 'unknown', objectivesInside: null, giver: { name: 'Foreman Thistlenettle', location: null }, turnIn: null,
      members: [{ key: 'char-1', state: 'prerequisites', blockedBy: [{ questId: 155, name: 'The Defias Brotherhood' }] }, { key: 'char-2', state: 'available' }, { key: 'entered:0', state: 'unknown' }],
      holders: [], sharers: [], receive: [], pickup: ['char-2'], blocked: ['char-1'], unknown: ['entered:0'], action: 'pickup' },
  ],
  hidden: { notForGroup: 2 },
  counts: {},
  problems: [],
  questList: 'curated',
}

beforeEach(() => resetHarness())
afterEach(() => vi.restoreAllMocks())

describe('the group quest plan', () => {
  test('sends own characters and hand-added members, then lays out who shares and who fetches', async () => {
    const calls = mockApi([{ method: 'POST', path: '/api/player/loot/dungeons/36/group-plan', reply: () => GROUP_PLAN }])
    renderWithSession(<GroupQuestPlan instanceId={36} character={ROOK} characters={[ROOK, BRICK]} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Brick/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Member name' }), { target: { value: 'Pug' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Member race' }), { target: { value: 'Dwarf' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('button', { name: 'Build the group plan' }))
    const table = await screen.findByRole('table', { name: 'Dungeon quests' })
    const post = calls.find((call) => call.method === 'POST')
    expect(post.body).toEqual({ characters: ['char-1', 'char-2'], members: [{ name: 'Pug', race: 'Dwarf', faction: 'alliance', classToken: null, level: null }] })

    const defias = table.querySelector('[data-quest="166"]')
    expect(within(defias).getByText('Rook can share it with Brick.')).toBeTruthy()
    expect(within(defias).getByLabelText('Rook: Has it, ready to turn in')).toBeTruthy()
    expect(within(defias).getByLabelText('Pug: Not known')).toBeTruthy()
    expect(within(defias).getByText('Inside the dungeon')).toBeTruthy()
    expect(within(defias).getByText('Not in our data')).toBeTruthy()
    expect(within(defias).getByRole('link', { name: /Gryan Stoutmantle on the world map/ }).getAttribute('href')).toContain('zone=1436')

    const brother = table.querySelector('[data-quest="167"]')
    expect(within(brother).getByText('Brick must pick it up (whether it can be shared is not known).')).toBeTruthy()
    expect(within(brother).getByText(': location not in our data')).toBeTruthy()
    expect(within(brother).getByText('Where they are is not in our data')).toBeTruthy()
    expect(within(brother).getByLabelText('Rook: Needs chain, after The Defias Brotherhood')).toBeTruthy()
    expect(screen.getByText(/2 quests are not for anyone in this group/)).toBeTruthy()
    expect(within(table).getByText('added by hand')).toBeTruthy()
  })

  test('a failed request says so', async () => {
    mockApi([{ method: 'POST', path: '/api/player/loot/dungeons/36/group-plan', reply: () => ({ status: 404, body: { error: 'dungeon_group_plan_not_found' } }) }])
    renderWithSession(<GroupQuestPlan instanceId={36} character={ROOK} characters={[ROOK]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Build the group plan' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/no quest list, or a character is not yours/)
  })
})

describe('the group plan model', () => {
  test('a hand-added member keeps unknown facts unknown', () => {
    expect(enteredMember({ name: ' Pug ', race: 'Scourge', classToken: 'MAGE', level: '31' })).toEqual({ name: 'Pug', race: 'Scourge', faction: 'horde', classToken: 'MAGE', level: 31 })
    expect(enteredMember({ race: 'Pandaren', classToken: 'MONK', level: '0' })).toEqual({ name: '', race: null, faction: null, classToken: null, level: null })
  })

  test('bad rows and unknown states are not trusted', () => {
    expect(groupQuestPlanModel(null)).toBeNull()
    const model = groupQuestPlanModel({ members: [{ key: 'a', name: 'A' }], quests: [{ questId: 0 }, { questId: 5, action: 'teleport', members: [{ key: 'a', state: 'maybe' }] }] })
    expect(model.quests).toHaveLength(1)
    expect(model.quests[0].action).toBe('unknown')
    expect(model.quests[0].cells[0].state).toBe('unknown')
    expect(model.quests[0].giver).toBeNull()
  })
})
