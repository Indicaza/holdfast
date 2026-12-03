import { readFileSync } from 'node:fs'

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'vitest'

import { LootList } from '../../Player/Dungeons/AtlasLoot.jsx'
import { recordReferenceTooltip } from '../../Player/Dungeons/atlasModel.js'
import { ItemLabel } from '../../Player/ui.jsx'
import EquipmentPaperDoll from '../EquipmentPaperDoll.jsx'
import { GameTooltipCard, GameTooltipHover } from '../GameTooltip.jsx'

// One dungeon drop, the way each page that shows it receives it, must look
// the same on every page: the Dungeon Journal's loot grid, the wishlist,
// the item catalog (its card and its search results) and the paper doll.

afterEach(cleanup)

const COPPER = '|TInterface\\MoneyFrame\\UI-CopperIcon:0:0:2:0|t'
const SILVER = '|TInterface\\MoneyFrame\\UI-SilverIcon:0:0:2:0|t'
const BAG_ICON = '|Tinterface/addons/bagbrother/art/garrison_building_salvageyard:12:12:6:0|t'

// Smite's Mighty Hammer (Deadmines) as Guildweaver captured the rendered
// GameTooltip: the client's colors, a hyperlink in the set line, an escaped
// pipe, an atlas and a texture, a line break, its coins, and BagBrother's
// rows on the end.
const LINES = [
  { left: "Smite's Mighty Hammer", leftColor: { r: 0, g: 0.44, b: 0.87 } },
  { left: 'Binds when picked up' },
  { left: 'Two-Hand', right: 'Mace' },
  { left: '43 - 65 Damage', right: 'Speed 3.50' },
  { left: '(15.4 damage per second)' },
  { left: '+11 Strength' },
  { left: '+5 Agility' },
  { left: 'Durability 85 / 85' },
  { left: 'Classes: |cffc79c6eWarrior|r, |cfff58cbaPaladin|r' },
  { left: 'Requires Level 18', leftColor: { r: 1, g: 0.13, b: 0.13 } },
  { left: '|cff00ff00Equip: Increases your chance to hit by 1%.|r' },
  { left: '|cff00ff00Chance on hit: Wounds the target for 12 damage.|nStacks up to 3 times.|r' },
  { left: '|cff00ff00Use: Shout || roar.|r' },
  { left: '|cffffd200|Hitem:5191::::|h[Defias Set]|h (0/5)|r' },
  { left: '|A:Professions-Icon-Quality-Tier1:16:16|a |cff808080(2) Set: +8 Armor.|r' },
  { left: '<img src=x onerror="window.pwned=1">' },
  { left: `Sell Price: 41${SILVER} 97${COPPER}` },
  { blank: true },
  { left: '|nTotal: |cffffffff2|r' },
  { left: '|A:raceicon-human-male:16:16:0:0|a |cffc69b6dRook Smith|r', right: `|cffc69b6d2${BAG_ICON}|r` },
]

const SHOWN = [
  "Smite's Mighty Hammer", 'Binds when picked up', 'Two-HandMace', '43 - 65 DamageSpeed 3.50', '(15.4 damage per second)', '+11 Strength', '+5 Agility',
  'Durability 85 / 85', 'Classes: Warrior, Paladin', 'Requires Level 18', 'Equip: Increases your chance to hit by 1%.',
  'Chance on hit: Wounds the target for 12 damage.\nStacks up to 3 times.', 'Use: Shout | roar.', '[Defias Set] (0/5)', ' (2) Set: +8 Armor.',
  '<img src=x onerror="window.pwned=1">', 'Sell Price: 41 97',
]

const ITEM = { itemId: 7230, itemKey: 'i:7230', name: "Smite's Mighty Hammer", qualityId: 3, iconFileDataId: 133053, sellPrice: 4197,
  tooltip: { source: 'game', lines: LINES } }

function lines(tooltip) {
  return [...tooltip.querySelectorAll('.game-tooltip__line')].map((line) => line.textContent)
}

