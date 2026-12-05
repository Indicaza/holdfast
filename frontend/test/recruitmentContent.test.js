import test from 'node:test'
import assert from 'node:assert/strict'

import {
  foundingMission,
  recruitmentFacts,
} from '../src/Home/recruitmentContent.js'
import { foundingMissionAction } from '../src/Home/FoundingMission/foundingMissionAction.js'

test('recruitment facts stay concise, complete, and unique', () => {
  assert.equal(recruitmentFacts.length, 4)
  assert.equal(new Set(recruitmentFacts.map((fact) => fact.id)).size, 4)
  assert.deepEqual(
    recruitmentFacts.map((fact) => fact.id),
    ['realm', 'region', 'pace', 'recruiting'],
  )

  for (const fact of recruitmentFacts) {
    assert.ok(fact.label)
    assert.ok(fact.value)
    assert.ok(fact.detail)
  }
})

test('recruitment copy identifies the live faction and ruleset', () => {
  const realm = recruitmentFacts.find((fact) => fact.id === 'realm')

  assert.match(realm.detail, /Alliance PvP.*WoW Forever/)
  assert.doesNotMatch(realm.detail, /realm/i)
})

test('recruitment copy describes an active guild, not one being founded', () => {
  const copy = JSON.stringify([
    recruitmentFacts.map(({ label, value, detail }) => [label, value, detail]),
    foundingMission,
  ])

  assert.doesNotMatch(copy, /found(ing|ed)?\b|launch|sign the/i)
})

test('founding mission sends visitors to recruitment and members to quests', () => {
  assert.deepEqual(foundingMissionAction(false), {
    label: 'Join Holdfast',
    href: null,
  })
  assert.deepEqual(foundingMissionAction(true), {
    label: 'View Quests',
    href: '/holdfast/quests',
  })
})
