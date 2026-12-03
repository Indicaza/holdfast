import { expect, test } from '@playwright/test'

const scope = { gameBuild: '70338', locale: 'en_US' }
const cloth = { itemId: 2589, name: 'Linen Cloth', qualityId: 1, iconFileDataId: 132889, ...scope }
const robe = { itemId: 4343, name: 'Brown Linen Pants', qualityId: 1, ...scope }
const recipe = { recipeId: 3914, name: 'Brown Linen Pants', professionId: 197, professionName: 'Tailoring',
  craftedItemId: 4343, minQuantity: 1, maxQuantity: 1, reagents: [{ itemId: 2589, quantity: 2 }] }
const facets = { ...scope, items: 3, incomplete: 1, unclassified: 0,
  categories: [{ key: 'armor', label: 'Armor', items: 1, subcategories: [{ key: 'cloth', label: 'Cloth', items: 1, subcategories: [] }] },
    { key: 'trade-goods', label: 'Trade Goods', items: 1, subcategories: [] }, { key: 'recipes', label: 'Recipes', items: 0, subcategories: [] }],
  slots: [{ key: 'legs', label: 'Legs', items: 1 }], levels: null, professions: [{ id: 197, name: 'Tailoring' }] }
function detail(item) {
  return { item: { ...item, tooltipLines: [{ left: item.name }, { left: 'Crafting Reagent' }] },
    sources: item.itemId === 2589 ? [{ activity: 'corpse_loot', discipline: 'loot', kind: 'creature', sourceId: 639,
      name: 'Edwin VanCleef', instanceId: 36, instanceName: 'The Deadmines', difficultyId: 1, mapId: 1436, observations: 12, observedQuantity: 37 }] : [],
    locations: [], createdBy: item.itemId === 4343 ? [recipe] : [], usedBy: item.itemId === 2589 ? [recipe] : [],
    references: [cloth, robe], truncated: {}, evidence: { note: 'Client-reported sightings. Loot visibility varies; missing items are not zero drops.' } }
}
async function mockCatalog(page) {
  await page.route('**/api/game-data/v1/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/scopes')) return route.fulfill({ json: { scopes: [{ ...scope, itemCount: 2 }, { gameBuild: '70339', locale: 'de_DE', itemCount: 1 }] } })
    if (url.pathname.endsWith('/facets')) return route.fulfill({ json: facets })
    if (url.pathname.endsWith('/2589')) return route.fulfill({ json: detail(cloth) })
    if (url.pathname.endsWith('/4343')) return route.fulfill({ json: detail(robe) })
    if (/\/items\/\d+$/.test(url.pathname)) return route.fulfill({ status: 404, json: { error: 'item_not_observed' } })
    const q = url.searchParams.get('q')?.toLowerCase() || ''
    return route.fulfill({ json: { items: [cloth, robe].filter((item) => item.name.toLowerCase().includes(q)), nextAfter: null } })
  })
}

