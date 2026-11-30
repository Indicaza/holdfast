import { expect, test } from '@playwright/test'

test('public shell renders core pages', async ({ page }) => {
  await page.goto('/holdfast')
  await expect(page).toHaveTitle(/Holdfast/i)
  await expect(page.locator('body')).toContainText('Holdfast')

  await page.goto('/holdfast/charter')
  await expect(page).toHaveTitle(/Holdfast Charter/i)
  await expect(page.locator('body')).toContainText('Charter')

  await page.goto('/holdfast/ranks')
  await expect(page).toHaveTitle(/Ranks & Roles \| Holdfast/i)
  await expect(page.locator('body')).toContainText(/Ranks|Rep/i)
})

test('navbar hitboxes stay still while their keys swell and sink, and between guild pages', async ({ page }) => {
  await page.goto('/holdfast')
  const navbar = page.locator('.navbar')
  const nav = navbar.getByRole('navigation', { name: 'Primary navigation' })
  const charter = nav.getByRole('link', { name: 'Charter' })
  const ranks = nav.getByRole('link', { name: 'Ranks' })
  const signIn = navbar.getByRole('button', { name: 'Sign in', exact: true })
  await expect(signIn).toBeVisible()
  await navbar.evaluate((element) => { element.dataset.navigationProbe = 'retained' })
  const settle = (control) => control.evaluate((element) => Promise.allSettled(element.getAnimations({ subtree: true }).map((animation) => animation.finished)))

  for (const control of [charter, signIn]) {
    // The raised key, and how much of the pressed-in well shows over it.
    const key = () => control.evaluate((element) => {
      const raised = getComputedStyle(element, '::before')
      const well = getComputedStyle(element, '::after')
      const scale = Number(raised.scale)
      return { scale, width: parseFloat(raised.width) * scale, height: parseFloat(raised.height) * scale, well: Number(well.opacity), pointer: [raised.pointerEvents, well.pointerEvents] }
    })
    const rest = await control.boundingBox()
    const neighbor = await ranks.boundingBox()
    const center = [rest.x + rest.width / 2, rest.y + rest.height / 2]
    // Counts clicks without following them, and every time the pointer falls off.
    await control.evaluate((element) => {
      element.probe = { clicks: 0, leaves: 0, stop: new AbortController() }
      const options = { signal: element.probe.stop.signal }
      element.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); element.probe.clicks += 1 }, options)
      element.addEventListener('pointerleave', () => { element.probe.leaves += 1 }, options)
    })

    await page.mouse.move(...center, { steps: 4 })
    await expect.poll(() => control.evaluate((element) => element.matches(':hover'))).toBe(true)
    await settle(control)
    const hovered = await key()
    expect(hovered).toMatchObject({ well: 0, pointer: ['none', 'none'] })
    expect(hovered.scale).toBeGreaterThan(1)
    // The swollen key still fits inside the hitbox, so it never reaches a neighbor.
    expect(hovered.width).toBeLessThanOrEqual(rest.width)
    expect(hovered.height).toBeLessThanOrEqual(rest.height)
    expect(await control.boundingBox()).toEqual(rest)
    expect(await ranks.boundingBox()).toEqual(neighbor)

    const edges = [[rest.x + 0.25, center[1]], [rest.x + rest.width - 0.25, center[1]], [center[0], rest.y + 0.25], [center[0], rest.y + rest.height - 0.25]]
    for (const [x, y] of edges) {
      await page.mouse.move(x, y, { steps: 4 })
      await page.mouse.down()
      await settle(control)
      expect(await control.evaluate((element) => element.matches(':hover') && element.matches(':active'))).toBe(true)
      const pressed = await key()
      expect(pressed.well).toBe(1)
      expect(pressed.scale).toBeLessThan(1)
      expect(await control.boundingBox()).toEqual(rest)
      await page.mouse.up()
      await settle(control)
      expect(await control.evaluate((element) => element.matches(':hover'))).toBe(true)
      await page.mouse.move(...center)
    }
    expect(await control.evaluate(({ probe }) => { probe.stop.abort(); return [probe.clicks, probe.leaves] })).toEqual([edges.length, 0])
    await page.mouse.move(0, 400)
    await settle(control)
    expect(await key()).toMatchObject({ scale: 1, well: 0 })
    expect(await control.boundingBox()).toEqual(rest)
  }

  const before = await signIn.boundingBox()
  await charter.click()
  await expect(page).toHaveURL(/\/holdfast\/charter$/)
  await expect(charter).toHaveAttribute('aria-current', 'page')
  await expect(navbar).toHaveAttribute('data-navigation-probe', 'retained')
  expect(await signIn.boundingBox()).toEqual(before)
})

