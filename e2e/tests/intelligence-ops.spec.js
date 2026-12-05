import { expect, test } from '@playwright/test'
import { authenticate } from '../helpers/auth.js'

test('member GuildOS keeps the Holdfast guild navbar and hides privileged operations', async ({ page, context }) => {
  await authenticate(context, 'member')
  await page.goto('/holdfast/intelligence')

  await expect(page.locator('.navbar')).toBeVisible()
  await expect(page.locator('.navbar').getByRole('link', { name: 'Holdfast home' })).toBeVisible()
  await expect(page.locator('.navbar__links a[href="/holdfast/intelligence"]')).toHaveText('Intelligence')
  await expect(page.locator('.navbar__links a[href="/holdfast/intelligence"]')).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('.intelligence-rail__brand-copy strong', { hasText: 'GuildOS' })).toBeVisible()

  const rail = page.locator('.intelligence-rail__nav')
  await expect(rail.getByText('Guild', { exact: true })).toBeVisible()
  await expect(rail.getByRole('button', { name: /^Overview\b/ })).toBeVisible()
  await expect(rail.getByRole('button', { name: /^Audit Log\b/ })).toHaveCount(0)
  await expect(rail.getByRole('button', { name: /^Guildweaver\b/ })).toHaveCount(0)

  await page.locator('.navbar__account-button').click()
  const accountLinks = page.locator('.navbar__account-links')
  await expect(accountLinks.getByRole('menuitem', { name: 'Profile', exact: true })).toHaveAttribute('href', '/holdfast/members/me')

  await page.goto('/holdfast/intelligence#audit')
  await expect(page.locator('.intelligence-app__topbar').getByRole('heading', { name: 'Overview' })).toBeVisible()
  await expect(page.locator('.admin-audit')).toHaveCount(0)
})