test('public search → dungeon source → crafting use → ingredient, with reload and Back', async ({ page }, testInfo) => {
  await mockCatalog(page)
  await page.goto('/items')
  await expect(page.getByRole('heading', { name: 'Item Catalog', exact: true })).toBeVisible()
  await page.getByLabel('Search items').fill('Linen Cloth')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await expect(page).toHaveURL(/q=Linen\+Cloth/)
  await expect(page.locator('.catalog-result')).toHaveCount(1)
  await page.locator('.catalog-result').click()
  await expect(page).toHaveURL(/\/items\/2589\?build=70338&locale=en_US/)
  // The item opens over the catalog, which stays behind it.
  await expect(page.getByRole('dialog', { name: 'Linen Cloth' })).toBeVisible()
  await expect(page.locator('.catalog-result')).toHaveCount(1)
  await expect(page.getByRole('heading', { name: 'Where it was observed' })).toBeVisible()
  await expect(page.getByRole('table')).toContainText('Edwin VanCleef')
  await expect(page.getByRole('table')).toContainText('The Deadmines')
  await expect(page.getByRole('table')).toContainText('12 sightings')
  await expect(page.getByRole('table')).toContainText('37 units offered')
  await expect(page.locator('.catalog-caption')).toContainText(['Base item description', 'missing items are not zero drops'])
  const usedIn = page.locator('.catalog-panel').filter({ has: page.getByRole('heading', { name: 'Used in', exact: true }) })
  await usedIn.getByRole('link', { name: 'Brown Linen Pants' }).click()
  await expect(page).toHaveURL(/\/items\/4343/)
  await expect(page.locator('.catalog-panel').filter({ has: page.getByRole('heading', { name: 'Created by' }) })).toContainText('Tailoring')
  await page.goBack()
  await expect(page.getByRole('heading', { level: 2, name: 'Linen Cloth' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('dialog', { name: 'Linen Cloth' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: 'Linen Cloth' })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('item-catalog.png'), fullPage: true })
})

test('version filter, missing item and loading failure remain usable on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await mockCatalog(page)
  await page.goto('/items/2589?build=70338&locale=en_US')
  // A direct item link opens over the catalog; Escape leaves the catalog.
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).toHaveURL(/\/items\?build=70338&locale=en_US/)
  await page.getByLabel('Game version', { exact: true }).selectOption('70339/de_DE')
  await expect(page).toHaveURL(/build=70339&locale=de_DE/)
  await page.goto('/items/999?build=70338&locale=en_US')
  await expect(page.getByText('This item has not been observed in the selected game version.')).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await expect(page.locator('.catalog-result')).toHaveCount(2)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.route('**/api/game-data/v1/items?**', (route) => route.fulfill({ status: 503, json: { error: 'unavailable' } }))
  await page.reload()
  await expect(page.getByRole('alert')).toContainText('Could not load the catalog')
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()
})

