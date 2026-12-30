// T6.3 (part 3a): the waiter's new-order alerts (bar, card highlight, tab title)
// in a real browser against the LOCAL Supabase stack. No sound, vibration or
// Wake Lock yet (part 3b).
// Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
// One waiter phone (waiter1). Orders "from another device" are placed through
// SQL: the customer as anon, manager1 / waiter1 as themselves. Tests run in
// order and share the page; each leaves nothing unread.
//   1. first time on the phone: silent; only order ids are remembered
//   2. another device orders at a free table: bar, highlighted new card, tab
//      title; "รับทราบ" clears all three, also after a reload
//   3. the waiter's own order: no alert; the manager's: alert
//   4. entering the table page (tab visible) acknowledges that table only;
//      while hidden it does not; coming back to the tab keeps the alert
//   5. "ดู" opens the table; the bill page shows the bar too
//   6. withdrawn (all cancelled, bill closed): gone quietly
//   7. failed / malformed answers change nothing; offline then online: only
//      what was not acknowledged, including what arrived meanwhile
//   8. what arrived while the app was closed is announced on return
//   9. the order pages: the bar on menu and cart; "ดู" keeps the cart
//  10. the bar covers neither the total box nor the pay bar, and is under the
//      sheets
//  11. signing out forgets the ids
//
// Tables made here are switched off in afterAll.

/// <reference lib="dom" />

import { randomUUID } from 'node:crypto'
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const MANAGER1 = 'noodle-shop+manager1@example.com'
const NEW_ORDERS_RPC = '**/rest/v1/rpc/waiter_get_new_orders'
const APP_TITLE = 'เส้นอ้วนข้าวอ้วน'

type Ids = { item_id: number; variant_id: number }
type Table = { id: number; token: string; name: string }

let db: pg.Client
let waiterId: string
let managerId: string
let context: BrowserContext
let waiter: Page
let tea: Ids
const madeTables: number[] = []
let tableCount = 0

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

