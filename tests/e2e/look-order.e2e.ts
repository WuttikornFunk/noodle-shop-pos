// The look of the menu (customer and waiter) and of the waiter's wide screen,
// in a real browser against the LOCAL Supabase stack.
// Run: npm run test:e2e. Before: npm run db:reset && npm run dev:users
//
//   1. the customer at each width: the plates stand over the cards, buttons of
//      44px, the banner of the first category, nothing sideways
//   2. a dish with no picture and a sold-out dish
//   3. the waiter at each width: no banner; the frame from 1080px
//   4. the menu always rests on a category: after a stop between two, after
//      the wheel, a new window size, another width of the right part
//   5. prefers-reduced-motion: nothing moves
// Screenshots: out/look-shots/customer and out/look-shots/waiter (not committed).

/// <reference lib="dom" />

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const OUT = 'out/look-shots'
const PHONE = [320, 360, 390, 430]
const WIDE = [1080, 1280, 1920]
const WATER = 'น้ำเปล่าขวด'
const BANNER = 'บริการตัวเองได้เลย'

let db: pg.Client
let table: { id: number; token: string }

const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0]

test.beforeAll(async () => {
  if (!['localhost', '127.0.0.1'].includes(new URL(dbUrl).hostname)) throw new Error('Refusing to run: Supabase is not local')
  for (const who of ['customer', 'waiter']) mkdirSync(`${OUT}/${who}`, { recursive: true })
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  const { id } = await one(`insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9800) returning id`, [
    `โต๊ะ L${Date.now().toString(36).slice(-3)}`,
  ])
  const { token } = await one('select token from public.table_tokens where table_id = $1', [id])
  table = { id: Number(id), token }
  const dish = await one(
    `select i.id as item_id, v.id as variant_id from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name = 'ชาไทย'`,
  )
  const lines = [{ item_id: Number(dish.item_id), variant_id: Number(dish.variant_id), options: [], quantity: 2, dining: 'dine_in', note: null }]
  await db.query('select public.customer_place_order($1, $2::jsonb, $3::uuid)', [token, JSON.stringify(lines), randomUUID()])
})

