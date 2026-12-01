import { expect, test } from '@playwright/test'

const mapPath = '/api/game-data/v1/world-atlas/map'
const sourceKey = 'loot:creature:npc-123'

test('guests open World Atlas links, find drops, and read aggregate evidence without private requests', async ({ page }) => {
  const privateRequests = []
  const mapQueries = []
  page.on('request', (request) => {
    if (/\/api\/(player|intelligence)\//.test(request.url())) privateRequests.push(request.url())
  })
  await page.route(`**${mapPath}*`, (route) => {
    const q = new URL(route.request().url()).searchParams.get('q')
    mapQueries.push(q)
    return route.fulfill({ json: {
      points: [], zones: [], truncated: false,
      sources: q ? [{ sourceKey, discipline: 'loot', name: 'Plains Stalker', observations: 3, zones: 0 }] : [],
    } })
  })
  await page.route('**/api/game-data/v1/world-atlas/sources/*', (route) => route.fulfill({ json: {
    source: { sourceKey, name: 'Plains Stalker', discipline: 'loot', kind: 'creature' },
    outputs: [{ itemId: 2589, itemKey: 'item:2589', name: 'Linen Cloth', drops: 3, quantity: 3 }],
    summary: { observations: 3 }, evidence: { dropRatesAvailable: false },
  } }))

  await page.goto('/map?zone=1436&mark=0.56,0.47&label=Meeting+point')
  const map = page.locator('.gw-rmap--full')
  await expect(map.getByRole('application', { name: /^World Atlas of Azeroth/ })).toBeVisible()
  await expect(map.getByRole('button', { name: 'Meeting point (marked spot)' })).toBeVisible()
  await expect(map.getByText('No public observations available yet.')).toBeVisible()
  const layersToggle = map.getByRole('button', { name: 'Map layers' })
  const search = map.getByRole('searchbox', { name: 'Find a resource or drop' })
  await expect(layersToggle).toHaveAttribute('aria-expanded', 'false')
  await expect(search).toBeVisible()
  await search.pressSequentially('Linen Cloth')
  await expect(layersToggle).toHaveAttribute('aria-expanded', 'true')
  await map.getByRole('button', { name: 'Plains Stalker details' }).click()
  const detail = page.getByRole('dialog', { name: 'Plains Stalker' })
  await expect(detail.getByRole('columnheader', { name: 'Sightings' })).toBeVisible()
  await expect(detail.getByRole('columnheader', { name: 'Chance' })).toHaveCount(0)
  await expect(detail.getByText('Linen Cloth')).toBeVisible()
  await expect(page).toHaveURL(/resource=loot%3Acreature%3Anpc-123/)
  await expect(page).toHaveURL(/mark=0.56%2C0.47/)
  expect(mapQueries.filter(Boolean)).toEqual(['Linen Cloth'])
  expect(privateRequests).toEqual([])
})

test('a guest Drop rates bookmark opens World Atlas with its discovery filters', async ({ page }) => {
  await page.goto('/dashboard/farming?q=Peacebloom&discipline=herbalism')
  await expect(page.getByRole('heading', { name: 'World Atlas', exact: true })).toBeVisible()
  await expect(page.getByRole('application', { name: /^World Atlas of Azeroth/ })).toBeVisible()
  await expect(page.getByText('Herbalism only')).toBeVisible()
  await expect(page).toHaveURL(/q=Peacebloom&discipline=herbalism/)
})

test('the legend expands matching branches and keeps mixed visibility and location navigation in sync', async ({ page }) => {
  const spider = { sourceKey: 'loot:creature:npc-30', name: 'Forest Spider', discipline: 'loot', creatureType: 'beast', observations: 6, zones: 1 }
  const wolf = { sourceKey: 'loot:creature:npc-299', name: 'Young Wolf', discipline: 'loot', creatureType: 'beast', observations: 3, zones: 0 }
  const unknown = { sourceKey: 'loot:creature:npc-999999', name: 'Strange Creature', discipline: 'loot', observations: 3, zones: 0 }
  const copper = { sourceKey: 'mining:ore-vein:copper-vein', name: 'Copper Vein', discipline: 'mining', observations: 3, zones: 0 }
  const queries = []
  await page.route(`**${mapPath}*`, (route) => {
    const q = new URL(route.request().url()).searchParams.get('q')
    queries.push(q)
    return route.fulfill({ json: {
      zones: [{ mapId: 1436, zone: 'Westfall' }],
      points: [{ sourceKey: spider.sourceKey, mapId: 1436, x: 0.51, y: 0.49, observations: 6 }],
      sources: q ? [spider] : [spider, wolf, unknown, copper],
    } })
  })
  await page.route('**/api/game-data/v1/world-atlas/sources/*', (route) => route.fulfill({ json: {
    source: { ...spider, kind: 'creature' }, outputs: [], evidence: { dropRatesAvailable: false },
  } }))
  await page.goto('/map?zone=1436&dungeons=0')
  const map = page.locator('.gw-rmap--full')
  const trigger = map.getByRole('button', { name: /Map layers/ })
  await trigger.click()
  const legend = map.getByRole('complementary', { name: 'Map legend' })
  const beasts = legend.getByRole('button', { name: 'Beasts' })
  await expect(beasts).toHaveAttribute('aria-expanded', 'false')
  await expect(legend.getByRole('button', { name: 'Mining' })).toBeVisible()
  await expect(legend.getByRole('button', { name: 'Unclassified' })).toBeVisible()

  const copperCheckbox = legend.getByRole('checkbox', { name: 'Show Copper Vein on the map' })
  await copperCheckbox.uncheck()
  const search = map.getByRole('searchbox')
  await search.fill('Beasts')
  await expect(beasts).toHaveAttribute('aria-expanded', 'true')
  await expect(legend.getByRole('button', { name: 'Forest Spider details' })).toBeVisible()
  await expect(legend.getByRole('button', { name: 'Unclassified' })).toHaveCount(0)
  expect(queries).not.toContain('Beasts')
  const family = legend.getByRole('checkbox', { name: 'Show all Beasts on the map' })
  const spiderCheckbox = legend.getByRole('checkbox', { name: 'Show Forest Spider on the map' })
  await spiderCheckbox.uncheck()
  await expect(family).toBeChecked({ indeterminate: true })
  await expect(legend.getByRole('checkbox', { name: 'Show all Creatures on the map' })).toBeChecked({ indeterminate: true })
  await family.click()
  await expect(spiderCheckbox).toBeChecked()
  await family.uncheck()
  await expect(legend.getByRole('checkbox', { name: 'Show Young Wolf on the map' })).not.toBeChecked()
  await legend.getByRole('button', { name: 'Show all', exact: true }).click()
  await expect(family).toBeChecked()

  await search.fill('Forest Spider')
  await expect(legend.getByRole('button', { name: 'Young Wolf details' })).toHaveCount(0)
  await expect.poll(() => queries.at(-1)).toBe('Forest Spider')
  await search.clear()
  await expect(beasts).toHaveAttribute('aria-expanded', 'false')
  await expect(copperCheckbox).not.toBeChecked()
  await trigger.click()
  const marker = map.locator('.gw-rmap__marker').first()
  await expect(marker).toBeVisible()
  const at = await marker.boundingBox()
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2)
  const details = map.getByRole('dialog', { name: 'Forest Spider' })
  await expect(details).toBeVisible()
  await details.getByRole('button', { name: 'Close details' }).click()
  await expect(beasts).toHaveAttribute('aria-expanded', 'true')
  await expect(legend.getByRole('button', { name: 'Forest Spider details' })).toHaveAttribute('aria-current', 'true')

  await legend.getByRole('button', { name: 'Observed locations for Forest Spider' }).click()
  await expect(details.getByRole('heading', { name: 'Where to find it' })).toBeFocused()
  await details.getByRole('region', { name: 'Where to find it' }).getByRole('button', { name: /^Westfall/ }).first().click()
  await expect(details).toBeHidden()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(map.getByRole('navigation', { name: 'Map location' })).toContainText('Westfall')
})
