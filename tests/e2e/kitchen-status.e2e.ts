// T6.2: the kitchen status buttons in real browsers against the LOCAL stack.
// Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
// Two kitchen screens: A (kitchen1) and B (kitchen2), 390px, logged in once.
// Tests run in order and share them.
//   1. "รอทำ" -> "เริ่มทำ" -> "กำลังทำ" -> "เสร็จ": the card moves, then leaves;
//      a card whose every dish was cancelled can still be finished
//   2. "เสร็จ" then "เลิกทำ": back as "กำลังทำ" (done -> cooking); no chime
//   3. A presses "เสร็จ": B's card goes away by itself
//   4. B is behind (its board loads blocked): B presses "เริ่มทำ" on an order
//      A has finished -> "ออเดอร์นี้มีเครื่องอื่นเปลี่ยนไปแล้ว", still done
//   5. the press fails (no network to kitchen_set_status) -> message, the
//      card stays; pressing again works
//   6. the "เสร็จแล้ววันนี้" tab and "ย้อนกลับไปกำลังทำ"
//   7. 1280px: the board with its buttons
//
// beforeAll marks the open kitchen orders of earlier runs done (local
// database only, rows are never deleted). Orders are placed with
// staff_place_order in SQL as waiter1. Screenshots: out/t62-*.png.

/// <reference lib="dom" />

import { mkdirSync } from 'node:fs'
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const OUT = 'out'

const TEXT = {
  startScreen: 'เริ่มรับออเดอร์',
  start: 'เริ่มทำ',
  done: 'เสร็จ',
  undo: 'เลิกทำ',
  reopen: 'ย้อนกลับไปกำลังทำ',
  tabDone: 'เสร็จแล้ววันนี้',
  changed: 'ออเดอร์นี้มีเครื่องอื่นเปลี่ยนไปแล้ว',
  failed: 'เปลี่ยนสถานะไม่สำเร็จ ลองอีกครั้ง',
}

let db: pg.Client
let waiterId: string
let contextA: BrowserContext
let contextB: BrowserContext
let a: Page
let b: Page
const madeTables: number[] = []
let kaprao: { item_id: number; variant_id: number }
let tea: { item_id: number; variant_id: number }

test.describe.configure({ mode: 'serial' })

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

