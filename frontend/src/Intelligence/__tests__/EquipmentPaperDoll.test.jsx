import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'vitest'

import EquipmentPaperDoll from '../EquipmentPaperDoll.jsx'

afterEach(cleanup)

// Equipment as the armory serves it from Guildweaver's Classic-era capture.
const equipment = [
  { slot: 'head', slotId: 1, itemId: 12640, name: 'Lionheart Helm', quality: 4, itemLevel: 62, equipLocation: 'INVTYPE_HEAD' },
  { slot: 'back', slotId: 15, itemId: 13340, name: 'Cape of the Black Baron', quality: 3, itemLevel: 63, equipLocation: 'INVTYPE_CLOAK' },
  { slot: 'shirt', slotId: 4, itemId: 6795, name: "White Swashbuckler's Shirt", quality: 1, itemLevel: 1, equipLocation: 'INVTYPE_BODY' },
  { slot: 'tabard', slotId: 19, itemId: 5976, name: 'Guild Tabard', quality: 1, itemLevel: 1, equipLocation: 'INVTYPE_TABARD' },
  { slot: 'main_hand', slotId: 16, itemId: 13349, name: 'Scepter of the Unholy', quality: 3, itemLevel: 63, equipLocation: 'INVTYPE_WEAPONMAINHAND' },
  { slot: 'off_hand', slotId: 17, itemId: 10796, name: 'Drakestone', quality: 3, itemLevel: 58, equipLocation: 'INVTYPE_HOLDABLE' },
  { slot: 'ranged', slotId: 18, itemId: 13396, name: "Skul's Ghastly Touch", quality: 3, itemLevel: 62, equipLocation: 'INVTYPE_RANGEDRIGHT' },
  { slot: 'ammo', slotId: 0, itemId: 11285, name: 'Jagged Arrow', quality: 1, itemLevel: 40, equipLocation: 'INVTYPE_AMMO' },
]

function weaponRow(container) {
  return container.querySelector('.paper-doll__weapons')
}

describe('equipment paper doll', () => {
  test('draws the Classic bottom row: main hand, off hand, ranged, then ammo', () => {
    const { container } = render(<EquipmentPaperDoll equipment={equipment} />)
    const row = within(weaponRow(container)).getAllByRole('button')
    expect(row.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Main Hand: Scepter of the Unholy',
      'Off Hand: Drakestone',
      "Ranged: Skul's Ghastly Touch",
      'Ammo: Jagged Arrow',
    ])
    expect(screen.getByRole('button', { name: "Shirt: White Swashbuckler's Shirt" })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Tabard: Guild Tabard' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Back: Cape of the Black Baron' })).toBeTruthy()
  })

  test.each([
    ['a wand', { name: 'Doomshot Wand', equipLocation: 'INVTYPE_RANGEDRIGHT' }],
    ['a thrown weapon', { name: 'Flightblade Throwing Axe', equipLocation: 'INVTYPE_THROWN' }],
    ['a relic', { name: 'Idol of Rejuvenation', equipLocation: 'INVTYPE_RELIC' }],
  ])('puts %s in the ranged slot', (_, ranged) => {
    render(<EquipmentPaperDoll equipment={[{ slot: 'ranged', slotId: 18, itemId: 1, quality: 3, itemLevel: 60, ...ranged }]} />)
    expect(screen.getByRole('button', { name: `Ranged: ${ranged.name}` })).toBeTruthy()
  })

  test('places items that only carry their inventory slot id, ammo in slot 0 included', () => {
    render(<EquipmentPaperDoll equipment={[
      { slot: '18', slotId: 18, itemId: 1, name: 'Rhok\'delar', quality: 4, itemLevel: 75 },
      { slot: '0', slotId: 0, itemId: 2, name: 'Thorium Headed Arrow', quality: 1, itemLevel: 57 },
    ]} />)
    expect(screen.getByRole('button', { name: "Ranged: Rhok'delar" })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Ammo: Thorium Headed Arrow' })).toBeTruthy()
  })

  test('average item level counts the ranged weapon but not ammo, shirt or tabard', () => {
    const { container } = render(<EquipmentPaperDoll equipment={equipment} />)
    const summary = container.querySelector('.paper-doll__gear-summary')
    // (62 + 63 + 63 + 58 + 62) / 5
    expect(within(summary).getByText('62')).toBeTruthy()
    expect(within(summary).getByText('8')).toBeTruthy()
  })

  test('an empty sheet shows twenty labeled slots with the game slot art, back on the chest outline', () => {
    const { container } = render(<EquipmentPaperDoll equipment={[]} variant="sheet" />)
    expect(container.querySelectorAll('.paper-doll__slot--sheet')).toHaveLength(20)
    expect(screen.getByRole('button', { name: 'Ranged empty' }).querySelector('img').getAttribute('src')).toBe('/armory-art/slot-ranged.webp')
    expect(screen.getByRole('button', { name: 'Back empty' }).querySelector('img').getAttribute('src')).toBe('/armory-art/slot-chest.webp')
    expect(screen.getByRole('button', { name: 'Ammo empty' })).toBeTruthy()
  })
})