async function newTable(): Promise<Table> {
  const name = `โต๊ะ A${++tableCount}${Date.now().toString(36).slice(-3)}`
  const row = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9400) returning id`,
    [name],
  )
  const id = Number(row.id)
  madeTables.push(id)
  const { token } = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token, name }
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

const lines = (quantity = 1) => [{ ...tea, options: [], quantity }]

async function staffOrder(userId: string, table: Table, dishes = lines()): Promise<number> {
  const rows = await asStaff<{ order_id: string }>(userId, 'select order_id from public.staff_place_order($1, $2::jsonb)', [
    table.id,
    JSON.stringify(dishes),
  ])
  return Number(rows[0].order_id)
}

/** The customer's QR order (as anon); one per table per 10 s. */
async function customerOrder(table: Table): Promise<number> {
  await db.query(
    `update public.customer_order_requests set created_at = created_at - interval '11 seconds' where table_id = $1`,
    [table.id],
  )
  await db.query('begin')
  try {
    await db.query('set local role anon')
    const r = await db.query<{ j: { order_id: number } }>('select public.customer_place_order($1, $2::jsonb, $3::uuid) as j', [
      table.token,
      JSON.stringify(lines()),
      randomUUID(),
    ])
    await db.query('commit')
    return Number(r.rows[0].j.order_id)
  } catch (e) {
    await db.query('rollback')
    throw e
  }
}

async function billOf(table: Table): Promise<number> {
  return Number((await oneRow<{ id: string }>(`select id from public.bills where table_id = $1 and status = 'open'`, [table.id])).id)
}

const bar = (page: Page) => page.locator('.wa-bar')
const barText = (page: Page) => page.locator('.wa-text')
const viewButton = (page: Page) => page.getByRole('button', { name: 'ดู', exact: true })
const ackButton = (page: Page) => page.getByRole('button', { name: 'รับทราบ', exact: true })
const card = (page: Page, table: Table): Locator => page.locator(`a.wt-card[data-table-id="${table.id}"]`)
const highlighted = (page: Page) => page.locator('a.wt-card.wt-card--new')
const text = (...tables: Table[]) => `ออเดอร์ใหม่: ${tables.map((t) => t.name).join(' · ')}`

const ackedKey = () => `noodle-shop.staff.v1.user.${waiterId}.acked-orders`

async function remembered(page: Page): Promise<number[] | null> {
  const value = await page.evaluate((k) => localStorage.getItem(k), ackedKey())
  return value === null ? null : (JSON.parse(value) as number[])
}

/** Every order id the watcher has received, collected from its answers. */
const delivered = new Set<number>()

function collectDelivered(page: Page): void {
  page.on('response', (r) => {
    if (!r.url().includes('/rpc/waiter_get_new_orders') || !r.ok()) return
    void r.json().then(
      (body: { orders: { order_id: number }[] }) => body.orders.forEach((o) => delivered.add(o.order_id)),
      () => {},
    )
  })
}

/** The watcher has this order; then a moment for the screen to follow. */
async function received(page: Page, orderId: number): Promise<void> {
  await expect.poll(() => delivered.has(orderId), { timeout: 20_000 }).toBe(true)
  await page.waitForTimeout(300)
}

async function toCards(page: Page): Promise<void> {
  await page.goto('/waiter')
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
}

/** Back to the card page inside the app (no reload). */
async function back(page: Page): Promise<void> {
  await page.getByRole('link', { name: '‹ ทุกโต๊ะ' }).click()
  await expect(page).toHaveURL(/\/waiter$/)
}

async function nudge(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
}

async function setVisibility(page: Page, state: 'visible' | 'hidden'): Promise<void> {
  await page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

async function acknowledgeAll(page: Page): Promise<void> {
  await ackButton(page).click()
  await expect(bar(page)).toHaveCount(0)
}

async function logIn(page: Page): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(WAITER1)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(/\/waiter$/)
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !password) {
    throw new Error('Missing in .env: SUPABASE_DB_URL / VITE_SUPABASE_URL / DEV_USER_PASSWORD (see .env.example)')
  }
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  waiterId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [WAITER1])).id
  managerId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [MANAGER1])).id
  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id from public.menu_variants v
       join public.menu_items i on i.id = v.item_id where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
    [],
  )
  tea = { item_id: Number(row.item_id), variant_id: Number(row.variant_id) }
  // Open bills of earlier runs on switched-off test tables, and on the
  // takeaway slots (test 9 needs a free one) -> cancelled.
  await db.query(
    `select public.cancel_bill(b.id, 'e2e: left by an earlier run', $1::uuid)
       from public.bills b join public.tables t on t.id = b.table_id
      where b.status = 'open' and (not t.is_active or t.kind = 'takeaway')`,
    [managerId],
  )
  context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
  waiter = await context.newPage()
  collectDelivered(waiter)
})

test.afterAll(async () => {
  await context?.close()
  if (!db) return
  if (madeTables.length > 0) {
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. first time on the phone: silent, and only order ids are remembered', async () => {
  const table = await newTable()
  const before = await customerOrder(table)

  await logIn(waiter)
  await expect(card(waiter, table)).toBeVisible({ timeout: 30_000 })
  await expect.poll(() => remembered(waiter)).toContain(before)
  await expect(bar(waiter)).toHaveCount(0)
  await expect(highlighted(waiter)).toHaveCount(0)
  await expect(waiter).toHaveTitle(APP_TITLE)
  const ids = (await remembered(waiter))!
  expect(ids.every((id) => Number.isInteger(id) && id > 0)).toBe(true)
})

test('2. an order from another device: bar, highlighted new card, tab title; "รับทราบ" clears them', async () => {
  const table = await newTable() // free: no card yet
  await toCards(waiter)
  await expect(card(waiter, table)).toHaveCount(0)
  const orderId = await customerOrder(table)

  await expect(barText(waiter)).toHaveText(text(table), { timeout: 15_000 })
  await expect(waiter.locator('.wa')).toHaveAttribute('role', 'status')
  await expect(bar(waiter)).not.toContainText('บาท')
  await expect(waiter).toHaveTitle('(1) ออเดอร์ใหม่')

  const newCard = card(waiter, table)
  await expect(newCard).toHaveClass(/wt-card--new/)
  await expect(newCard).toHaveAttribute('aria-label', table.name)
  await expect(newCard.locator('.wt-tag--new')).toHaveText('ออเดอร์ใหม่')
  await expect(newCard).toHaveAccessibleDescription('ออเดอร์ใหม่')
  await expect(newCard.locator('.wt-card-time')).toContainText(/^เปิดบิล \d\d:\d\d · สั่งล่าสุด \d\d:\d\d/)

  await acknowledgeAll(waiter)
  await expect(highlighted(waiter)).toHaveCount(0)
  await expect(waiter).toHaveTitle(APP_TITLE)
  expect(await remembered(waiter)).toContain(orderId)

  delivered.clear()
  await toCards(waiter)
  await received(waiter, orderId)
  await expect(newCard).toBeVisible()
  await expect(bar(waiter)).toHaveCount(0)
})

test('3. the waiter\'s own order is not announced; the manager\'s is', async () => {
  const mine = await newTable()
  const theirs = await newTable()
  await toCards(waiter)

  await received(waiter, await staffOrder(waiterId, mine))
  await expect(card(waiter, mine)).toBeVisible({ timeout: 15_000 })
  await expect(bar(waiter)).toHaveCount(0)
  await expect(highlighted(waiter)).toHaveCount(0)

  await staffOrder(managerId, theirs)
  await expect(barText(waiter)).toHaveText(text(theirs), { timeout: 15_000 })
  await expect(highlighted(waiter)).toHaveCount(1)
  await acknowledgeAll(waiter)
})

test('4. entering the table page acknowledges that table, only while the tab is visible', async () => {
  const first = await newTable()
  const second = await newTable()
  await toCards(waiter)
  await customerOrder(first)
  await expect(barText(waiter)).toHaveText(text(first), { timeout: 15_000 })
  await customerOrder(second)
  await expect(barText(waiter)).toHaveText(text(first, second), { timeout: 15_000 })
  await expect(waiter).toHaveTitle('(2) ออเดอร์ใหม่')

  // Away and back: still there.
  await setVisibility(waiter, 'hidden')
  await setVisibility(waiter, 'visible')
  await expect(barText(waiter)).toHaveText(text(first, second))

  await card(waiter, first).click()
  await expect(barText(waiter)).toHaveText(text(second))
  await expect(waiter).toHaveTitle('(1) ออเดอร์ใหม่')
  // An order for the table being looked at does not raise the bar.
  await received(waiter, await customerOrder(first))
  await expect(barText(waiter)).toHaveText(text(second))

  await back(waiter)
  await expect(highlighted(waiter)).toHaveCount(1)
  await expect(card(waiter, second)).toHaveClass(/wt-card--new/)

  await setVisibility(waiter, 'hidden')
  await card(waiter, second).click()
  await expect(waiter.locator('.wt-total')).toBeVisible()
  await waiter.waitForTimeout(500)
  await expect(barText(waiter)).toHaveText(text(second))
  await setVisibility(waiter, 'visible')
  await expect(bar(waiter)).toHaveCount(0)
  await expect(waiter).toHaveTitle(APP_TITLE)
})

test('5. "ดู" opens the table; the bill page shows the bar too', async () => {
  const table = await newTable()
  const paid = await newTable()
  await staffOrder(waiterId, paid)
  const bill = await billOf(paid)
  await asStaff(waiterId, `select * from public.staff_record_payment($1, 'cash', 25, 25)`, [bill])

  await waiter.goto(`/waiter/bill/${bill}`)
  await expect(waiter.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
  await customerOrder(table)
  await expect(barText(waiter)).toHaveText(text(table), { timeout: 15_000 })
  await viewButton(waiter).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${table.id}$`))
  await expect(waiter.locator('.wt-total')).toBeVisible()
  await expect(bar(waiter)).toHaveCount(0)
})