test.afterAll(async () => {
  if (!db) return
  if (table) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by look-order', (select id from auth.users where email = 'noodle-shop+manager1@example.com'))
         from public.bills b where b.table_id = $1 and b.status = 'open'`,
      [table.id],
    )
    await db.query('update public.tables set is_active = false where id = $1', [table.id])
  }
  await db.end()
})

async function openMenu(page: Page): Promise<void> {
  await page.goto(`/t/${table.token}`)
  await expect(page.locator('.cm-card').first()).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
}

async function openWaiterMenu(page: Page): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill('noodle-shop+waiter1@example.com')
  await page.getByLabel('รหัสผ่าน').fill(process.env.DEV_USER_PASSWORD ?? '')
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(/\/waiter$/)
  await page.goto(`/waiter/table/${table.id}/order`)
  await expect(page.locator('.cm-card').first()).toBeVisible()
}

const settled = async (page: Page) => {
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(400)
}

/** Boxes that are wider inside than outside, the page itself included. */
const sideways = (page: Page) =>
  page.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll('.cm-section, .cm-card, .cm-card-body, .cm-found, .wv, .wt-tables, .wt-panel, .wo-middle, .wo-cart')]
      .filter((e) => (e === document.documentElement || (e as HTMLElement).offsetParent) && e.scrollWidth - e.clientWidth > 1)
      .map((e) => `${e.className || 'page'} +${e.scrollWidth - e.clientWidth}`),
  )

/** Buttons and links on screen that are lower or narrower than 44px. */
const small = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.cm button, .cm a, .wt button, .wt a')]
      .filter((e) => e.offsetParent !== null)
      .map((e) => ({ text: e.getAttribute('aria-label') ?? e.textContent, r: e.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && (r.height < 43.5 || r.width < 43.5))
      .map(({ text, r }) => `${text}: ${Math.round(r.width)}x${Math.round(r.height)}`),
  )

/** How far the category on screen is from the edge of the menu. */
const offEdge = (page: Page) =>
  page.locator('.cm-pager').evaluate((p) =>
    Math.min(...[...p.children].map((s) => Math.abs(s.getBoundingClientRect().left - p.getBoundingClientRect().left))),
  )

test('1. the customer: plates over the cards, the banner, nothing sideways', async ({ page }) => {
  await openMenu(page)
  for (const width of PHONE) {
    await page.setViewportSize({ width, height: 844 })
    await settled(page)
    const first = page.locator('.cm-section').first()
    await expect(first.getByText(BANNER)).toBeInViewport()
    await expect(page.getByText(BANNER)).toHaveCount(1)
    await expect(first.locator('.cm-self-service')).toHaveCount(0)
    const card = first.locator('.cm-card').first()
    const over = await card.evaluate((c) => c.getBoundingClientRect().top - c.querySelector('.cm-photo')!.getBoundingClientRect().top)
    expect(over, `the plate stands over the card at ${width}`).toBeGreaterThan(20)
    const round = await first.locator('.cm-add').first().evaluate((b) => [b.clientWidth, b.clientHeight, getComputedStyle(b).borderRadius])
    expect(round).toEqual([44, 44, '50%'])
    expect(await sideways(page), `at ${width}`).toEqual([])
    expect(await small(page), `at ${width}`).toEqual([])
    await page.screenshot({ path: `${OUT}/customer/${width}-menu.png` })
    await page.getByRole('searchbox').fill('ไก่')
    await settled(page)
    expect(await sideways(page), `search at ${width}`).toEqual([])
    await page.screenshot({ path: `${OUT}/customer/${width}-search.png` })
    await page.getByRole('button', { name: 'ล้างคำค้น' }).click()
  }
  for (const width of PHONE) {
    await page.setViewportSize({ width, height: 844 })
    await page.locator('.cm-section').first().locator('a.cm-card-link').first().click()
    await expect(page.locator('.cd-name')).toBeVisible()
    await settled(page)
    expect(await sideways(page), `dish at ${width}`).toEqual([])
    await page.screenshot({ path: `${OUT}/customer/${width}-dish.png` })
    await page.goBack()
    await expect(page.locator('.cm-pager')).toBeVisible()
  }
  // The banner scrolls away with the dishes.
  await page.locator('.cm-section').first().evaluate((s) => s.scrollTo(0, 400))
  await expect(page.getByText(BANNER)).not.toBeInViewport()
})

test('2. no picture: the icon on a circle as large as a plate; sold out: faded, no link, no "+"', async ({ page }) => {
  const { image_path } = await one('select image_path from public.menu_items where name = $1', [WATER])
  await db.query(`update public.menu_items set image_path = null where name = $1`, [WATER])
  await db.query(`update public.menu_items set is_available = false where name = 'ชาไทย'`)
  try {
    await openMenu(page)
    await page.locator('.cm-tab', { hasText: 'เครื่องดื่ม' }).click()
    const card = (name: string) => page.locator('.cm-section .cm-card').filter({ has: page.locator('.cm-card-name', { hasText: name }) })
    const size = (name: string) => card(name).locator('.cm-photo').evaluate((e) => {
      const r = e.getBoundingClientRect()
      return [Math.round(r.width), Math.round(r.height), getComputedStyle(e).borderRadius]
    })
    await expect(card(WATER).locator('.cm-photo svg')).toBeVisible()
    const icon = await size(WATER)
    expect(icon).toEqual(await size('น้ำลำไย'))
    expect(icon[0]).toBe(icon[1])
    expect(icon[2]).toBe('50%')
    await expect(card('ชาไทย')).toContainText('หมดแล้ววันนี้')
    await expect(card('ชาไทย').locator('a, button, .cm-add')).toHaveCount(0)
    expect(await card('ชาไทย').locator('.cm-photo').evaluate((e) => Number(getComputedStyle(e).opacity))).toBeLessThan(0.6)
    await settled(page)
    await page.screenshot({ path: `${OUT}/customer/390-no-picture-sold-out.png` })
  } finally {
    await db.query(`update public.menu_items set image_path = $2 where name = $1`, [WATER, image_path])
    await db.query(`update public.menu_items set is_available = true where name = 'ชาไทย'`)
  }
})

test('3. the waiter: no banner, a frame from 1080px, both totals apart', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openWaiterMenu(page)
  await expect(page.locator('.cm-self-service')).not.toHaveCount(0)
  for (const width of [...PHONE, ...WIDE]) {
    await page.setViewportSize({ width, height: width < 1080 ? 844 : 900 })
    await settled(page)
    await expect(page.getByText(BANNER)).toHaveCount(0)
    expect(await sideways(page), `order at ${width}`).toEqual([])
    expect(await small(page), `order at ${width}`).toEqual([])
    await page.screenshot({ path: `${OUT}/waiter/${width}-order.png` })
  }
  // Wide: a white frame with round corners clear of the edges of the screen.
  const frame = await page.locator('#root > [data-wide]').evaluate((e) => {
    const r = e.getBoundingClientRect()
    return [r.left, innerWidth - r.right, innerHeight - r.bottom, parseFloat(getComputedStyle(e).borderRadius)]
  })
  for (const n of frame) expect(n).toBeGreaterThanOrEqual(12)
  // The bill is above "ยังไม่ส่ง".
  const [bill, cart] = [await page.locator('.wt-billcard').boundingBox(), await page.locator('.wo-cart').boundingBox()]
  expect(bill!.y + bill!.height).toBeLessThanOrEqual(cart!.y + 1)
  await expect(page.locator('.wt-panel').getByRole('button', { name: 'ยกเลิก', exact: true })).toHaveCount(1)

  for (const path of ['', `/table/${table.id}`]) {
    await page.goto(`/waiter${path}`)
    await expect(page.locator('.wt-live--on').first()).toBeVisible({ timeout: 30_000 })
    for (const width of [390, ...WIDE]) {
      await page.setViewportSize({ width, height: width < 1080 ? 844 : 900 })
      await settled(page)
      await expect(page.locator('.wt-hello')).toHaveCount(width < 1080 ? 0 : 1)
      expect(await sideways(page), `${path} at ${width}`).toEqual([])
      await page.screenshot({ path: `${OUT}/waiter/${width}-${path ? 'table' : 'tables'}.png` })
    }
  }
})

test.describe('4. the menu rests on a category', () => {
  test.use({ viewport: { width: 1920, height: 620 }, deviceScaleFactor: 1.25 })
  const show = (page: Page, i: number) => page.locator('.cm-tab').nth(i).click()

  test('a stop between two categories goes on to the nearest one', async ({ page }) => {
    await openWaiterMenu(page)
    const pager = page.locator('.cm-pager')
    // As the browser would leave it if its own snapping did not happen.
    await pager.evaluate((p) => {
      p.style.scrollSnapType = 'none'
      p.scrollLeft = 18
    })
    await expect.poll(() => offEdge(page), { timeout: 3_000 }).toBeLessThan(1)
    expect(await pager.evaluate((p) => p.scrollLeft)).toBe(0)
    await pager.evaluate((p) => (p.scrollLeft = p.clientWidth - 25))
    await expect.poll(() => offEdge(page), { timeout: 3_000 }).toBeLessThan(1)
    await expect(page.locator('.cm-tab').nth(1)).toHaveAttribute('aria-current', 'true')
  })

  test('the wheel, a slanted trackpad, another size of the window or of the right part', async ({ page }) => {
    await openWaiterMenu(page)
    const box = (await page.locator('.cm-pager').boundingBox())!
    await page.mouse.move(box.x + 300, box.y + 200)
    for (const [dx, dy] of [[0, 120], [18, 0], [18, 120], [6, 40], [-18, -120]]) {
      await page.mouse.wheel(dx, dy)
      await page.waitForTimeout(700)
      expect(await offEdge(page), `wheel ${dx}/${dy}`).toBeLessThan(1)
    }
    await show(page, 2)
    await page.waitForTimeout(700)
    for (const width of [1337, 1080, 1920]) {
      await page.setViewportSize({ width, height: 620 })
      await expect.poll(() => offEdge(page), { message: `at ${width}` }).toBeLessThan(1.5)
      await expect(page.locator('.cm-tab').nth(2)).toHaveAttribute('aria-current', 'true')
    }
    await page.evaluate(() => document.querySelector<HTMLElement>('[data-wide]')!.style.setProperty('--side', '402px'))
    await expect.poll(() => offEdge(page)).toBeLessThan(1)
  })

  test('across 1080px the same category stays open', async ({ page }) => {
    await openWaiterMenu(page)
    await show(page, 3)
    await page.waitForTimeout(700)
    for (const width of [700, 1920, 390, 1280]) {
      await page.setViewportSize({ width, height: 800 })
      await page.waitForTimeout(700)
      expect(await offEdge(page), `at ${width}`).toBeLessThan(1.5)
      await expect(page.locator('.cm-tab').nth(3), `at ${width}`).toHaveAttribute('aria-current', 'true')
      const shown = await page.locator('.cm-pager').evaluate((p) => Math.round(p.scrollLeft / p.clientWidth))
      expect(shown, `at ${width}`).toBe(3)
    }
  })
})

test('5. prefers-reduced-motion: nothing moves', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 1280, height: 800 })
  await openWaiterMenu(page)
  const moving = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('#root *')]
        .filter((e) => {
          const s = getComputedStyle(e)
          return s.transitionProperty !== 'none' && [s.transitionDuration, s.animationDuration].some((d) => d.split(',').some((t) => parseFloat(t) > 0))
        })
        .map((e) => e.className),
    )
  expect(await moving()).toEqual([])
  await page.goto('/waiter')
  await expect(page.locator('.wt-hello')).toBeVisible({ timeout: 30_000 })
  expect(await moving()).toEqual([])
})