function expectGameRendering(tooltip) {
  expect(lines(tooltip)).toEqual(SHOWN)
  const title = tooltip.querySelector('.game-tooltip__title')
  expect(title.className).toContain('item-quality-3')
  expect(title.querySelector('span').getAttribute('style')).toBe('color: rgb(0, 112, 222);')
  // No markup or other add-ons' rows show, and nothing in the text becomes HTML.
  expect(tooltip.textContent).not.toMatch(/\|[cCrRTtAaHhn]|Rook|Total|bagbrother|MoneyFrame|Retrieving/)
  expect(tooltip.querySelector('img[onerror]')).toBeNull()
  expect(window.pwned).toBeUndefined()
  expect([...tooltip.querySelectorAll('img.wow-text__coin')].map((coin) => coin.getAttribute('src'))).toEqual([
    '/inventory-art/coin-silver.webp', '/inventory-art/coin-copper.webp',
  ])
  const green = [...tooltip.querySelectorAll('span[style]')].filter((span) => span.getAttribute('style') === 'color: rgb(0, 255, 0);')
  expect(green.map((span) => span.textContent)).toContain('Equip: Increases your chance to hit by 1%.')
}

describe('one dungeon drop, every page', () => {
  test('the Dungeon Journal loot grid', () => {
    render(<LootList rows={[{ item: ITEM, source: 'Mr. Smite', sourceKey: 'boss:646', sourceKind: 'boss', observed: true }]} wishes={new Map()} character={null} onToggle={() => {}} />)
    fireEvent.pointerEnter(document.querySelector('button.gw-slot').parentElement, { pointerType: 'mouse' })
    expectGameRendering(screen.getByRole('tooltip'))
  })

  test('the Dungeon Journal item inspector', () => {
    render(<LootList rows={[{ item: ITEM, source: 'Mr. Smite', sourceKey: 'boss:646', sourceKind: 'boss', observed: true }]} wishes={new Map()} character={null} onToggle={() => {}} />)
    fireEvent.click(document.querySelector('button.gw-slot'))
    expectGameRendering(document.querySelector('.gw-itempop .game-tooltip'))
  })

  test('the wishlist', () => {
    const { container } = render(<ItemLabel item={ITEM} size={40} />)
    fireEvent.mouseEnter(container.querySelector('.game-tooltip-hover'))
    expectGameRendering(screen.getByRole('tooltip'))
  })

  test('the item catalog: its description card and a search result', () => {
    const { container } = render(<GameTooltipCard item={{ ...ITEM, tooltip: undefined, tooltipLines: LINES }} />)
    expectGameRendering(container.querySelector('.game-tooltip--card'))
    cleanup()
    const result = render(<GameTooltipHover item={{ ...ITEM, tooltip: undefined, tooltipLines: LINES }}><a href="/items/7230">Hammer</a></GameTooltipHover>)
    fireEvent.mouseEnter(result.container.querySelector('.game-tooltip-hover'))
    expectGameRendering(screen.getByRole('tooltip'))
  })

  test('the paper doll', () => {
    const equipped = { slot: 'main_hand', slotId: 16, itemId: 7230, name: "Smite's Mighty Hammer", quality: 3, itemLevel: 23, equipLocation: 'INVTYPE_2HWEAPON',
      tooltip: { source: 'GameTooltip', method: 'SetInventoryItem', rendered: true, complete: true, lines: LINES } }
    render(<EquipmentPaperDoll equipment={[equipped]} />)
    fireEvent.mouseEnter(screen.getByRole('button', { name: "Main Hand: Smite's Mighty Hammer" }).parentElement)
    expectGameRendering(screen.getByRole('tooltip'))
  })
})

// A render made before the client had the item's data, as older add-ons sent it.
const WAITING = { source: 'GameTooltip', lines: [{ left: 'Retrieving item information', leftColor: { r: 1, g: 0.13, b: 0.13 } }, { left: 'Item ID: 7230' }] }