test('commander can use audit and Guildweaver consoles inside GuildOS', async ({ page, context }) => {
  await authenticate(context, 'commander')
  await page.goto('/holdfast/intelligence')

  const rail = page.locator('.intelligence-rail__nav')
  const topbar = page.locator('.intelligence-app__topbar')

  await expect(page.locator('.navbar')).toBeVisible()
  await expect(rail.getByText('Operations', { exact: true })).toBeVisible()

  await rail.getByRole('button', { name: /^Audit Log\b/ }).click()
  await expect(page).toHaveURL(/#audit$/)
  await expect(topbar.getByRole('heading', { name: 'Audit Log' })).toBeVisible()
  await expect(page.locator('.admin-audit')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Recent activity' })).toBeVisible()

  await rail.getByRole('button', { name: /^Guildweaver\b/ }).click()
  await expect(page).toHaveURL(/#guildweaver$/)
  await expect(topbar.getByRole('heading', { name: 'Guildweaver' })).toBeVisible()
  await expect(page.getByLabel('Guildweaver telemetry workspace')).toBeVisible()
  await expect(page.getByLabel('Filter telemetry by character')).toBeVisible()
  await expect(page.getByLabel('Filter telemetry by payload type')).toBeVisible()
  await expect(page.getByLabel('Filter telemetry by received time')).toBeVisible()
  await expect(page.getByText('Latest activity', { exact: true })).toBeVisible()
  await expect(page.getByText(/^Filters/)).toHaveCount(0)

  await expect(page.locator('.navbar__links a[href="/holdfast/intelligence"]')).toHaveText('Intelligence')
})

test('standalone Guildweaver admin route remains available for compatibility', async ({ page, context }) => {
  await authenticate(context, 'commander')
  await page.goto('/admin/guildweaver')

  await expect(page.getByRole('heading', { name: 'Sync Console' })).toBeVisible()
  await expect(page.getByLabel('Guildweaver telemetry workspace')).toBeVisible()
})

test('storage status distinguishes current pressure from old growth and backup verification', async ({ page, context }) => {
  await authenticate(context, 'commander')
  await page.route('**/api/admin/storage/archive', (route) => route.fulfill({
    json: { controller: { gate: { state: 'normal' }, stale: false, metrics: { reusableBytes: 2 * 1024 ** 3 } } },
  }))
  let nearlyFull = false
  await page.route('**/api/admin/storage/health', (route) => route.fulfill({ json: {
    status: 'critical',
    alerts: ['full_within_14_days', ...(nearlyFull ? ['disk_95'] : [])],
    disk: { usedPct: nearlyFull ? 96 : 46, freeBytes: nearlyFull ? 512 * 1024 ** 2 : 8 * 1024 ** 3 },
    daysUntilFull: 4,
  } }))
  let backupsAvailable = false
  await page.route('**/api/admin/storage/backups', (route) => backupsAvailable
    ? route.fulfill({ json: {
      offsite: { enabled: true, healthy: true, lastVerifiedAt: '2026-12-05T08:00:00Z' },
      startup: { count: 2 },
    } })
    : route.fulfill({ status: 503, json: {} }))

  await page.goto('/admin/guildweaver')
  const backups = page.getByRole('region', { name: 'Backups', exact: true })
  const storage = page.getByRole('region', { name: 'Production storage' })
  await expect(backups.getByRole('alert')).toHaveText('Backup report unavailable. Refresh to try again.')
  backupsAvailable = true
  await backups.getByRole('button', { name: 'Refresh' }).click()
  await expect(backups.getByText('Verified within 24 hours', { exact: true })).toBeVisible()
  await expect(storage.getByText('Storage protection allows collection')).toBeVisible()
  await expect(storage.getByText('An off-site backup was verified within 24 hours.')).toBeVisible()
  await expect(storage.getByText('Reusable by the database')).toBeVisible()
  await storage.getByText('Recent disk growth').click()
  await expect(storage.getByText('About 4 days until full', { exact: false })).toBeVisible()

  nearlyFull = true
  await storage.getByRole('button', { name: 'Refresh' }).click()
  await expect(storage.getByText('Filesystem nearly full')).toBeVisible()
  await expect(backups.getByText('Verified within 24 hours', { exact: true })).toBeVisible()
})

test('collection actions apply immediately and a new scan appears without a page reload on mobile', async ({ page, context }) => {
  await authenticate(context, 'commander')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.clock.install()

  const initial = {
    blizzard: false,
    addon: false,
    killSwitch: true,
    rollout: { blizzard: { markets: [], percent: 0 }, addon: { markets: ['game:us:live-realm:alliance'], percent: 0 } },
  }
  let saved = initial
  let lastObservedAt = null
  let statusAvailable = true
  await page.route('**/api/admin/guildweaver/ingestion', (route) => {
    if (!statusAvailable) return route.fulfill({ status: 503, json: {} })
    if (route.request().method() === 'PUT') saved = { ...saved, ...route.request().postDataJSON() }
    const addon = saved.killSwitch ? { state: 'paused_by_admin', reason: 'kill_switch' }
      : !saved.addon ? { state: 'paused_by_admin', reason: 'source_disabled' }
        : { state: lastObservedAt ? 'collecting' : 'stale' }
    return route.fulfill({
      json: { controls: saved, collection: { now: 1796458000, sources: {
        addon_scan: { ...addon, lastObservedAt },
      } } },
    })
  })

  await page.goto('/admin/guildweaver')
  await page.getByRole('navigation', { name: 'Console sections' }).getByRole('link', { name: 'Auction House collection' }).click()
  await expect(page).toHaveURL(/#auction-collection$/)
  const collection = page.getByRole('region', { name: 'Auction House collection' })
  await expect(collection.getByText('Emergency pause is active for both sources.')).toBeVisible()
  await collection.getByRole('button', { name: 'Clear emergency pause' }).click()
  await collection.getByRole('button', { name: 'Resume Player auction scans' }).click()
  await expect(collection.getByText('Enabled · waiting for first data')).toBeVisible()
  expect(saved).toEqual({ ...initial, addon: true, killSwitch: false })
  await expect(collection.getByText('Last scan received: None yet')).toBeVisible()

  await collection.getByText('Market coverage · 1 listed market').click()
  const markets = collection.getByRole('textbox', { name: 'Market keys, one per line' }).first()
  await markets.fill('game:us:another-market:alliance')
  lastObservedAt = 1796457900
  await page.clock.fastForward(15_000)
  await expect(collection.getByText('Recent data received')).toBeVisible()
  await expect(collection.getByText('Last scan received: None yet')).toHaveCount(0)
  await expect(markets).toHaveValue('game:us:another-market:alliance')

  await collection.getByRole('button', { name: 'Pause Player auction scans' }).click()
  await expect(collection.getByRole('button', { name: 'Resume Player auction scans' })).toBeVisible()
  expect(saved.addon).toBe(false)
  expect(saved.rollout).toEqual(initial.rollout)

  statusAvailable = false
  await collection.getByRole('button', { name: 'Refresh' }).click()
  await expect(collection.getByRole('alert')).toContainText('Could not refresh collection status')
  await expect(collection.getByRole('button', { name: 'Resume Player auction scans' })).toBeDisabled()

  const { width, viewport } = await page.evaluate(() => ({
    width: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
  }))
  expect(width).toBeLessThanOrEqual(viewport)
})
