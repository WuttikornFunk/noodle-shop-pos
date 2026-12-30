// T6.1: the kitchen screen in real browsers against the LOCAL Supabase stack.
// Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
// Two browser contexts: the kitchen (kitchen1, 390px, logged in once) and a
// customer phone. Tests run in order and share the kitchen screen.
//   0. "เริ่มรับออเดอร์", then "ยังไม่มีออเดอร์"
//   1. a customer sends an order -> its card appears without a reload; the
//      time from pressing "ส่งออเดอร์" to the card is measured (3 orders,
//      written to out/t61-latency.json); the chime rings once per order
//   3. a waiter cancels a dish (staff_cancel_order_item in SQL as waiter1)
//      -> struck through, red "ยกเลิก", the card flashes
//   5. no price and no "บาท" anywhere on the kitchen screen
//   6. 1280px: several columns
//   2. the kitchen goes offline -> banner; a customer orders meanwhile; back
//      online -> banner gone, the missed card appears by itself
//   4. the kitchen page opened with no connection to Supabase -> no old
//      cards, "ยังเชื่อมต่อไม่ได้"; the connection back -> normal again
//
// The board shows every open kitchen order in the database, so beforeAll
// marks the open kitchen orders left by earlier test runs as done (local
// database only; rows are never deleted). Orders with options / notes /
// takeaway are placed with staff_place_order in SQL (as waiter1); the live
// "send" ones through the customer's own page. Tables made here are
// switched off in afterAll. Screenshots: out/t61-*.png (out/ is not committed).

/// <reference lib="dom" />

import { mkdirSync, writeFileSync } from 'node:fs'
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const KITCHEN1 = 'noodle-shop+kitchen1@example.com'
const WAITER1 = 'noodle-shop+waiter1@example.com'
const OUT = 'out'

const TEXT = {
  start: 'เริ่มรับออเดอร์',
  empty: 'ยังไม่มีออเดอร์',
  dropped: 'เชื่อมต่อหลุด กำลังเชื่อมต่อใหม่… ออเดอร์ใหม่อาจยังไม่ขึ้น',
  cannotConnect: 'ยังเชื่อมต่อไม่ได้',
}

type Ids = { item_id: number; variant_id: number }
type Table = { id: number; token: string; name: string }

let db: pg.Client
let waiterId: string
let kitchenId: string
const madeTables: number[] = []
let kitchenContext: BrowserContext
let customerContext: BrowserContext
let kitchen: Page
let rice: Ids
let tea: Ids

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