test('empty catalog gives public visitors a clear starting point', async ({ page }) => {
  await page.route('**/api/game-data/v1/scopes', (route) => route.fulfill({ json: { scopes: [] } }))
  await page.goto('/items')
  await expect(page.getByText(/No game facts have synced yet/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Search', exact: true })).toBeDisabled()
})

test('guest quality filter survives paging and detail navigation without private API calls', async ({ page }) => {
  const privateRequests = []
  page.on('request', (request) => {
    if (/\/api\/(player|intelligence|market)\//.test(request.url())) privateRequests.push(request.url())
  })
  await mockCatalog(page)
  await page.route('**/api/game-data/v1/items?**', (route) => {
    const params = new URL(route.request().url()).searchParams
    if (!params.has('quality')) return route.fallback()
    if (params.get('quality') !== '1') return route.fulfill({ status: 400 })
    return route.fulfill({ json: params.has('after')
      ? { items: [robe], nextAfter: null }
      : { items: [cloth], nextAfter: cloth.itemId } })
  })
  await page.route('**/api/game-data/v1/items/4343?**', (route) => route.fulfill({ json: {
    ...detail(robe),
    item: { ...robe, referenceOnly: true },
    referenceSources: [{ instanceId: 36, dungeonName: 'The Deadmines', bossName: 'Reference boss' }],
  } }))

  await page.goto('/items?q=Linen')
  await page.getByLabel('Quality').selectOption('1')
  await expect(page).toHaveURL(/q=Linen&quality=1/)
  await page.getByRole('link', { name: /Next items/ }).click()
  await expect(page).toHaveURL(/quality=1&after=2589/)
  await page.locator('.catalog-result').click()
  await expect(page.getByRole('heading', { name: 'Dungeon reference sources' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'The Deadmines' })).toHaveAttribute('href', '/dashboard/dungeons?open=36')
  await expect(page.getByText('No item definition has been observed for the selected game version.')).toBeVisible()
  // Closing returns to the same page of the same search.
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).toHaveURL(/q=Linen&quality=1&after=2589/)
  await expect(page).not.toHaveURL(/\/items\/4343/)
  await expect(page.getByLabel('Quality')).toHaveValue('1')
  await page.goto('/items?build=70338&locale=en_US&quality=invalid')
  await expect(page.getByRole('alert')).toContainText('these filters')
  await page.getByRole('link', { name: 'Clear filters' }).click()
  await expect(page.getByLabel('Quality')).toHaveValue('')
  expect(privateRequests).toEqual([])
})

test('categories, filters and incomplete records narrow the catalog', async ({ page }) => {
  await mockCatalog(page)
  const requests = []
  await page.route('**/api/game-data/v1/items?**', (route) => {
    const params = new URL(route.request().url()).searchParams
    requests.push(Object.fromEntries(params))
    return route.fulfill({ json: params.get('category') === 'armor'
      ? { items: [{ ...robe, category: ['Armor', 'Cloth', 'Legs'] }], total: 1, nextAfter: null }
      : { items: [cloth, robe], total: 2, nextAfter: null } })
  })
  await page.goto('/items')
  await expect(page.locator('.catalog-result')).toHaveCount(2)
  expect(requests.at(-1)).toMatchObject({ sort: 'name', records: 'resolved' })

  const categories = page.getByRole('navigation', { name: 'Item categories' })
  await expect(categories.getByRole('link', { name: /Recipes/ })).toHaveCount(0)
  await page.getByLabel('Slot', { exact: true }).selectOption('legs')
  await expect(page).toHaveURL(/slot=legs/)
  await page.goBack()
  await expect(page).not.toHaveURL(/slot=/)
  await expect(page.getByLabel('Slot', { exact: true })).toHaveValue('')
  await page.goForward()
  await expect(page.getByLabel('Slot', { exact: true })).toHaveValue('legs')
  await categories.getByRole('link', { name: /Armor/ }).click()
  await expect(page).toHaveURL(/category=armor&slot=legs/)
  await expect(page.locator('.catalog-result')).toHaveCount(1)
  await expect(page.locator('.catalog-result')).toContainText('Cloth · Legs')
  await expect(categories.getByRole('link', { name: /Armor/ })).toHaveAttribute('aria-current', 'true')
  // A slot only narrows gear.
  await categories.getByRole('link', { name: /Trade Goods/ }).click()
  await expect(page).toHaveURL(/category=trade-goods$/)
  await expect(page.getByLabel('Slot', { exact: true })).toHaveCount(0)

  await page.getByRole('checkbox', { name: /Show incomplete records/ }).check()
  await expect(page).toHaveURL(/incomplete=1/)
  await expect.poll(() => requests.at(-1).records).toBe(undefined)
  await page.getByRole('link', { name: 'Clear filters' }).click()
  await expect(page).not.toHaveURL(/category=/)
})

test('typing searches once, keeps focus, and Back leaves the search', async ({ page }) => {
  await mockCatalog(page)
  const searches = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname.endsWith('/v1/items') && url.searchParams.has('q')) searches.push(url.searchParams.get('q'))
  })
  await page.goto('/items')
  await expect(page.locator('.catalog-result')).toHaveCount(2)
  const search = page.getByLabel('Search items')
  await search.pressSequentially('cloth', { delay: 30 })
  await expect(page).toHaveURL(/q=cloth/)
  await expect(page.locator('.catalog-result')).toHaveCount(1)
  expect(searches).toEqual(['cloth'])
  await expect(search).toBeFocused()
  await search.fill('linen')
  await expect(page).toHaveURL(/q=linen/)
  await page.goBack()
  await expect(page).not.toHaveURL(/q=/)
  await expect(search).toHaveValue('')
})

test('the view is remembered, and a card tilts without moving its link', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await mockCatalog(page)
  await page.goto('/items')
  const card = page.locator('.catalog-result').first()
  const face = card.locator('.catalog-result__face')
  const transform = () => face.evaluate((element) => getComputedStyle(element).transform)
  const still = await card.boundingBox()
  await page.mouse.move(still.x + still.width - 6, still.y + 6)
  if (await page.evaluate(() => matchMedia('(hover: hover) and (pointer: fine)').matches)) {
    await expect.poll(transform).toMatch(/^matrix3d/)
  }
  expect(await card.boundingBox()).toEqual(still)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(transform).toBe('none')

  await page.getByRole('button', { name: 'List', exact: true }).click()
  await page.reload()
  await expect(page.locator('.catalog-results--list')).toBeVisible()
  await expect(page.getByRole('button', { name: 'List', exact: true })).toHaveAttribute('aria-pressed', 'true')
})