test('6. withdrawn: all dishes cancelled, or the bill closed -> gone quietly', async () => {
  const cancelled = await newTable()
  const closed = await newTable()
  await toCards(waiter)
  const first = await customerOrder(cancelled)
  await customerOrder(closed)
  await expect(barText(waiter)).toHaveText(text(cancelled, closed), { timeout: 15_000 })

  await asStaff(managerId, `select public.staff_cancel_order($1, 'ลูกค้าเปลี่ยนใจ')`, [first])
  await expect(barText(waiter)).toHaveText(text(closed), { timeout: 15_000 })
  await expect(card(waiter, cancelled)).not.toHaveClass(/wt-card--new/)

  await asStaff(managerId, `select * from public.staff_record_payment($1, 'cash', 25, 25)`, [await billOf(closed)])
  await expect(bar(waiter)).toHaveCount(0, { timeout: 15_000 })
  await expect(waiter).toHaveTitle(APP_TITLE)
})

test('7. failed or malformed answers change nothing; back online: only what was not acknowledged', async () => {
  const done = await newTable()
  const waiting = await newTable()
  const meanwhile = await newTable()
  await toCards(waiter)
  await customerOrder(done)
  await expect(barText(waiter)).toHaveText(text(done), { timeout: 15_000 })
  await acknowledgeAll(waiter)
  await customerOrder(waiting)
  await expect(barText(waiter)).toHaveText(text(waiting), { timeout: 15_000 })

  const before = await remembered(waiter)
  for (const answer of [
    { status: 500, body: '{}' },
    { status: 200, body: JSON.stringify({ server_now: new Date().toISOString(), orders: [], total: 1 }) },
  ]) {
    await waiter.route(NEW_ORDERS_RPC, (route) => route.fulfill({ ...answer, contentType: 'application/json' }))
    const failed = waiter.waitForResponse(NEW_ORDERS_RPC)
    await nudge(waiter)
    await failed
    await waiter.waitForTimeout(300)
    await expect(barText(waiter)).toHaveText(text(waiting))
    expect(await remembered(waiter)).toEqual(before)
    await waiter.unroute(NEW_ORDERS_RPC)
  }

  await context.setOffline(true)
  await expect(waiter.locator('.wt-banner')).toBeVisible({ timeout: 15_000 })
  await customerOrder(meanwhile)
  await expect(barText(waiter)).toHaveText(text(waiting))
  await context.setOffline(false)
  await expect(barText(waiter)).toHaveText(text(waiting, meanwhile), { timeout: 30_000 })
  await expect(waiter).toHaveTitle('(2) ออเดอร์ใหม่')
  await acknowledgeAll(waiter)
})