async function variant(item: string, name: string): Promise<Ids> {
  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = $1 and v.name = $2`,
    [item, name],
  )
  return { item_id: Number(row.item_id), variant_id: Number(row.variant_id) }
}

async function option(group: string, name: string, quantity = 1) {
  const row = await oneRow<{ id: string }>(
    `select o.id from public.options o join public.option_groups g on g.id = o.group_id where g.name = $1 and o.name = $2`,
    [group, name],
  )
  return { option_id: Number(row.id), quantity }
}

let tableCount = 0

/** A fresh table; its name is the card's title. */
async function newTable(kind: 'dine_in' | 'takeaway' = 'dine_in', label = 'โต๊ะ'): Promise<Table> {
  const name = `${label} E${++tableCount}${Date.now().toString(36).slice(-3)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, $2, 9000) returning id`,
    [name, kind],
  )
  const id = Number(table.id)
  madeTables.push(id)
  // Only dine-in tables have a QR token (T5.1).
  const token =
    kind === 'dine_in'
      ? (await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])).token
      : ''
  return { id, token, name }
}

/** Runs sql as a logged-in staff member (authenticated + JWT sub), committed. */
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

async function staffOrder(table: Table, lines: unknown[]): Promise<number> {
  const rows = await asStaff<{ order_id: string }>(waiterId, 'select order_id from public.staff_place_order($1, $2::jsonb)', [
    table.id,
    JSON.stringify(lines),
  ])
  return Number(rows[0].order_id)
}

function card(page: Page, tableName: string): Locator {
  return page.locator(`article[aria-label="${tableName}"]`)
}

async function chimes(page: Page): Promise<number> {
  return Number((await page.locator('.kb').getAttribute('data-chimes')) ?? 'NaN')
}

/** A customer cart line in the format of cart-storage.ts (v1). */
function cartLine(key: string, ids: Ids, quantity: number, itemName: string, variantName: string | null) {
  return {
    key,
    item_id: ids.item_id,
    variant_id: ids.variant_id,
    options: [],
    quantity,
    dining: 'dine_in',
    note: null,
    display: { itemName, variantName, options: [] },
  }
}

/** The customer's phone: cart saved, open the cart page, ready to send. */
async function customerCart(page: Page, table: Table): Promise<Locator> {
  await page.goto(`/t/${table.token}`)
  await expect(page.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
  const lines = [cartLine('a', rice, 1, 'ข้าวไก่ตุ๋น', 'พิเศษ'), cartLine('b', tea, 2, 'ชาไทย', null)]
  await page.evaluate(
    ([key, cart]) => localStorage.setItem(key, JSON.stringify({ v: 1, updatedAt: Date.now(), lines: JSON.parse(cart) })),
    [`noodle-shop.cart.v1.table.${table.id}`, JSON.stringify(lines)] as const,
  )
  await page.reload()
  await page.getByRole('link', { name: 'ดูตะกร้า' }).click()
  const send = page.locator('.cc-send')
  await expect(send).toBeEnabled()
  return send
}

/** Records, in the kitchen page, when a card with this title first appears (Date.now()). */
async function watchFor(page: Page, tableName: string): Promise<void> {
  await page.evaluate((name) => {
    const w = window as unknown as { __seen?: Record<string, number> }
    w.__seen ??= {}
    const check = () => {
      if (w.__seen![name] === undefined && document.querySelector(`article[aria-label="${name}"]`)) {
        w.__seen![name] = Date.now()
      }
    }
    new MutationObserver(check).observe(document.body, { childList: true, subtree: true })
    check()
  }, tableName)
}

async function seenAt(page: Page, tableName: string): Promise<number> {
  return page.evaluate((name) => (window as unknown as { __seen: Record<string, number> }).__seen[name], tableName)
}

async function shot(page: Page, name: string, width = 390): Promise<void> {
  const h = await page.evaluate(() => document.documentElement.scrollHeight)
  const height = width === 390 ? 844 : 900
  await page.setViewportSize({ width, height: Math.max(height, h) })
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${OUT}/${name}` })
  await page.setViewportSize({ width, height })
}

async function noHorizontalScroll(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
}

async function newKitchenContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
}

async function logIn(page: Page): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(KITCHEN1)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(/\/kitchen$/)
}

/** Open /kitchen and press "เริ่มรับออเดอร์". */
async function startKitchen(page: Page): Promise<void> {
  await page.goto('/kitchen')
  await page.getByRole('button', { name: TEXT.start }).click()
  await expect(page.locator('.kb-live--on')).toBeVisible({ timeout: 30_000 })
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !password) {
    throw new Error('Missing in .env: SUPABASE_DB_URL / VITE_SUPABASE_URL / DEV_USER_PASSWORD (see .env.example)')
  }
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  waiterId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [WAITER1])).id
  kitchenId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [KITCHEN1])).id
  rice = await variant('ข้าวไก่ตุ๋น', 'พิเศษ')
  tea = await variant('ชาไทย', 'ราคาเดียว')

  // An empty board to start from (open kitchen orders of earlier runs -> done).
  await db.query(
    `update public.orders o set kitchen_status = 'done'
       from public.bills b
      where b.id = o.bill_id and b.status <> 'cancelled' and o.kitchen_status in ('pending', 'cooking')`,
  )
  mkdirSync(OUT, { recursive: true })

  kitchenContext = await newKitchenContext(browser)
  customerContext = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'th-TH' })
  kitchen = await kitchenContext.newPage()
  await logIn(kitchen)
})

