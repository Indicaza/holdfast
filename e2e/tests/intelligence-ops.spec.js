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

test('console shows backup health and clearly distinguishes saved collection settings on mobile', async ({ page, context }) => {
  await authenticate(context, 'commander')
  await page.setViewportSize({ width: 390, height: 844 })

  const offsite = { enabled: true, healthy: true, lastVerifiedAt: '2026-12-05T08:00:00Z' }
  let backupsAvailable = false
  await page.route('**/api/admin/storage/backups', (route) => backupsAvailable
    ? route.fulfill({ json: { offsite, startup: { count: 2 } } })
    : route.fulfill({ status: 503, json: {} }))

  const initial = {
    blizzard: false,
    addon: false,
    killSwitch: true,
    rollout: { blizzard: { markets: [], percent: 0 }, addon: { markets: ['game:us:live-realm:alliance'], percent: 0 } },
  }
  let saved = initial
  await page.route('**/api/admin/guildweaver/ingestion', (route) => {
    if (route.request().method() === 'PUT') saved = { ...saved, ...route.request().postDataJSON() }
    return route.fulfill({
      json: { controls: saved, blizzardConfigured: false, collection: { sources: {
        addon_scan: saved.killSwitch ? { state: 'paused_by_admin', reason: 'kill_switch' } : { state: 'collecting' },
      } } },
    })
  })

  await page.goto('/admin/guildweaver')
  const backups = page.getByRole('region', { name: 'Backups', exact: true })
  await expect(backups.getByRole('alert')).toHaveText('Report unavailable. Refresh to try again.')
  backupsAvailable = true
  await backups.getByRole('button', { name: 'Refresh' }).click()
  await expect(backups.getByText('Verified within 24 hours')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Production storage' }).getByText('Disk used')).toBeVisible()

  await page.getByRole('navigation', { name: 'Console sections' }).getByRole('link', { name: 'Auction House collection' }).click()
  await expect(page).toHaveURL(/#auction-collection$/)
  const collection = page.getByRole('region', { name: 'Auction House collection' })
  await expect(collection.getByText('Emergency stop is active.', { exact: false })).toBeVisible()
  const save = collection.getByRole('button', { name: 'Save changes' })
  const markets = collection.getByRole('textbox', { name: 'Market keys, one per line' }).last()
  await expect(save).toBeDisabled()
  await expect(markets).toBeHidden()
  await collection.getByText('Market coverage', { exact: true }).last().click()
  await expect(markets).toHaveValue(initial.rollout.addon.markets[0])
  const scans = collection.getByRole('checkbox', { name: 'Player auction scans enabled' })
  await scans.check()
  await expect(scans).toHaveCSS('justify-items', 'end')
  await collection.getByText('Emergency controls', { exact: true }).click()
  await collection.getByRole('checkbox', { name: 'Emergency stop', exact: true }).uncheck()
  await expect(collection.getByText('Unsaved changes')).toBeVisible()
  await save.click()
  await expect(collection.getByText('Collection settings saved.', { exact: false })).toBeVisible()
  expect(saved).toEqual({ ...initial, addon: true, killSwitch: false })
  await expect(collection.getByText('Enabled in saved settings · Collecting')).toBeVisible()

  const { width, viewport } = await page.evaluate(() => ({
    width: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
  }))
  expect(width).toBeLessThanOrEqual(viewport)
})