test('8. what arrived while the app was closed is announced on return', async () => {
  const table = await newTable()
  await toCards(waiter)
  await waiter.goto('about:blank')
  await customerOrder(table)
  await toCards(waiter)
  await expect(barText(waiter)).toHaveText(text(table), { timeout: 15_000 })
  await expect(card(waiter, table)).toHaveClass(/wt-card--new/)
  await acknowledgeAll(waiter)
})

test('9. the order pages: the bar on menu and cart; "ดู" keeps the cart', async () => {
  const table = await newTable()
  await waiter.goto(`/waiter/table/${table.id}/order`)
  await waiter.locator('a.cm-card-link', { hasText: 'ชาไทย' }).click()
  await waiter.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await expect(waiter.locator('.cm-cartbar-count')).toHaveText('ตะกร้า · 1 ชิ้น')
  const cartKey = `noodle-shop.staff.v1.user.${waiterId}.cart.table.${table.id}`
  const cart = await waiter.evaluate((k) => localStorage.getItem(k), cartKey)
  expect(cart).not.toBeNull()

  const opened = await asStaff<{ j: { order_id: number } }>(
    managerId,
    'select public.waiter_open_takeaway($1, $2::jsonb, $3::uuid) as j',
    ['คุณเอ', JSON.stringify([{ ...tea, options: [], quantity: 1, dining: 'takeaway' }]), randomUUID()],
  )
  const slot = await oneRow<{ id: string; name: string }>(
    `select t.id, t.name from public.orders o join public.bills b on b.id = o.bill_id
       join public.tables t on t.id = b.table_id where o.id = $1`,
    [opened[0].j.order_id],
  )
  const expected = `ออเดอร์ใหม่: ${slot.name} (คุณเอ)`

  await expect(barText(waiter)).toHaveText(expected, { timeout: 15_000 })
  await waiter.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(waiter.locator('.cc-total')).toBeVisible()
  await expect(barText(waiter)).toHaveText(expected)

  await viewButton(waiter).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${slot.id}$`))
  await expect(bar(waiter)).toHaveCount(0)

  await waiter.goto(`/waiter/table/${table.id}/order/cart`)
  await expect(waiter.locator('.cc-total')).toHaveText('25 บาท')
  expect(await waiter.evaluate((k) => localStorage.getItem(k), cartKey)).toBe(cart)
})

test('10. the bar covers neither the total box nor the pay bar, and stays under the sheets', async () => {
  const long = await newTable()
  const other = await newTable()
  for (let i = 0; i < 6; i++) await staffOrder(waiterId, long, lines(2))
  await waiter.goto(`/waiter/table/${long.id}`)
  await expect(waiter.locator('.wt-total')).toBeVisible({ timeout: 30_000 })
  await expect(waiter.locator('.wt-live--on')).toBeVisible()
  await customerOrder(other)
  await expect(barText(waiter)).toHaveText(text(other), { timeout: 15_000 })

  const box = async (selector: string) => (await waiter.locator(selector).boundingBox())!
  for (const y of [0, 100_000]) {
    await waiter.evaluate((to) => window.scrollTo(0, to), y)
    await waiter.waitForTimeout(200)
    const alert = await box('.wa-bar')
    expect(alert.y).toBeGreaterThanOrEqual(0)
    expect((await box('.wt-totalbox')).y).toBeGreaterThanOrEqual(alert.y + alert.height)
    expect(alert.y + alert.height).toBeLessThanOrEqual((await box('.wt-orderbar')).y)
  }

  await waiter.locator('.wt-paybar-go').click()
  const sheet = waiter.getByRole('dialog')
  await expect(sheet).toBeVisible()
  const alert = await box('.wa-bar')
  const covered = await waiter.evaluate(
    ([x, y]) => document.elementFromPoint(x, y)?.closest('.wt-overlay') !== null,
    [alert.x + alert.width / 2, alert.y + alert.height / 2],
  )
  expect(covered).toBe(true)
  await waiter.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)

  // The menu's category chips still work under the bar.
  await waiter.goto(`/waiter/table/${long.id}/order`)
  await expect(barText(waiter)).toHaveText(text(other), { timeout: 15_000 })
  const drinks = waiter.locator('.cm-tab', { hasText: 'เครื่องดื่ม' })
  await drinks.click()
  await waiter.waitForTimeout(1_500)
  await expect(drinks).toHaveAttribute('aria-current', 'true')
  const tabs = await box('.cm-tabs')
  expect(tabs.y).toBeGreaterThanOrEqual((await box('.wa-bar')).height - 1)
  const heading = (await waiter.locator('.cm-section-head', { hasText: 'เครื่องดื่ม' }).boundingBox())!
  expect(heading.y).toBeGreaterThanOrEqual(tabs.y + tabs.height)
  await acknowledgeAll(waiter)
})

test('11. signing out forgets the remembered ids', async () => {
  await toCards(waiter)
  await expect.poll(() => remembered(waiter)).not.toBeNull()
  await waiter.getByRole('button', { name: 'ออกจากระบบ' }).click()
  await expect(waiter).toHaveURL(/\/login$/)
  await expect.poll(() => remembered(waiter)).toBeNull()
})