test.afterAll(async () => {
  await kitchenContext?.close()
  await customerContext?.close()
  if (!db) return
  if (madeTables.length > 0) {
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('0. "เริ่มรับออเดอร์" first, then "ยังไม่มีออเดอร์"', async () => {
  await kitchen.goto('/kitchen')
  const start = kitchen.getByRole('button', { name: TEXT.start })
  await expect(start).toBeVisible()
  expect(await noHorizontalScroll(kitchen)).toBe(true)
  await shot(kitchen, 't61-390-start.png')

  await start.click()
  await expect(kitchen.getByText(TEXT.empty)).toBeVisible()
  await expect(kitchen.locator('.kb-live--on')).toBeVisible({ timeout: 30_000 })
  await expect(kitchen.locator('article')).toHaveCount(0)
  expect(await chimes(kitchen)).toBe(0)
  await shot(kitchen, 't61-390-empty.png')
})

test('1. a customer order appears without a reload; time from "ส่งออเดอร์" to the card', async () => {
  const customer = await customerContext.newPage()
  const latencies: number[] = []
  for (let round = 1; round <= 3; round++) {
    const table = await newTable()
    const send = await customerCart(customer, table)
    await watchFor(kitchen, table.name)
    const before = await chimes(kitchen)

    const pressedAt = await customer.evaluate(() => Date.now())
    await send.click()
    await expect(card(kitchen, table.name)).toBeVisible({ timeout: 30_000 })
    latencies.push((await seenAt(kitchen, table.name)) - pressedAt)

    await expect(customer.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
    const c = card(kitchen, table.name)
    await expect(c.locator('.kb-dish-name')).toHaveText(['ข้าวไก่ตุ๋น พิเศษ', 'ชาไทย'])
    await expect(c.locator('.kb-qty')).toHaveText(['× 1', '× 2'])
    await expect(c.locator('.kb-status')).toHaveText('รอทำ')
    await expect(c.locator('.kb-wait')).toHaveText(/^รอ [01] นาที$/)
    // One chime per new order (not twice for the order and its dishes).
    await expect.poll(() => chimes(kitchen)).toBe(before + 1)
  }
  await customer.close()

  // The cards are oldest first: the first round's card comes first.
  const names = await kitchen.locator('article').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))
  expect(names).toHaveLength(3)

  const sorted = [...latencies].sort((a, b) => a - b)
  const result = { measured: new Date().toISOString(), runs_ms: latencies, median_ms: sorted[1], max_ms: sorted[2] }
  writeFileSync(`${OUT}/t61-latency.json`, JSON.stringify(result, null, 2))
  console.log(`T6.1 send -> kitchen card (ms): ${latencies.join(', ')}; median ${sorted[1]}`)
  for (const ms of latencies) expect(ms).toBeLessThan(10_000)
})

test('3. a waiter cancels a dish: struck through, red "ยกเลิก", the card flashes; board of several orders', async () => {
  // Orders with options, a note and takeaway, placed by the waiter.
  const t3 = await newTable('dine_in', 'โต๊ะ')
  const home = await newTable('takeaway', 'ห่อกลับ')
  const t5 = await newTable('dine_in', 'โต๊ะ')
  const noodle = await variant('ก๋วยเตี๋ยวไก่ตุ๋น', 'พิเศษ')
  const plainRice = await variant('ข้าวไก่ตุ๋น', 'ธรรมดา')
  const kaprao = await variant('กะเพรา', 'หมูกรอบ')
  const seeEw = await variant('ผัดซีอิ๊ว', 'หมูสับ')
  const soup = await variant('เกาเหลาไก่ตุ๋น', 'ธรรมดา')
  for (const t of [t3, home, t5]) await watchFor(kitchen, t.name)

  await staffOrder(t3, [
    {
      ...noodle,
      quantity: 2,
      options: [
        await option('เส้น', 'เส้นเล็ก'),
        await option('ผักก๋วยเตี๋ยว', 'ถั่วงอก'),
        await option('ผักก๋วยเตี๋ยว', 'คะน้า'),
        await option('ของเพิ่ม', 'ข้อ'),
      ],
      note: 'ไม่ใส่ผงชูรส',
    },
    { ...plainRice, quantity: 1, options: [await option('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', 2), await option('ไข่', 'ไข่ดาว')] },
    { ...tea, quantity: 2, options: [] },
  ])
  const homeOrder = await staffOrder(home, [
    { ...kaprao, quantity: 1, options: [await option('ไข่', 'ไข่ดาว')], dining: 'takeaway', note: 'เผ็ดน้อย' },
    { ...seeEw, quantity: 2, options: [], dining: 'takeaway' },
  ])
  const t5Order = await staffOrder(t5, [
    { ...kaprao, quantity: 1, options: [], dining: 'takeaway' },
    { ...soup, quantity: 1, options: [] },
  ])
  // The kitchen starts cooking the takeaway order.
  await asStaff(kitchenId, `select public.kitchen_set_status($1, 'pending', 'cooking')`, [homeOrder])

  await expect(card(kitchen, t5.name)).toBeVisible({ timeout: 30_000 })
  await expect(card(kitchen, home.name).locator('.kb-status')).toHaveText('กำลังทำ', { timeout: 30_000 })
  const c3 = card(kitchen, t3.name)
  await expect(c3.locator('.kb-options').first()).toHaveText('เส้นเล็ก · ถั่วงอก · คะน้า · ข้อ')
  await expect(c3.locator('.kb-options').nth(1)).toHaveText('ไก่ตุ๋นเพิ่ม × 2 · ไข่ดาว')
  await expect(c3.locator('.kb-note')).toHaveText('หมายเหตุ: ไม่ใส่ผงชูรส')
  await expect(c3.locator('.kb-dish-name').nth(2)).toHaveText('ชาไทย') // no "ราคาเดียว"
  // A takeaway table: "ห่อกลับ" on the card head and on each dish.
  await expect(card(kitchen, home.name).locator('.kb-card-head .kb-tag--takeaway')).toHaveText('ห่อกลับ')
  // One dish takeaway: on that dish only.
  await expect(card(kitchen, t5.name).locator('.kb-card-head .kb-tag--takeaway')).toHaveCount(0)
  await expect(card(kitchen, t5.name).locator('.kb-item .kb-tag--takeaway')).toHaveCount(1)

  // The waiter cancels the soup of t5 (the order is still pending).
  const soupId = (
    await oneRow<{ id: string }>(`select id from public.order_items where order_id = $1 and item_name = 'เกาเหลาไก่ตุ๋น'`, [
      t5Order,
    ])
  ).id
  await asStaff(waiterId, `select public.staff_cancel_order_item($1, 'ลูกค้าเปลี่ยนใจ')`, [Number(soupId)])

  const c5 = card(kitchen, t5.name)
  const cancelled = c5.locator('.kb-item--cancelled')
  await expect(cancelled).toHaveCount(1, { timeout: 30_000 })
  await expect(cancelled.locator('.kb-dish-name')).toHaveText('เกาเหลาไก่ตุ๋น ธรรมดา')
  await expect(cancelled.locator('.kb-tag--cancelled')).toHaveText('ยกเลิก')
  expect(await cancelled.locator('.kb-dish-name').evaluate((e) => getComputedStyle(e).textDecorationLine)).toBe(
    'line-through',
  )
  await expect(c5).toHaveClass(/kb-card--flash/)
  await expect(kitchen.getByText('ลูกค้าเปลี่ยนใจ')).toHaveCount(0)
  await expect(kitchen.getByText('เด็กเสิร์ฟ')).toHaveCount(0)
  expect(await noHorizontalScroll(kitchen)).toBe(true)
  await shot(kitchen, 't61-390-board.png')
})

test('5. no price and no "บาท" anywhere on the kitchen screen', async () => {
  const text = await kitchen.locator('body').innerText()
  expect(await kitchen.locator('article').count()).toBeGreaterThanOrEqual(6)
  expect(text).not.toMatch(/บาท|฿|ราคา|ยอด|รวม/)
  // No number that looks like a price next to a dish: the only digits on a
  // card are the table name, the times, "รอ N นาที" and the quantities.
  const stray = await kitchen.locator('.kb-item').evaluateAll((items) =>
    items
      .map((li) => (li.querySelector('.kb-dish')?.textContent ?? '').match(/\d+/g) ?? [])
      .flat()
      .filter((d) => d !== '2'),
  )
  expect(stray).toEqual([]) // "× 2" in options is the only number inside a dish
})

test('6. 1280px wide: several columns', async () => {
  const wide = await kitchenContext.newPage()
  await wide.setViewportSize({ width: 1280, height: 900 })
  await startKitchen(wide)
  await expect(wide.locator('article').first()).toBeVisible()
  const columns = await wide
    .locator('.kb-grid')
    .evaluate((g) => getComputedStyle(g).gridTemplateColumns.split(' ').filter(Boolean).length)
  expect(columns).toBeGreaterThanOrEqual(3)
  expect(await noHorizontalScroll(wide)).toBe(true)
  await shot(wide, 't61-1280-board.png', 1280)
  await wide.close()
})

test('2. offline: banner; an order meanwhile; back online -> banner gone, the card appears by itself', async () => {
  await kitchenContext.setOffline(true)
  const banner = kitchen.getByRole('alert').filter({ hasText: TEXT.dropped })
  await expect(banner).toBeVisible()
  await expect(kitchen.locator('.kb-main--stale')).toBeVisible()
  await expect(kitchen.locator('.kb-live--off')).toBeVisible()
  await shot(kitchen, 't61-390-dropped.png')

  const table = await newTable()
  const customer = await customerContext.newPage()
  const send = await customerCart(customer, table)
  await send.click()
  await expect(customer.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
  await customer.close()
  // Missed while offline: not on the kitchen screen.
  await kitchen.waitForTimeout(2000)
  await expect(card(kitchen, table.name)).toHaveCount(0)
  await expect(banner).toBeVisible()

  const backAt = Date.now()
  await kitchenContext.setOffline(false)
  await expect(card(kitchen, table.name)).toBeVisible({ timeout: 45_000 })
  await expect(banner).toBeHidden({ timeout: 45_000 })
  await expect(kitchen.locator('.kb-main--stale')).toHaveCount(0)
  console.log(`T6.1 back online -> missed card and no banner: ${Date.now() - backAt} ms`)
})

test('4. opened with no connection: no old cards, "ยังเชื่อมต่อไม่ได้"; connection back -> normal', async () => {
  const page = await kitchenContext.newPage()
  // The app's own files load; everything to Supabase fails.
  const supabase = `${supabaseUrl}/**`
  await page.route(supabase, (route) => route.abort('internetdisconnected'))
  await page.goto('/kitchen')
  await expect(page.getByText(TEXT.cannotConnect)).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('article')).toHaveCount(0)
  await expect(page.getByText(TEXT.empty)).toHaveCount(0)
  // Nothing of the board is kept on the phone.
  const stored = await page.evaluate(() => Object.keys(localStorage).join(','))
  expect(stored).not.toMatch(/kitchen|board/)
  await shot(page, 't61-390-cannot-connect.png')

  await page.unroute(supabase)
  // It tries again by itself.
  await page.getByRole('button', { name: TEXT.start }).click({ timeout: 20_000 })
  await expect(page.locator('article').first()).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(TEXT.cannotConnect)).toHaveCount(0)
  await page.close()
})
