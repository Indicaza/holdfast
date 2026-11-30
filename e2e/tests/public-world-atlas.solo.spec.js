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
  await map.locator('.gw-rmap__layers-trigger').click()
  await map.getByRole('searchbox', { name: 'Find a resource or drop' }).fill('Linen Cloth')
  await map.getByRole('button', { name: 'Plains Stalker details' }).click()
  const detail = page.getByRole('dialog', { name: 'Plains Stalker' })
  await expect(detail.getByRole('columnheader', { name: 'Sightings' })).toBeVisible()
  await expect(detail.getByRole('columnheader', { name: 'Chance' })).toHaveCount(0)
  await expect(detail.getByText('Linen Cloth')).toBeVisible()
  await expect(page).toHaveURL(/resource=loot%3Acreature%3Anpc-123/)
  await expect(page).toHaveURL(/mark=0.56%2C0.47/)
  expect(mapQueries).toContain('Linen Cloth')
  expect(privateRequests).toEqual([])
})

test('a guest Drop rates bookmark opens World Atlas with its discovery filters', async ({ page }) => {
  await page.goto('/dashboard/farming?q=Peacebloom&discipline=herbalism')
  await expect(page.getByRole('heading', { name: 'World Atlas', exact: true })).toBeVisible()
  await expect(page.getByRole('application', { name: /^World Atlas of Azeroth/ })).toBeVisible()
  await expect(page.getByText('Herbalism only')).toBeVisible()
  await expect(page).toHaveURL(/q=Peacebloom&discipline=herbalism/)
})
