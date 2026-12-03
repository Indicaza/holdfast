import { expect, test } from '@playwright/test'

import { authenticate } from '../helpers/auth.js'

async function openMap(page, context, query = '') {
  await authenticate(context, 'mapLayers')
  await page.goto('/map' + query)
  await expect(page.locator('.gw-rmap--full')).toBeVisible()
}

test('map layers expand in place while the main navigation and camera stay unchanged', async ({ page, context }) => {
  await openMap(page, context, '?dungeons=0')

  const nav = page.getByRole('navigation', { name: 'Dashboard workspaces' })
  await expect(nav.getByRole('link', { name: 'Characters' })).toBeVisible()
  await expect(nav.getByRole('link', { name: 'Dungeon Journal' })).toBeVisible()

  const map = page.locator('.gw-rmap--full')
  const stage = map.locator('.gw-rmap__stage')
  const before = await stage.boundingBox()
  const layers = map.getByRole('region', { name: 'Map layer controls' })
  const trigger = layers.getByRole('button', { name: /Map layers/ })
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')

  await trigger.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await expect(layers.getByRole('complementary', { name: 'Map legend' })).toBeVisible()
  const entrances = map.getByRole('button', { name: 'Dungeon and raid entrances' })
  await expect(layers.getByRole('button', { name: 'Dungeon and raid entrances' })).toHaveCount(0)
  await expect(entrances).toHaveAttribute('aria-pressed', 'false')
  await entrances.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await expect(page).toHaveURL(/dungeons=1/)
  const expandedStage = await stage.boundingBox()
  expect(Math.abs(expandedStage.width - before.width)).toBeLessThan(1)
  expect(Math.abs(expandedStage.height - before.height)).toBeLessThan(1)

  await trigger.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await trigger.click()
  await expect(entrances).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(trigger).toBeFocused()

  await page.goto('/map')
  await expect(entrances).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('navigation', { name: 'Dashboard workspaces' }).getByRole('link', { name: 'Characters' })).toBeVisible()
})

