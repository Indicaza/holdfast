import test from 'node:test'
import assert from 'node:assert/strict'

import {
  averageEquippedItemLevel,
  canonicalEquipmentSlot,
  equipmentSlotKey,
  EQUIPMENT_SLOT_KEYS,
  formatSyncAge,
  normalizeArmory,
  normalizeIntelligence,
} from '../src/Intelligence/model.js'

test('armory parsing degrades incomplete telemetry into stable empty collections', () => {
  const armory = normalizeArmory({
    character: {
      name: 'Sparse',
      level: '12',
      className: 'Mage',
    },
    equipment: null,
    talents: { nodes: null },
    professions: 'old-format',
  })

  assert.equal(armory.character.name, 'Sparse')
  assert.equal(armory.character.level, 12)
  assert.equal(armory.character.className, 'Mage')
  assert.deepEqual(armory.equipment, [])
  assert.deepEqual(armory.talents.nodes, [])
  assert.deepEqual(armory.talents.edges, [])
  assert.deepEqual(armory.professions, [])
  assert.deepEqual(armory.recipes, [])
  assert.deepEqual(armory.stats, {})
  assert.deepEqual(armory.gameData.items, {})
})

test('armory prefers explicit full character names while preserving first and last names', () => {
  const armory = normalizeArmory({
    character: {
      name: 'Rook',
      firstName: 'Rook',
      lastName: 'Ravenstar',
      fullName: 'Rook Ravenstar',
    },
  })

  assert.equal(armory.character.name, 'Rook Ravenstar')
  assert.equal(armory.character.firstName, 'Rook')
  assert.equal(armory.character.lastName, 'Ravenstar')
  assert.equal(armory.character.fullName, 'Rook Ravenstar')
})

test('armory parsing retains reconstructed tree metadata', () => {
  const armory = normalizeArmory({
    talents: {
      configId: 10001,
      treeId: 20001,
      treeIds: [20001, 20002],
      pointsSpent: 10,
      pointsAvailable: 1,
      nodes: [],
      edges: [],
    },
  })

  assert.equal(armory.talents.configId, 10001)
  assert.equal(armory.talents.treeId, 20001)
  assert.deepEqual(armory.talents.treeIds, [20001, 20002])
  assert.equal(armory.talents.pointsSpent, 10)
  assert.equal(armory.talents.pointsAvailable, 1)
})

test('armory enriches canonical IDs from shared game data while character state wins', () => {
  const armory = normalizeArmory({
    character: { name: 'Rook' },
    gameData: {
      items: {
        11746: {
          id: '11746',
          name: 'Golem Skull Helm',
          iconFileId: 132767,
          qualityId: 3,
          metadata: {
            itemLevel: 35,
            requiredLevel: 25,
            mediaUrl: 'https://render.worldofwarcraft.com/us/icons/56/inv_helmet_25.jpg',
          },
        },
        3860: {
          id: '3860',
          name: 'Mithril Bar',
          iconFileId: 134579,
          metadata: {},
        },
      },
      spells: {
        12975: {
          id: '12975',
          name: 'Last Stand',
          iconFileId: 135871,
          metadata: {
            description: 'Temporarily increases maximum health.',
            mediaUrl: 'https://render.worldofwarcraft.com/us/icons/56/spell_holy_ashestoashes.jpg',
          },
        },
      },
      professions: {
        164: {
          id: '164',
          name: 'Blacksmithing',
          iconFileId: 136241,
          metadata: {},
        },
      },
      recipes: {
        9789: {
          id: '9789',
          name: 'Mithril Spurs',
          iconFileId: 132307,
          metadata: {},
        },
      },
    },
    equipment: [{ itemId: 11746, slot: 'HEAD', itemLevel: 36 }],
    talents: {
      nodes: [{ id: 1, entries: [{ spellId: 12975 }] }],
    },
    professions: [{ id: 164, current: 225, max: 225 }],
    recipes: [{ id: 9789, reagents: [{ itemId: 3860, quantity: 4 }] }],
  })

  assert.equal(armory.equipment[0].name, 'Golem Skull Helm')
  assert.equal(armory.equipment[0].iconFileId, 132767)
  assert.equal(armory.equipment[0].quality, 3)
  assert.equal(armory.equipment[0].requiredLevel, 25)
  assert.equal(armory.equipment[0].itemLevel, 36)
  assert.equal(armory.equipment[0].mediaUrl, 'https://render.worldofwarcraft.com/us/icons/56/inv_helmet_25.jpg')
  assert.equal(armory.talents.nodes[0].entries[0].name, 'Last Stand')
  assert.equal(armory.talents.nodes[0].entries[0].description, 'Temporarily increases maximum health.')
  assert.equal(armory.talents.nodes[0].entries[0].mediaUrl, 'https://render.worldofwarcraft.com/us/icons/56/spell_holy_ashestoashes.jpg')
  assert.equal(armory.professions[0].name, 'Blacksmithing')
  assert.equal(armory.recipes[0].name, 'Mithril Spurs')
  assert.equal(armory.recipes[0].reagents[0].name, 'Mithril Bar')
})

