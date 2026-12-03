import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test } from 'vitest'

import { plainWowText, wowSegments, wowTooltipLines } from '../../WowAssets/wowText.js'
import { GameTooltipBody } from '../GameTooltip.jsx'

const axe = {
  itemId: 990123, name: "Durgen's Crescent Axe", qualityId: 3, sellPrice: 1186,
  tooltip: {
    source: 'game', lines: [
      { left: "Durgen's Crescent Axe", leftColor: { r: 0, g: 0.44, b: 1 } },
      { left: 'Main Hand', right: 'Axe' },
      { left: '20 - 39 Damage', right: 'Speed 2.40' },
      { left: 'Durability 65 / 65' },
      { sellPrice: true },
    ],
  },
}

describe('client-observed item tooltip', () => {
  test('uses the captured rarity, two-column weapon facts, durability, and the real vendor price', () => {
    const html = renderToStaticMarkup(<GameTooltipBody item={axe} />)
    expect(html).toContain('item-quality-3')
    expect(html).toContain('color:rgb(0, 112, 255)')
    expect(html).toContain('20 - 39 Damage')
    expect(html).toContain('Speed 2.40')
    expect(html).toContain('Durability 65 / 65')
    expect(html).toContain('coin-silver.webp')
    expect(html).toContain('coin-copper.webp')
    expect(html.match(/Sell Price:/g)).toHaveLength(1)
  })

  test('appends the vendor price when the client omitted its placeholder row', () => {
    const withoutMarker = { ...axe, tooltip: { lines: axe.tooltip.lines.filter((line) => !line.sellPrice) } }
    const html = renderToStaticMarkup(<GameTooltipBody item={withoutMarker} />)
    expect(html.match(/Sell Price:/g)).toHaveLength(1)
  })
})

// As Guildweaver captured it, with BagBrother's rows on the end.
const SILVER = '|TInterface\\MoneyFrame\\UI-SilverIcon:0:0:2:0|t'
const COPPER = '|TInterface\\MoneyFrame\\UI-CopperIcon:0:0:2:0|t'
const BAG_ICON = '|Tinterface/addons/bagbrother/art/garrison_building_salvageyard:12:12:6:0|t'
const cloak = (...extra) => ({
  itemId: 990124, name: 'Catacomb Cloak', qualityId: 2, sellPrice: 288,
  tooltip: {
    source: 'GameTooltip', lines: [
      { left: 'Catacomb Cloak', leftColor: { r: 0.12, g: 1, b: 0 } },
      { left: 'Back' },
      { left: '+2 Stamina' },
      { left: 'Equip: +3 Attack Power.' },
      ...extra,
    ],
  },
})
const render = (item) => renderToStaticMarkup(<GameTooltipBody item={item} />)

describe('captured tooltips with markup and other add-ons rows', () => {
  test('a Catacomb Cloak shows its own lines and coins, and none of BagBrother', () => {
    const html = render(cloak(
      { left: `Sell Price: 2${SILVER} 88${COPPER}` },
      { blank: true },
      { left: '|nTotal: |cffffffff6|r' },
      { left: '|A:raceicon-nightelf-male:16:16:0:0|a |cffc69b6dRook Smith|r', right: `|cffc69b6d1${BAG_ICON}|r` },
      { left: '|TInterface\\Glues\\Races:16:16|t Rook Two', right: '|cffc69b6d5|r|cffc0c0c0=3|T130716:12:12:6:0|t +2|T133633:12:12:6:0|t|r' },
      { left: '|A:raceicon-human-male:16:16:0:0|a Rook Cut', right: '16|TInterface/Addons/BagBr' },
    ))
    expect(html).toContain('Equip: +3 Attack Power.')
    expect(html).toContain('color:rgb(31, 255, 0)')
    expect(html).toContain('coin-silver.webp')
    expect(html).toContain('coin-copper.webp')
    expect(html.match(/Sell Price:/g)).toHaveLength(1)
    expect(html).not.toMatch(/\||Rook|Total|raceicon|bagbrother|MoneyFrame/i)
    expect(html).not.toContain('game-tooltip__blank')
  })

  test('a sell price cut off inside its coins gives way to the real one', () => {
    const html = render(cloak({ left: 'Sell Price: 2|TInterface\\MoneyFr' }))
    expect(html.match(/Sell Price:/g)).toHaveLength(1)
    expect(html).toContain('aria-label="0 gold, 2 silver, 88 copper"')
  })

  test('set bonuses, enchantments, makers and prices on the right are kept', () => {
    const html = render(cloak(
      { left: '|cff00ff00Enchanted: +5 Armor|r' }, { left: 'Grave Set (2/5)' }, { left: '(2) Set: +10 Armor.' },
      { left: '|cff00ff00<Made by Rook>|r' }, { left: 'Cost', right: `5${SILVER}` }, { left: 'Requires |cffff2020Level 20|r' },
    ))
    for (const kept of ['Enchanted: +5 Armor', 'Grave Set (2/5)', '(2) Set: +10 Armor.', '&lt;Made by Rook&gt;', '5<img', '<span style="color:#ff2020">Level 20</span>']) {
      expect(html).toContain(kept)
    }
  })
})

describe('wowSegments', () => {
  test.each([
    ['|cff0070dd|Hitem:11746::::|h[Golem Skull Helm]|h|r', '[Golem Skull Helm]'],
    ['|cnIQ4:Epic|r item', 'Epic item'],
    ['|A:raceicon:16:16|a Name|T132:0|t', 'Name'],
    ['Reagents: |nCopper Ore', 'Reagents: \nCopper Ore'],
    ['a 1 |4hour:hrs; cooldown, 2 |4hour:hrs;', 'a 1 hour cooldown, 2 hrs'],
    ['|CFFFFFFFFSword:|R faster', 'Sword: faster'],
    ['a || b | c', 'a | b | c'],
    ['Armor |cff00', 'Armor'],
    ['Armor |Tinterface/icons/inv', 'Armor'],
    ['Armor |Hitem:12', 'Armor'],
    ['|Tbroken |cff00ff00+5 Armor|r', '+5 Armor'],
    ['|r|t|h+5 Armor|', '+5 Armor'],
    ['Use: Rest.\\nRequires a Campfire.', 'Use: Rest.\nRequires a Campfire.'],
    ['|TInterface\\Icons\\INV_Misc_Note_01:0|t Note', 'Note'],
    ['||cffff0000not red||r', '|cffff0000not red|r'],
    ['|Hitem:12::::|h[Cut short', '[Cut short'],
    ['|cnUNKNOWN_FONT_COLOR:Odd|r name', 'Odd name'],
  ])('%s', (text, shown) => {
    expect(plainWowText(text)).toBe(shown)
  })

  test('colors nest, and end with their own reset', () => {
    expect(wowSegments('|cffff0000a|cff00ff00b|rc|rd')).toEqual([
      { text: 'a', color: '#ff0000' }, { text: 'b', color: '#00ff00' }, { text: 'c', color: '#ff0000' }, { text: 'd' },
    ])
  })

  test("a render still waiting for the item's data has no lines", () => {
    expect(wowTooltipLines([{ left: 'Retrieving item information' }, { left: 'Item ID: 5' }])).toEqual([])
    expect(wowTooltipLines(['|cffff2020Retrieving item information|r'])).toEqual([])
    expect(wowTooltipLines([{ left: 'Sword' }, { left: 'One-Hand' }])).toHaveLength(2)
  })

  test('endless text is cut', () => {
    expect(plainWowText('x'.repeat(100000)).length).toBeLessThan(2000)
  })
})