async function variant(item: string, name: string) {
  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = $1 and v.name = $2`,
    [item, name],
  )
  return { item_id: Number(row.item_id), variant_id: Number(row.variant_id) }
}

async function asStaff<T extends pg.QueryResultRow>(userId: string, sql: string, params: unknown[]): Promise<T[]> {
  await db.query('begin')
  try {
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId])
    await db.query('set local role authenticated')
    const result = await db.query<T>(sql, params)
    await db.query('commit')
    return result.rows
  } catch (e) {
    await db.query('rollback')
    throw e
  }
}

let tableCount = 0

/** A fresh table with a waiter order on it; returns the table name (the card title) and the order id. */
async function newOrder(): Promise<{ name: string; orderId: number }> {
  const name = `โต๊ะ S${++tableCount}${Date.now().toString(36).slice(-3)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  madeTables.push(Number(table.id))
  const rows = await asStaff<{ order_id: string }>(waiterId, 'select order_id from public.staff_place_order($1, $2::jsonb)', [
    Number(table.id),
    JSON.stringify([
      { ...kaprao, options: [], quantity: 1, note: 'ไม่เผ็ด' },
      { ...tea, options: [], quantity: 2 },
    ]),
  ])
  return { name, orderId: Number(rows[0].order_id) }
}

async function status(orderId: number): Promise<string> {
  return (await oneRow<{ s: string }>('select kitchen_status as s from public.orders where id = $1', [orderId])).s
}

function card(page: Page, name: string): Locator {
  return page.locator(`#kb-panel-board article[aria-label="${name}"]`)
}

function button(scope: Locator | Page, name: string): Locator {
  return scope.getByRole('button', { name, exact: true })
}

async function shot(page: Page, name: string, width = 390): Promise<void> {
  const h = await page.evaluate(() => document.documentElement.scrollHeight)
  const height = width === 390 ? 844 : 900
  await page.setViewportSize({ width, height: Math.max(height, h) })
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${OUT}/${name}` })
  await page.setViewportSize({ width, height })
}

async function kitchenPage(browser: Browser, email: string): Promise<[BrowserContext, Page]> {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
  const page = await context.newPage()
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(email)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(/\/kitchen$/)
  await page.getByRole('button', { name: TEXT.startScreen }).click()
  await expect(page.locator('.kb-live--on')).toBeVisible({ timeout: 30_000 })
  return [context, page]
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !password) {
    throw new Error('Missing in .env: SUPABASE_DB_URL / VITE_SUPABASE_URL / DEV_USER_PASSWORD (see .env.example)')
  }
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  waiterId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', ['noodle-shop+waiter1@example.com'])).id
  kaprao = await variant('กะเพรา', 'หมูสับ')
  tea = await variant('ชาไทย', 'ราคาเดียว')
  await db.query(
    `update public.orders o set kitchen_status = 'done'
       from public.bills b
      where b.id = o.bill_id and b.status <> 'cancelled' and o.kitchen_status in ('pending', 'cooking')`,
  )
  mkdirSync(OUT, { recursive: true })
  ;[contextA, a] = await kitchenPage(browser, 'noodle-shop+kitchen1@example.com')
  ;[contextB, b] = await kitchenPage(browser, 'noodle-shop+kitchen2@example.com')
})

test.afterAll(async () => {
  await contextA?.close()
  await contextB?.close()
  if (!db) return
  if (madeTables.length > 0) {
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. "เริ่มทำ" then "เสร็จ": the card moves, then leaves; an all-cancelled order can be finished', async () => {
  const first = await newOrder()
  const second = await newOrder()
  const c = card(a, first.name)
  await expect(c).toBeVisible({ timeout: 30_000 })
  await expect(card(a, second.name)).toBeVisible()
  await expect(c.locator('.kb-status')).toHaveText('รอทำ')
  await expect(c.locator('.kb-actions button')).toHaveText([TEXT.start, TEXT.done])
  const startBox = await button(c, TEXT.start).boundingBox()
  expect(startBox!.height).toBeGreaterThanOrEqual(56)

  await button(c, TEXT.start).click()
  await expect(c.locator('.kb-status')).toHaveText('กำลังทำ')
  await expect(c.locator('.kb-actions button')).toHaveText([TEXT.done])
  expect(await status(first.orderId)).toBe('cooking')
  await expect(a.getByRole('tab', { name: /กำลังทำอยู่ \(\d+\)/ })).toHaveAttribute('aria-selected', 'true')
  await shot(a, 't62-390-buttons.png')

  await button(c, TEXT.done).click()
  await expect(c).toHaveCount(0)
  expect(await status(first.orderId)).toBe('done')

  // Every dish cancelled: still "เสร็จ" to take it off the screen.
  await asStaff(waiterId, `select public.staff_cancel_order($1, 'ลูกค้าเปลี่ยนใจ')`, [second.orderId])
  const c2 = card(a, second.name)
  await expect(c2.locator('.kb-item--cancelled')).toHaveCount(2, { timeout: 30_000 })
  await button(c2, TEXT.done).click()
  await expect(c2).toHaveCount(0)
  expect(await status(second.orderId)).toBe('done')
})

test('2. "เสร็จ" then "เลิกทำ": back as "กำลังทำ" (done -> cooking); no chime for a status change', async () => {
  const order = await newOrder()
  const c = card(a, order.name)
  await expect(c).toBeVisible({ timeout: 30_000 })
  await expect.poll(async () => Number(await a.locator('.kb').getAttribute('data-chimes'))).toBeGreaterThan(0)
  const chimes = Number(await a.locator('.kb').getAttribute('data-chimes'))

  await button(c, TEXT.done).click()
  await expect(c).toHaveCount(0)
  const bar = a.locator('.kb-undo')
  await expect(bar).toContainText(`เสร็จ ${order.name}`)
  await shot(a, 't62-390-undo.png')
  await button(bar, TEXT.undo).click()

  await expect(c).toBeVisible()
  await expect(c.locator('.kb-status')).toHaveText('กำลังทำ')
  await expect(bar).toHaveCount(0)
  expect(await status(order.orderId)).toBe('cooking')
  const last = await oneRow<{ change: string }>(
    `select from_status || '>' || to_status as change from public.status_events
      where entity_type = 'order' and entity_id = $1 order by id desc limit 1`,
    [order.orderId],
  )
  expect(last.change).toBe('done>cooking')
  expect(Number(await a.locator('.kb').getAttribute('data-chimes'))).toBe(chimes)

  // The bar goes away by itself after about 5 seconds.
  await button(c, TEXT.done).click()
  await expect(bar).toBeVisible()
  await expect(bar).toHaveCount(0, { timeout: 8_000 })
})

test('3. A presses "เสร็จ": B takes the card off by itself', async () => {
  const order = await newOrder()
  await expect(card(a, order.name)).toBeVisible({ timeout: 30_000 })
  await expect(card(b, order.name)).toBeVisible({ timeout: 30_000 })
  await button(card(a, order.name), TEXT.done).click()
  await expect(card(a, order.name)).toHaveCount(0)
  await expect(card(b, order.name)).toHaveCount(0, { timeout: 15_000 })
})

test('4. B is behind: "เริ่มทำ" on an order A finished -> "มีเครื่องอื่นเปลี่ยนไปแล้ว", still done', async () => {
  const order = await newOrder()
  await expect(card(a, order.name)).toBeVisible({ timeout: 30_000 })
  await expect(card(b, order.name)).toBeVisible({ timeout: 30_000 })

  // B stops getting new boards (its signal arrives, the load fails).
  const boardRpc = '**/rest/v1/rpc/kitchen_get_board'
  await b.route(boardRpc, (route) => route.abort('internetdisconnected'))
  await button(card(a, order.name), TEXT.done).click()
  await expect(card(a, order.name)).toHaveCount(0)
  expect(await status(order.orderId)).toBe('done')
  await b.waitForTimeout(1500)
  await expect(card(b, order.name)).toBeVisible() // still the old card
  await expect(card(b, order.name).locator('.kb-status')).toHaveText('รอทำ')

  await button(card(b, order.name), TEXT.start).click()
  await expect(b.getByRole('alert').filter({ hasText: TEXT.changed })).toBeVisible()
  expect(await status(order.orderId)).toBe('done') // did not bounce back to cooking
  await shot(b, 't62-390-changed.png')

  await b.unroute(boardRpc)
  await expect(card(b, order.name)).toHaveCount(0, { timeout: 40_000 })
})

test('5. the press fails: message, the card stays; pressing again works', async () => {
  const order = await newOrder()
  const c = card(a, order.name)
  await expect(c).toBeVisible({ timeout: 30_000 })
  const setRpc = '**/rest/v1/rpc/kitchen_set_status'
  await a.route(setRpc, (route) => route.abort('internetdisconnected'))
  await button(c, TEXT.done).click()
  await expect(a.getByRole('alert').filter({ hasText: TEXT.failed })).toBeVisible()
  await expect(c).toBeVisible()
  await expect(button(c, TEXT.done)).toBeEnabled()
  expect(await status(order.orderId)).toBe('pending')

  await a.unroute(setRpc)
  await button(c, TEXT.done).click()
  await expect(c).toHaveCount(0)
  expect(await status(order.orderId)).toBe('done')
})

test('6. "เสร็จแล้ววันนี้" tab and "ย้อนกลับไปกำลังทำ"', async () => {
  const order = await newOrder()
  await expect(card(a, order.name)).toBeVisible({ timeout: 30_000 })
  await button(card(a, order.name), TEXT.done).click()
  await expect(card(a, order.name)).toHaveCount(0)

  const tab = a.getByRole('tab', { name: TEXT.tabDone })
  await tab.click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  const done = a.locator(`#kb-panel-done article[aria-label="${order.name}"]`)
  await expect(done).toBeVisible()
  await expect(done.locator('.kb-done-at')).toHaveText(/^เสร็จ \d{2}:\d{2}$/)
  // Newest first.
  await expect(a.locator('#kb-panel-done article').first()).toHaveAttribute('aria-label', order.name)
  await expect(a.locator('body')).not.toContainText(/บาท|฿/)
  // The list holds every order done today (earlier runs too): one screen of it.
  await a.evaluate(() => window.scrollTo(0, 0))
  await a.screenshot({ path: `${OUT}/t62-390-done-tab.png` })

  await button(done, TEXT.reopen).click()
  await expect(done).toHaveCount(0)
  expect(await status(order.orderId)).toBe('cooking')
  await a.getByRole('tab', { name: /กำลังทำอยู่/ }).click()
  await expect(card(a, order.name).locator('.kb-status')).toHaveText('กำลังทำ')
})

test('7. 1280px: the board with its buttons', async () => {
  await newOrder()
  await newOrder()
  const wide = await contextA.newPage()
  await wide.setViewportSize({ width: 1280, height: 900 })
  await wide.goto('/kitchen')
  await wide.getByRole('button', { name: TEXT.startScreen }).click()
  await expect(wide.locator('#kb-panel-board article').nth(2)).toBeVisible({ timeout: 30_000 })
  await expect(wide.locator('#kb-panel-board .kb-actions').first()).toBeVisible()
  await shot(wide, 't62-1280-board.png', 1280)
  await wide.close()
})