test('Blizzard equipment slot names map onto the paper doll without remapping canonical slots', () => {
  assert.equal(canonicalEquipmentSlot('HeadSlot'), 'HEAD')
  assert.equal(canonicalEquipmentSlot('MainHandSlot'), 'MAINHAND')
  assert.equal(canonicalEquipmentSlot('SecondaryHandSlot'), 'OFFHAND')
  assert.equal(canonicalEquipmentSlot('Finger0Slot'), 'FINGER1')
  assert.equal(canonicalEquipmentSlot('Finger1Slot'), 'FINGER2')
  assert.equal(canonicalEquipmentSlot('Trinket0Slot'), 'TRINKET1')
  assert.equal(canonicalEquipmentSlot('Trinket1Slot'), 'TRINKET2')
  assert.equal(canonicalEquipmentSlot('FINGER1'), 'FINGER1')
  assert.equal(canonicalEquipmentSlot('FINGER2'), 'FINGER2')
  assert.equal(canonicalEquipmentSlot('TRINKET1'), 'TRINKET1')
  assert.equal(canonicalEquipmentSlot('TRINKET2'), 'TRINKET2')
})

test('intelligence parsing ignores malformed collection fields and normalizes counts', () => {
  const data = normalizeIntelligence({
    summary: { characterCount: '3', professionCount: 2, recipeCount: null },
    characters: [{ id: 4, name: null, level: '30' }],
    professions: null,
    classDistribution: [{ name: 'Warrior', count: '2' }],
  })

  assert.equal(data.summary.characterCount, 3)
  assert.equal(data.summary.professionCount, 2)
  assert.equal(data.summary.recipeCount, 0)
  assert.equal(data.characters[0].id, '4')
  assert.equal(data.characters[0].name, 'Unknown adventurer')
  assert.equal(data.characters[0].level, 30)
  assert.deepEqual(data.professions, [])
  assert.deepEqual(data.specDistribution, [])
  assert.deepEqual(data.classDistribution, [{ name: 'Warrior', count: 2 }])
})

test('sync age safely handles missing and malformed timestamps', () => {
  assert.equal(formatSyncAge(null), 'Not synced yet')
  assert.equal(formatSyncAge('not-a-date'), 'Sync time unavailable')
})

test('the ranged slot and ammo map onto the paper doll from slot names and slot ids', () => {
  assert.equal(canonicalEquipmentSlot('RangedSlot'), 'RANGED')
  assert.equal(canonicalEquipmentSlot('AmmoSlot'), 'AMMO')
  assert.equal(equipmentSlotKey({ slot: 'ranged', slotId: 18 }), 'RANGED')
  assert.equal(equipmentSlotKey({ slot: 'ammo', slotId: 0 }), 'AMMO')
  assert.equal(equipmentSlotKey({ slot: 'RangedSlot' }), 'RANGED')
  assert.equal(equipmentSlotKey({ slot: 'shirt', slotId: 4 }), 'SHIRT')
  assert.equal(equipmentSlotKey({ slot: 'tabard', slotId: 19 }), 'TABARD')
  assert.equal(equipmentSlotKey({ slot: 'off_hand', slotId: 17 }), 'OFFHAND')
  // An entry that only carries its inventory slot id (the backend falls back
  // to the id as the slot name) still lands in the right place, slot 0 included.
  assert.equal(equipmentSlotKey({ slot: '18', slotId: 18 }), 'RANGED')
  assert.equal(equipmentSlotKey({ slot: '0', slotId: 0 }), 'AMMO')
  assert.equal(equipmentSlotKey({ slotId: 15 }), 'BACK')
  assert.equal(EQUIPMENT_SLOT_KEYS.length, 20)
})

test('average item level counts the ranged slot but not ammo, shirts or tabards', () => {
  const equipment = [
    { slot: 'head', itemLevel: 60 },
    { slot: 'main_hand', itemLevel: 70 },
    { slot: 'ranged', slotId: 18, itemLevel: 80, equipLocation: 'INVTYPE_RELIC' },
    { slot: 'ammo', slotId: 0, itemLevel: 5, equipLocation: 'INVTYPE_AMMO' },
    { slot: 'shirt', itemLevel: 1 },
    { slot: 'tabard', itemLevel: 1 },
  ]
  assert.equal(averageEquippedItemLevel(equipment), 70)
  assert.equal(averageEquippedItemLevel([{ slot: 'ammo', itemLevel: 5 }]), null)
  assert.equal(averageEquippedItemLevel([]), null)
})
