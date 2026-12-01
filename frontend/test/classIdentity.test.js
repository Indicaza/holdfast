import assert from 'node:assert/strict'
import test from 'node:test'

import { characterClassLabel, classIdentity } from '../src/Intelligence/classIdentity.js'

test('each class has a primary power for unit frames without power telemetry', () => {
  assert.equal(classIdentity('Warrior').power, 'RAGE')
  assert.equal(classIdentity('Rogue').power, 'ENERGY')
  assert.equal(classIdentity('Paladin').power, 'MANA')
  assert.equal(classIdentity('Druid').power, 'MANA')
  assert.equal(classIdentity('').power, 'MANA', 'unknown classes still get a bar color')
})

test('character identity displays the class once when telemetry repeats it in the specialization', () => {
  assert.equal(characterClassLabel({ race: 'Night Elf', spec: 'warrior', className: 'Warrior' }), 'Night Elf Warrior')
  assert.equal(characterClassLabel({ race: 'Night Elf', spec: 'Protection Warrior', className: 'Warrior' }), 'Night Elf Protection Warrior')
  assert.equal(characterClassLabel({ race: 'Night Elf', spec: 'Protection', className: 'Warrior' }), 'Night Elf Protection Warrior')
  assert.equal(characterClassLabel({ race: 'Night Elf', className: 'Warrior' }), 'Night Elf Warrior')
  assert.equal(characterClassLabel({ spec: 'Protection' }), 'Protection')
})