test('the guild directory is the front page and every guild drills down from its slug', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveTitle(/Guildweaver/i)
  const navbar = page.locator('.navbar')
  await expect(navbar.getByRole('link', { name: 'Guildweaver home' })).toBeVisible()
  await expect(navbar.getByRole('link', { name: 'Find guilds' })).toHaveAttribute('aria-current', 'page')
  await expect(navbar.getByRole('link', { name: 'Item catalog' })).toHaveAttribute('href', '/items')
  await expect(navbar.getByRole('link', { name: 'Download', exact: true })).toHaveAttribute('href', '/download')

  await page.getByRole('option', { name: /Holdfast/ }).click()
  await expect(page).toHaveURL(/[?&]guild=holdfast/)
  await page.getByRole('complementary', { name: 'Guild details' }).getByRole('link', { name: 'Visit guild' }).click()
  await expect(page).toHaveURL(/\/holdfast$/)
  await expect(page.getByRole('heading', { name: 'Holdfast', level: 1 })).toBeVisible()
  await expect(navbar.getByRole('link', { name: 'Holdfast home' })).toBeVisible()
  await expect(navbar.getByRole('link', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(navbar.getByRole('link', { name: 'Back to Guildweaver' })).toHaveAttribute('href', '/')
  await expect(page.locator('html')).toHaveAttribute('data-faction', 'alliance')
})

test('the guild finder is a fixed workspace: panes scroll, the window does not', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await expect(page.getByRole('listbox', { name: 'Guilds' })).toBeVisible()
  const windowScroll = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)
  expect(windowScroll).toBeLessThanOrEqual(1)

  await page.keyboard.press('ArrowDown')
  await expect(page).toHaveURL(/[?&]guild=/)
  await expect(page.locator('[role="option"][aria-selected="true"]')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(page).not.toHaveURL(/[?&]guild=/)

  await page.keyboard.press('/')
  await expect(page.getByRole('searchbox', { name: 'Search guilds' })).toBeFocused()
})

test('old single-guild paths land on their new home with the query kept', async ({ page }) => {
  for (const [from, to] of [['/charter', '/holdfast/charter'], ['/quests?q=linen', '/holdfast/quests?q=linen'], ['/guilds', '/'], ['/guilds/holdfast', '/holdfast']]) {
    await page.goto(from)
    await expect(page).toHaveURL((url) => `${url.pathname}${url.search}` === to)
  }
})

test('anonymous visitors are gated from the quest board', async ({ page }) => {
  await page.goto('/holdfast/quests')

  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('heading', { name: 'Member sign in' })).toBeVisible()
  await expect(
    dialog.getByRole('button', { name: 'Sign in with Discord' }),
  ).toBeVisible()
})

test('mobile public shell does not overflow horizontally', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/holdfast')
  await expect(page).toHaveTitle(/Holdfast/i)

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )

  expect(overflow).toBeLessThanOrEqual(2)

  await page.setViewportSize({ width: 320, height: 844 })
  await page.goto('/guildweaver')
  await expect(page.getByRole('heading', { name: 'Install and connect Guildweaver' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
})
