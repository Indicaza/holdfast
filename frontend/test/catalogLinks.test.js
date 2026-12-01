import assert from 'node:assert/strict'
import test from 'node:test'
import { catalogLink, catalogRequest, catalogState, isFiltered, withCategory } from '../src/Items/catalogLinks.js'

test('item and recipe links preserve game build and language', () => {
  const scope = { gameBuild: '70338', locale: 'en_US' }
  assert.equal(catalogLink(2589, scope), '/items/2589?build=70338&locale=en_US')
  const url = new URL(catalogLink(null, scope, { q: 'Stone & Cloth', after: 2589 }), 'https://holdfast.example')
  assert.equal(url.searchParams.get('q'), 'Stone & Cloth')
  assert.equal(url.searchParams.get('after'), '2589')
  assert.equal(url.searchParams.get('build'), '70338')
})

test('browsing hides incomplete records and sorts by name unless the address says otherwise', () => {
  const scope = { gameBuild: '70338', locale: 'en_US' }
  assert.equal(catalogRequest(scope, catalogState('')), '/items?build=70338&locale=en_US&sort=name&records=resolved')
  const state = catalogState('?q=2589&category=armor%2Fmail&slot=chest&minLevel=10&sort=quality&incomplete=1&after=5&other=x')
  const request = new URL(catalogRequest(scope, state), 'https://holdfast.example').searchParams
  assert.deepEqual(Object.fromEntries(request), { build: '70338', locale: 'en_US', q: '2589', category: 'armor/mail', slot: 'chest',
    minLevel: '10', sort: 'quality', after: '5' })
  assert.deepEqual(catalogState(new URL(catalogLink(2589, scope, state), 'https://holdfast.example').search), state)
})

test('changing category starts over and drops a slot that cannot apply', () => {
  const state = catalogState('?category=armor&slot=head&quality=3&after=99')
  assert.deepEqual(withCategory(state, 'armor/mail'), { ...state, category: 'armor/mail', after: '' })
  assert.deepEqual(withCategory(state, 'consumables'), { ...state, category: 'consumables', slot: '', after: '' })
  assert.equal(isFiltered(state), true)
  assert.equal(isFiltered(catalogState('?sort=id&incomplete=1&after=4')), false)
})
