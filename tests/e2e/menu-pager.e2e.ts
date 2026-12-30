// The menu as pages side by side, in a real browser against the LOCAL
// Supabase stack. Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
// Design: docs/design/customer-ui.md ("หมวดเป็นหน้าเลื่อนข้าง").
//
//   1. a swipe: the green slider follows the finger, then sits on the
//      category that aria-current names; a far category by tapping its card
//   2. prefers-reduced-motion: the category changes in one step
//   3. back from a dish: the same category, position and words typed
//   4. search: every category, nothing found, cleared, "ำ" typed two ways
//   5. sold out: no link and no "+", on its page and in the search
//   6. "+" and "−" on a card; the total is what price_cart answers
//   7. no sideways page scroll at 320 / 360 / 390 / 430
//   8. pictures of far categories are not loaded when the page opens
//   9. Tab goes from one category to the next; the cart bar covers nothing
//  10. the waiter on a phone: a table's order and a takeaway
// Also passes in WebKit: npx playwright test --config playwright.e2e.config.ts
//   --browser webkit menu-pager
// Screenshots: out/redesign-shots/ (out/ is not committed).

/// <reference lib="dom" />

import { mkdirSync } from 'node:fs'
import { expect, test, type Locator, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const MANAGER1 = 'noodle-shop+manager1@example.com'
const OUT = 'out/redesign-shots'
const WATER = 'น้ำเปล่าขวด' // one price (10), no option group
const PRICE_CART = '**/rest/v1/rpc/price_cart'

let db: pg.Client
const madeTables: number[] = []
const madeLabels: string[] = []
let categories: string[]

test.use({ hasTouch: true })

async function oneRow<R extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<R> {
  const result = await db.query<R>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

let tableCount = 0
async function newTable(): Promise<{ id: number; name: string; token: string }> {
  const name = `โต๊ะ P${++tableCount}${Date.now().toString(36).slice(-3)}`
  const id = Number(
    (await oneRow<{ id: string }>(`insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9700) returning id`, [name])).id,
  )
  madeTables.push(id)
  const { token } = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, name, token }
}

async function openMenu(page: Page): Promise<string> {
  const { token } = await newTable()
  await page.goto(`/t/${token}`)
  await expect(page.locator('.cm-tab').first()).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  return token
}

const tab = (page: Page, name: string) => page.locator('.cm-tab', { hasText: name })
const current = (page: Page) => page.locator('.cm-tab[aria-current="true"]')
const section = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const search = (page: Page) => page.getByRole('searchbox', { name: 'ค้นหาเมนู' })
const pageOf = (scope: Page | Locator) => ('page' in scope ? scope.page() : scope)
const card = (scope: Page | Locator, name: string) =>
  scope.locator('.cm-card').filter({ has: pageOf(scope).locator('.cm-card-name', { hasText: new RegExp(`^${name}$`) }) })
const position = (page: Page) => page.locator('.cm-pager').evaluate((p) => p.scrollLeft / p.clientWidth)

async function box(target: Locator) {
  const b = await target.boundingBox()
  if (!b) throw new Error('not on screen')
  return b
}

/** At rest on this category: the page, aria-current and the green slider agree. */
async function expectOn(page: Page, name: string): Promise<void> {
  await expect.poll(() => position(page)).toBe(categories.indexOf(name))
  await expect(current(page)).toHaveText(name)
  await expect.poll(async () => Math.abs((await box(page.locator('.cm-slider'))).x - (await box(tab(page, name))).x)).toBeLessThan(1)
  expect((await box(section(page, name))).x).toBeCloseTo((await box(page.locator('.cm-pager'))).x, 0)
}

/** A finger moving left across the menu. half: called while it is half way. */
async function swipe(page: Page, browserName: string, half?: () => Promise<void>): Promise<void> {
  if (browserName !== 'chromium') {
    // No touch input to synthesize here: a sideways wheel (trackpad) scrolls the same box.
    await page.mouse.move(200, 600)
    await page.mouse.wheel(300, 0)
    return
  }
  const cdp = await page.context().newCDPSession(page)
  const touch = (type: string, x?: number) =>
    cdp.send('Input.dispatchTouchEvent', { type: type as 'touchStart', touchPoints: x === undefined ? [] : [{ x, y: 600 }] })
  // From near the right edge, half the width of the screen; then a little more.
  const { width } = page.viewportSize()!
  await touch('touchStart', width - 30)
  for (let x = width - 45; x > width * 0.42; x -= 15) {
    await touch('touchMove', x)
    await page.waitForTimeout(16)
  }
  await half?.()
  await touch('touchMove', 40)
  // The finger stops before it lifts: Playwright's headless shell does not
  // finish a fling (Chrome itself does, with or without a window).
  await page.waitForTimeout(150)
  await touch('touchEnd')
  await cdp.detach()
}

const sideways = (page: Page) =>
  page.evaluate(() => [document.documentElement.scrollWidth - document.documentElement.clientWidth, window.scrollX])

test.beforeAll(async () => {
  if (!dbUrl || !password) throw new Error('Missing in .env: SUPABASE_DB_URL / DEV_USER_PASSWORD (see .env.example)')
  if (!['localhost', '127.0.0.1'].includes(new URL(dbUrl).hostname)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  mkdirSync(OUT, { recursive: true })
  const rows = await db.query<{ name: string }>(
    `select name from public.menu_categories c
      where exists (select 1 from public.menu_items i where i.category_id = c.id and not i.needs_confirm)
      order by sort_order, id`,
  )
  categories = rows.rows.map((r) => r.name)
})

test.afterAll(async () => {
  if (!db) return
  await db.query(
    `select public.cancel_bill(b.id, 'e2e: left by menu-pager', (select id from auth.users where email = $3))
       from public.bills b where b.status = 'open' and (b.table_id = any($1::bigint[]) or b.customer_label = any($2::text[]))`,
    [madeTables, madeLabels, MANAGER1],
  )
  await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  await db.end()
})

test('1. swipe and tap: the slider and aria-current are on the category shown', async ({ page, browserName }) => {
  await openMenu(page)
  await expectOn(page, categories[0])

  await swipe(page, browserName, async () => {
    const at = async (l: Locator) => (await box(l)).x
    const slider = page.locator('.cm-slider')
    await expect.poll(() => at(slider)).toBeGreaterThan((await at(tab(page, categories[0]))) + 10)
    expect(await at(slider)).toBeLessThan((await at(tab(page, categories[1]))) - 10)
  })
  await expectOn(page, categories[1])
  await swipe(page, browserName)
  await expectOn(page, categories[2])

  // A far category: the tapped card is current at once and stays so while others pass.
  const last = categories.at(-1)!
  await tab(page, categories[0]).click()
  await expectOn(page, categories[0])
  await page.waitForTimeout(400)
  await page.evaluate(() => {
    const seen: string[] = []
    Object.assign(window, { seen })
    new MutationObserver(() => {
      const now = document.querySelector('.cm-tab[aria-current="true"]')?.textContent ?? '-'
      if (seen.at(-1) !== now) seen.push(now)
    }).observe(document.querySelector('.cm-tabs')!, { subtree: true, attributes: true, attributeFilter: ['aria-current'] })
  })
  await tab(page, last).click()
  await expectOn(page, last)
  await page.waitForTimeout(400)
  expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual([last])
  await expect(section(page, last).getByRole('heading', { level: 2 })).toBeInViewport()
  // Its card is inside the row, not cut off.
  const [row, chip] = [await box(page.locator('.cm-tabs')), await box(tab(page, last))]
  expect(chip.x + chip.width).toBeLessThanOrEqual(row.x + row.width)
})

test('2. prefers-reduced-motion: no animated scrolling', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await openMenu(page)
  await page.evaluate(() => {
    const pager = document.querySelector('.cm-pager')!
    const seen = new Set<number>()
    Object.assign(window, { seen })
    const look = () => {
      seen.add(pager.scrollLeft / pager.clientWidth)
      requestAnimationFrame(look)
    }
    look()
  })
  await tab(page, categories.at(-1)!).click()
  await expectOn(page, categories.at(-1)!)
  await page.waitForTimeout(300)
  expect(await page.evaluate(() => [...(window as unknown as { seen: Set<number> }).seen])).toEqual([0, categories.length - 1])
  const slow = await page.evaluate(() =>
    [...document.querySelectorAll('.cm *')].filter((e) => {
      const s = getComputedStyle(e)
      return [s.transitionDuration, s.animationDuration].some((d) => d.split(',').some((t) => parseFloat(t) > 0))
    }).map((e) => e.className),
  )
  expect(slow).toEqual([])
})

test('3. back from a dish: the same category, position and words typed', async ({ page }) => {
  await openMenu(page)
  const last = categories.at(-1)!
  const topOf = (name: string) => section(page, name).evaluate((s) => Math.round(s.scrollTop))
  await tab(page, categories[0]).click()
  await section(page, categories[0]).evaluate((s) => s.scrollTo(0, 40))
  await tab(page, last).click()
  await expectOn(page, last)
  await section(page, last).evaluate((s) => s.scrollTo(0, 700))
  const kept = [await topOf(categories[0]), await topOf(last)]
  expect(kept[1]).toBe(700)

  const inView = section(page, last).locator('a.cm-card-link')
  const n = await inView.evaluateAll((els) =>
    els.findIndex((e) => e.getBoundingClientRect().top > 330 && e.getBoundingClientRect().bottom < innerHeight),
  )
  await inView.nth(n).click()
  await expect(page.locator('.cd-name')).toBeVisible()
  await page.goBack()
  await expectOn(page, last)
  expect([await topOf(categories[0]), await topOf(last)]).toEqual(kept)

  // With words typed: they and the results are back, then clearing them
  // shows the category where it was left.
  await search(page).fill('ไก่')
  const found = page.locator('.cm-found')
  await found.evaluate((f) => f.scrollTo(0, 120))
  const foundTop = await found.evaluate((f) => f.scrollTop)
  expect(foundTop).toBeGreaterThan(0)
  await found.locator('a.cm-card-link').nth(3).click()
  await page.getByRole('button', { name: 'กลับ', exact: true }).click()
  await expect(search(page)).toHaveValue('ไก่')
  await expect(found.locator('.cm-card').first()).toBeVisible()
  expect(await found.evaluate((f) => f.scrollTop)).toBe(foundTop)
  await page.getByRole('button', { name: 'ล้างคำค้น' }).click()
  await expectOn(page, last)
  expect(await topOf(last)).toBe(700)
})

test('4. search: all categories, nothing found, cleared, "ำ" typed two ways', async ({ page }) => {
  await openMenu(page)
  const found = page.locator('.cm-found')
  await search(page).fill('ไก่ตุ๋น')
  const { n } = await oneRow<{ n: string }>(`select count(*) as n from public.menu_items where name like '%ไก่ตุ๋น%' and not needs_confirm`)
  await expect(found.locator('.cm-card')).toHaveCount(Number(n))
  await expect(page.getByRole('status').filter({ hasText: `พบ ${n} รายการ` })).toBeVisible()
  await expect(page.locator('.cm-pager')).toBeHidden()
  await expect(current(page)).toHaveCount(0)
  await expect(card(found, 'ข้าวไก่ตุ๋น')).toContainText('ข้าว')
  await expect(card(found, 'เกาเหลาไก่ตุ๋น')).toContainText('เกาเหลา')

  for (const typed of ['\u0E19\u0E49\u0E33\u0E40\u0E1B\u0E25\u0E48\u0E32', '\u0E19\u0E4D\u0E49\u0E32\u0E40\u0E1B\u0E25\u0E48\u0E32']) {
    await search(page).fill(typed)
    await expect(found.locator('.cm-card-name')).toHaveText([WATER])
  }

  await search(page).fill('พิซซ่า')
  await expect(page.getByRole('status').filter({ hasText: 'ไม่พบเมนูนี้ ลองคำอื่น' })).toBeVisible()
  await expect(found.locator('.cm-card')).toHaveCount(0)

  await page.getByRole('button', { name: 'ล้างคำค้น' }).click()
  await expect(search(page)).toHaveValue('')
  await expect(search(page)).toBeFocused()
  await expect(page.getByRole('button', { name: 'ล้างคำค้น' })).toHaveCount(0)
  await expectOn(page, categories[0])

  // A category card while searching: the words go, that category shows.
  await search(page).fill('ไก่')
  await tab(page, 'เครื่องดื่ม').click()
  await expect(search(page)).toHaveValue('')
  await expectOn(page, 'เครื่องดื่ม')
})

test('5. sold out: no link and no "+"', async ({ page }) => {
  await db.query('update public.menu_items set is_available = false where name = $1', [WATER])
  try {
    await openMenu(page)
    await tab(page, 'เครื่องดื่ม').click()
    await expectOn(page, 'เครื่องดื่ม')
    const check = async (dish: Locator) => {
      await expect(dish).toContainText('หมดแล้ววันนี้')
      await expect(dish).not.toContainText('บาท')
      await expect(dish.locator('a, button')).toHaveCount(0)
    }
    await check(card(section(page, 'เครื่องดื่ม'), WATER))
    for (const width of [320, 390, 430]) {
      await page.setViewportSize({ width, height: 844 })
      await expectOn(page, 'เครื่องดื่ม')
      const [row, chip] = [await box(page.locator('.cm-tabs')), await box(current(page))]
      expect(chip.x + chip.width, `the card is inside the row at ${width}`).toBeLessThanOrEqual(row.x + row.width)
      await page.waitForLoadState('networkidle')
      await page.screenshot({ path: `${OUT}/${width}-sold-out.png` })
    }
    await search(page).fill(WATER)
    await check(card(page.locator('.cm-found'), WATER))
  } finally {
    await db.query('update public.menu_items set is_available = true where name = $1', [WATER])
  }
})

test('6. "+" and "−" on a card; the total is what price_cart answers', async ({ page }) => {
  await openMenu(page)
  await tab(page, 'เครื่องดื่ม').click()
  await expectOn(page, 'เครื่องดื่ม')
  const drinks = section(page, 'เครื่องดื่ม')
  const water = card(drinks, WATER)
  const plus = water.getByRole('button', { name: `เพิ่ม${WATER}` })
  const minus = water.getByRole('button', { name: `ลด${WATER}` })
  const count = page.locator('.cm-cartbar-count')
  const total = page.locator('.cm-cartbar-total')

  // The other drinks have an option group: no button, the card opens the page.
  await expect(drinks.getByRole('button')).toHaveCount(1)

  await plus.click()
  await expect(page).toHaveURL(/\/t\/[^/]+$/)
  await expect(count).toHaveText('ตะกร้า · 1 ชิ้น')
  await expect(total).toHaveText('10 บาท') // SPEC.md 6
  await expect(plus).toBeFocused()

  // Every answer is changed on its way: the screen shows that figure, and
  // none while it waits.
  let release = () => {}
  let held = new Promise<void>((r) => (release = r))
  await page.route(PRICE_CART, async (route) => {
    const response = await route.fetch()
    const answer = await response.json()
    await held
    await route.fulfill({ response, json: { ...answer, total: 987 } })
  })
  await plus.click()
  await expect(count).toHaveText('ตะกร้า · 2 ชิ้น')
  await expect(water.locator('.cm-step-value')).toHaveText('2')
  await expect(page.locator('.cm-cartbar')).toContainText('กำลังคำนวณ…')
  await expect(page.locator('.cm-cartbar')).not.toContainText('บาท')
  release()
  await expect(total).toHaveText('987 บาท')
  held = Promise.resolve()
  await page.unroute(PRICE_CART)

  await minus.click()
  await expect(count).toHaveText('ตะกร้า · 1 ชิ้น')
  await expect(total).toHaveText('10 บาท')
  await minus.click()
  await expect(page.locator('.cm-cartbar')).toHaveCount(0)
  await expect(minus).toHaveCount(0)
  await expect(plus).toBeFocused()
})

for (const width of [320, 360, 390, 430]) {
  test(`7. no sideways page scroll at ${width}, and nothing is cut in a card`, async ({ page }) => {
    await openMenu(page)
    const check = async (what: string) => {
      expect(await sideways(page), what).toEqual([0, 0])
      const cut = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('.cm-card, .cm-card-body, .cm-tab, .cm-cartbar-inner, .cm-search')]
          .filter((e) => e.offsetParent !== null && e.scrollWidth > e.clientWidth)
          .map((e) => `${e.className}: ${e.textContent}`),
      )
      expect(cut, what).toEqual([])
    }
    await page.setViewportSize({ width, height: 844 })
    for (const name of categories) {
      await tab(page, name).click()
      await expectOn(page, name)
      await check(`${name} at ${width}`)
    }
    await tab(page, categories[0]).click()
    await expectOn(page, categories[0])
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${OUT}/${width}-first.png` })
    await search(page).fill('ไก่')
    await expect(page.locator('.cm-found .cm-card').first()).toBeVisible()
    await check(`search at ${width}`)
    await page.waitForTimeout(200)
    await page.screenshot({ path: `${OUT}/${width}-search.png` })
    await tab(page, 'เครื่องดื่ม').click()
    await expectOn(page, 'เครื่องดื่ม')
    const water = card(section(page, 'เครื่องดื่ม'), WATER)
    await water.getByRole('button', { name: `เพิ่ม${WATER}` }).click()
    await water.getByRole('button', { name: `เพิ่ม${WATER}` }).click()
    await expect(page.locator('.cm-cartbar-total')).toHaveText('20 บาท')
    await expect(page.locator('.cm-toast')).toHaveCount(0)
    await check(`cart at ${width}`)
    await page.screenshot({ path: `${OUT}/${width}-cart.png` })
  })
}

test('7b. pictures of the menu half way through a swipe', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'touch input is synthesized through CDP')
  await openMenu(page)
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 844 })
    await tab(page, categories[0]).click()
    await expectOn(page, categories[0])
    await swipe(page, browserName, async () => {
      expect(await sideways(page)).toEqual([0, 0])
      await page.waitForTimeout(200)
      await page.screenshot({ path: `${OUT}/${width}-swipe.png` })
    })
    await expectOn(page, categories[1])
  }
})

test('8. opening the page does not load the pictures of every category', async ({ page }) => {
  const asked = new Set<string>()
  page.on('request', (r) => {
    const file = /\/menu\/([a-z0-9-]+\.webp)$/.exec(new URL(r.url()).pathname)?.[1]
    if (file) asked.add(file)
  })
  await openMenu(page)
  await page.waitForLoadState('networkidle')
  const rows = await db.query<{ category: string; image_path: string; is_cover: boolean }>(
    `select c.name as category, i.image_path,
            row_number() over (partition by c.id order by i.sort_order, i.id) = 1 as is_cover
       from public.menu_items i join public.menu_categories c on c.id = i.category_id
      where i.image_path is not null and not i.needs_confirm`,
  )
  // The pictures on the category cards are always there; the rest wait.
  const inside = (name: string) => rows.rows.filter((r) => r.category === name && !r.is_cover).map((r) => r.image_path)
  const far = categories.slice(2).flatMap(inside)
  expect(far.length).toBeGreaterThan(5)
  expect([...asked].filter((f) => far.includes(f))).toEqual([])

  await tab(page, 'เครื่องดื่ม').click()
  await expectOn(page, 'เครื่องดื่ม')
  await expect.poll(() => inside('เครื่องดื่ม').every((f) => asked.has(f))).toBe(true)
})

test('9. Tab moves on to the next category; the cart bar covers nothing', async ({ page, browserName }) => {
  await openMenu(page)
  await tab(page, 'เครื่องดื่ม').click()
  await expectOn(page, 'เครื่องดื่ม')
  await card(section(page, 'เครื่องดื่ม'), WATER).getByRole('button', { name: `เพิ่ม${WATER}` }).click()
  await expect(page.locator('.cm-cartbar-total')).toBeVisible()

  if (browserName === 'chromium') {
    // (Safari's Tab skips links unless the reader turns that on.)
    await page.keyboard.press('Tab')
    await expectOn(page, categories.at(-1)!)
    expect(await page.evaluate(() => document.activeElement?.closest('section')?.getAttribute('data-cat'))).toBe(
      await tab(page, categories.at(-1)!).getAttribute('data-cat'),
    )
    await page.keyboard.press('Shift+Tab')
    await expectOn(page, 'เครื่องดื่ม')
  }
  const last = section(page, categories.at(-1)!)
  await last.locator('a.cm-card-link').last().focus()
  await expectOn(page, categories.at(-1)!)
  const [link, bar, pager] = [await box(last.locator('a.cm-card-link').last()), await box(page.locator('.cm-cartbar')), await box(page.locator('.cm-pager'))]
  expect(link.y + link.height).toBeLessThanOrEqual(bar.y + 1)
  expect(pager.y + pager.height).toBeLessThanOrEqual(bar.y + 1)
  await last.evaluate((s) => s.scrollTo(0, s.scrollHeight))
  await expect(last.getByText('บริการตัวเอง')).toBeInViewport()
})

test('10. the waiter on a phone: a table and a takeaway, "+" and a dish page', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(WAITER1)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(/\/waiter$/)

  const linesOf = async (where: string, value: unknown) =>
    (
      await db.query<{ item_name: string; quantity: number; dining: string }>(
        `select oi.item_name, oi.quantity, oi.dining from public.order_items oi
           join public.orders o on o.id = oi.order_id join public.bills b on b.id = o.bill_id
          where ${where} order by oi.item_name`,
        [value],
      )
    ).rows
  /** Water twice with "+" from the search, a tea through its page, then send. */
  const orderHere = async () => {
    await expect(page.locator('.cm-bill-link, .demo-about')).toHaveCount(0)
    await search(page).fill('น้ำเปล่า')
    const plus = page.locator('.cm-found').getByRole('button', { name: `เพิ่ม${WATER}` })
    await plus.click()
    await plus.click()
    await tab(page, 'เครื่องดื่ม').click()
    await expectOn(page, 'เครื่องดื่ม')
    await card(section(page, 'เครื่องดื่ม'), 'ชาไทย').locator('a').click()
    await page.locator('.cd-add').filter({ hasText: 'บาท' }).click()
    await expectOn(page, 'เครื่องดื่ม')
    await expect(page.locator('.cm-cartbar-count')).toHaveText('ตะกร้า · 3 ชิ้น')
    await expect(page.locator('.cm-cartbar-total')).toHaveText('45 บาท') // SPEC.md 6: 10, 10, 25
    expect(await sideways(page)).toEqual([0, 0])
    const bar = await box(page.locator('.cm-cartbar'))
    expect(bar.y + bar.height).toBeLessThanOrEqual(page.viewportSize()!.height)
    await page.getByRole('link', { name: 'ดูตะกร้า' }).click()
    await page.locator('.cc-send').click()
    await expect(page).toHaveURL(/\/waiter\/table\/\d+$/)
  }

  const table = await newTable()
  await page.goto(`/waiter/table/${table.id}/order`)
  await expect(page.locator('.wo-title')).toHaveText(`สั่งอาหาร · ${table.name}`)
  await orderHere()
  expect(await linesOf('b.table_id = $1', table.id)).toEqual([
    { item_name: 'ชาไทย', quantity: 1, dining: 'dine_in' },
    { item_name: WATER, quantity: 2, dining: 'dine_in' },
  ])

  await page.setViewportSize({ width: 320, height: 640 })
  const label = `คุณ${Date.now().toString(36).slice(-6)}`
  madeLabels.push(label)
  await page.goto('/waiter')
  await page.getByRole('button', { name: 'เปิดห่อกลับ', exact: true }).click()
  await page.getByLabel('ชื่อหรือเลขคิว').fill(label)
  await page.getByRole('button', { name: 'เลือกอาหาร ›' }).click()
  await expect(page.locator('.wo-title')).toHaveText(`ห่อกลับใหม่ · ${label}`)
  await orderHere()
  expect(await linesOf('b.customer_label = $1', label)).toEqual([
    { item_name: 'ชาไทย', quantity: 1, dining: 'takeaway' },
    { item_name: WATER, quantity: 2, dining: 'takeaway' },
  ])
})