describe('a capture still waiting for the item', () => {
  test('the loot grid shows the reference facts, never the placeholder', () => {
    const item = { ...ITEM, tooltip: WAITING, slot: 'Two-Hand', itemSubclass: 'Two-Handed Maces', itemLevel: 23, requiredLevel: 18, bindType: 'BoP',
      weapon: { minDamage: 43, maxDamage: 65, speed: 3.5, dps: 15.4 }, stats: [{ stat: 'Strength', value: 11 }], factSources: ['wago-classic-era'] }
    render(<LootList rows={[{ item, source: 'Mr. Smite', sourceKey: 'boss:646', sourceKind: 'boss', reference: true }]} wishes={new Map()} character={null} onToggle={() => {}} />)
    fireEvent.pointerEnter(document.querySelector('button.gw-slot').parentElement, { pointerType: 'mouse' })
    const tooltip = screen.getByRole('tooltip')
    expect(lines(tooltip)).toEqual([
      "Smite's Mighty Hammer", 'Item Level 23', 'Binds when picked up', 'Two-HandMace', '43 - 65 DamageSpeed 3.50', '(15.4 damage per second)', '+11 Strength',
      'Requires Level 18', 'Classic reference',
    ])
    expect(tooltip.textContent).not.toMatch(/Retrieving|Item ID/)
  })

  test('the wishlist shows the record\'s reference facts, labelled as such', () => {
    // A wishlist item the site knows only from reference loot (lootItemFacts).
    const item = { itemId: 7230, itemKey: 'i:7230', name: "Smite's Mighty Hammer", qualityId: 3, itemLevel: 23, requiredLevel: 18, slot: 'Two-Hand',
      itemSubclass: 'Two-Handed Maces', bindType: 1, tooltip: { lines: [], source: null, gameBuild: null },
      reference: { kind: 'gear', armor: null, weapon: { minDamage: 43, maxDamage: 65, speed: 3.5, dps: 15.4 }, stats: [{ stat: 'Strength', value: 11 }],
        setName: null, bindType: 'BoP', tier: 'classic-reference', verifiedForForever: false } }
    const { container } = render(<ItemLabel item={item} size={40} reference={recordReferenceTooltip(item)} />)
    fireEvent.mouseEnter(container.querySelector('.game-tooltip-hover'))
    const tooltip = screen.getByRole('tooltip')
    expect(lines(tooltip)).toEqual([
      "Smite's Mighty Hammer", 'Item Level 23', 'Binds when picked up', 'Two-HandMace', '43 - 65 DamageSpeed 3.50', '(15.4 damage per second)', '+11 Strength',
      'Requires Level 18', 'Reference data',
    ])
    expect(tooltip.textContent).not.toContain('Full tooltip arrives')
  })

  test('with nothing else known, the item waits for a real capture', () => {
    const { container } = render(<ItemLabel item={{ ...ITEM, tooltip: WAITING }} size={40} />)
    fireEvent.mouseEnter(container.querySelector('.game-tooltip-hover'))
    const tooltip = screen.getByRole('tooltip')
    expect(lines(tooltip)).toEqual(["Smite's Mighty Hammer", 'Rare', 'Full tooltip arrives once a Guildweaver player sees this item in game.'])
  })
})

describe('tooltip frames', () => {
  const css = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

  test('every page names an item in the client\'s own quality colours', () => {
    const tooltip = css('../GameTooltip.css')
    const palette = ['#9d9d9d', '#fff', '#1eff00', '#0070dd', '#a335ee', '#ff8000', '#e6cc80', '#00ccff']
    palette.forEach((color, quality) => expect(tooltip).toContain(`.game-tooltip .item-quality-${quality} { color: ${color}; }`))
    // The journal's frame keeps its look but not colours of its own.
    expect(css('../../Player/Dungeons/DungeonJournal.css')).not.toMatch(/\.gw-journal-tooltip \.item-quality-\d/)
  })

  test('a tooltip never grows past the window: long lines wrap', () => {
    const tooltip = css('../GameTooltip.css')
    expect(tooltip).toMatch(/\.game-tooltip \{[^}]*max-width: min\(22rem, 86vw\)/)
    expect(tooltip).toMatch(/\.game-tooltip__line \{[^}]*overflow-wrap: anywhere/)
    expect(css('../../WowAssets/WowIcon.css')).toMatch(/\.item-tooltip\.item-tooltip--floating \{[^}]*max-height: calc\(100vh - 24px\)/)
  })
})