test('map links update waypoints, filtered resources and entrance pins without remounting', async ({ page, context }) => {
  const herb = { sourceKey: 'herbalism:herb-node:peacebloom', name: 'Peacebloom', discipline: 'herbalism', observations: 1, zones: 0 }
  await page.route('**/api/intelligence/farming/map*', (route) => route.fulfill({ json: { sources: [herb], zones: [], points: [] } }))
  await openMap(page, context, '?zone=1436&mark=0.55,0.48&label=First+stop&discipline=herbalism&dungeons=0')
  const map = page.locator('.gw-rmap--full')
  await expect(map.getByRole('button', { name: 'First stop (marked spot)' })).toBeVisible()
  await expect(map.getByText('Community gathering · All realms')).toBeVisible()
  await map.evaluate((node) => { node.dataset.navigationProbe = 'retained' })

  const layers = map.getByRole('region', { name: 'Map layer controls' })
  const toggle = layers.getByRole('button', { name: /Map layers/ })
  await toggle.click()
  const herbalism = layers.getByRole('button', { name: 'Herbalism', exact: true })
  await expect(herbalism).toBeVisible()
  if (await herbalism.getAttribute('aria-expanded') === 'false') await herbalism.click()
  const hiddenResource = layers.getByRole('checkbox', { name: 'Show Peacebloom on the map', exact: true })
  await expect(hiddenResource).toBeVisible()
  await hiddenResource.uncheck()

  await page.evaluate(() => {
    window.history.pushState({}, '', '/map?zone=1436&mark=0.57,0.50&label=Second+stop&discipline=herbalism&dungeons=1')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  await expect(map).toHaveAttribute('data-navigation-probe', 'retained')
  await expect(map.getByRole('button', { name: 'Second stop (marked spot)' })).toBeVisible()
  await expect(map.getByRole('button', { name: 'First stop (marked spot)' })).toHaveCount(0)
  await expect(map.getByRole('button', { name: 'Dungeon and raid entrances' })).toHaveAttribute('aria-pressed', 'true')

  await page.getByRole('link', { name: 'Clear resource filters' }).click()
  await expect(page).not.toHaveURL(/discipline=/)
  await expect(page).toHaveURL(/mark=0.57/)
  await expect(page).toHaveURL(/dungeons=1/)
  await expect(map).toHaveAttribute('data-navigation-probe', 'retained')
  await expect(map.getByRole('button', { name: 'Second stop (marked spot)' })).toBeVisible()
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click()
  if (await herbalism.getAttribute('aria-expanded') === 'false') await herbalism.click()
  await expect(hiddenResource).not.toBeChecked()
})

test('clearing URL filters uses the latest zone after in-map navigation', async ({ page, context }) => {
  await openMap(page, context, '?zone=1436&discipline=herbalism')
  const map = page.locator('.gw-rmap--full')
  await map.evaluate((node) => { node.dataset.cameraProbe = 'same-map' })

  await page.evaluate(() => {
    const url = new URL(window.location.href)
    url.searchParams.set('zone', '1438')
    window.history.replaceState(window.history.state, '', url)
  })
  await page.getByRole('link', { name: 'Clear resource filters' }).click()
  await expect(page).toHaveURL(/zone=1438/)
  await expect(page).not.toHaveURL(/discipline=/)
  await expect(map).toHaveAttribute('data-camera-probe', 'same-map')
})

test('signed-in gathering and public creature observations share the legend', async ({ page, context }) => {
  const creature = { sourceKey: 'loot:creature:npc-6', name: 'Kobold Vermin', discipline: 'loot', creatureType: 'humanoid', observations: 3, zones: 0 }
  const ore = { sourceKey: 'mining:ore-vein:copper-vein', name: 'Copper Vein', discipline: 'mining', observations: 1, zones: 0 }
  await page.route('**/api/intelligence/farming/map*', (route) => route.fulfill({ json: { sources: [ore], zones: [], points: [] } }))
  await page.route('**/api/game-data/v1/world-atlas/map*', (route) => route.fulfill({ json: { sources: [creature], zones: [], points: [] } }))
  await page.route('**/api/game-data/v1/world-atlas/sources/*', (route) => route.fulfill({ json: {
    source: { ...creature, kind: 'creature' }, outputs: [], evidence: { dropRatesAvailable: false },
  } }))
  const creatureMap = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/game-data/v1/world-atlas/map')
  await openMap(page, context)
  expect((await (await creatureMap).request().allHeaders()).cookie).toBeUndefined()

  await page.getByRole('button', { name: /Map layers/ }).click()
  const legend = page.getByRole('complementary', { name: 'Map legend' })
  await expect(legend.getByRole('button', { name: 'Copper Vein details' })).toBeVisible()
  await legend.getByRole('button', { name: 'Humanoids' }).click()
  const creatureDetail = page.waitForResponse((response) => response.url().includes('/api/game-data/v1/world-atlas/sources/'))
  await legend.getByRole('button', { name: 'Kobold Vermin details' }).click()
  expect((await (await creatureDetail).request().allHeaders()).cookie).toBeUndefined()
  await expect(page.getByRole('dialog', { name: 'Kobold Vermin' }).getByText('Map points show approximate locations.')).toBeVisible()
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('the map button grows into a usable legend without horizontal overflow', async ({ page, context }) => {
    await openMap(page, context)
    const map = page.locator('.gw-rmap--full')
    const layers = map.getByRole('region', { name: 'Map layer controls' })
    const trigger = layers.getByRole('button', { name: /Map layers/ })
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await trigger.click()
    await expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await expect.poll(async () => (await layers.boundingBox()).width).toBeGreaterThan(300)
    const bounds = await layers.boundingBox()
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390)
    await expect(layers.getByRole('searchbox')).toBeVisible()
    await expect(map.getByRole('button', { name: 'Dungeon and raid entrances' })).toBeInViewport()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
    await page.keyboard.press('Escape')
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })
})
