// T7.2 (part 3): the waiter orders for a table, in real browsers against the
// LOCAL Supabase stack. Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
// Design: docs/design/waiter-ui.md section 9.
//
// Browser contexts: the waiter (waiter1, 390px) and the kitchen (kitchen1).
// The customer and the manager's other actions go through SQL. Each test
// makes its own tables (switched off in afterAll; rows are never deleted).
//   1. free table -> order through the menu / dish / cart pages -> back on
//      the table page: the new "พนักงานสั่ง" round, " · เปิดบิลใหม่", no
//      orange alert; the kitchen sees it without a reload and no staff
//      name; source = staff, created_by_name = waiter1's; the staff cart
//      and request keys are gone; a takeaway table is not in "โต๊ะว่าง"
//   2. "สั่งเพิ่ม" on a table with a bill: the round lands in the same bill,
//      total = bill_total
//   3. the answer is lost after it reached the database: "ไม่แน่ใจ…", never
//      sent; "ส่งอีกครั้ง" = the same order (one order)
//   4. the answer is lost before the database: "ส่งอีกครั้ง" = one order
//   5. many fast presses: one order
//   6. a dish switched off while in the cart: refused, the line is marked,
//      cannot send; a price changed: the "ราคาปรับ…" alert with the
//      database's total
//   7. Q7: entered from "สั่งเพิ่ม", the bill is cancelled before the send:
//      the strong orange alert (stays, "ปิด" closes it)
//   8. the table is switched off while ordering: "โต๊ะนี้ปิดใช้งานแล้ว…"
//   9. carts never mix: the customer's QR page and the waiter on one phone;
//      waiter1 then manager1 on one phone; two tables
//  10. 1280px: "โต๊ะว่าง" in columns
// Screenshots: out/t72-*.png (out/ is not committed).

/// <reference lib="dom" />

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const KITCHEN1 = 'noodle-shop+kitchen1@example.com'
const MANAGER1 = 'noodle-shop+manager1@example.com'
const OUT = 'out'
const RPC = '**/rest/v1/rpc/waiter_place_order'

const TEXT = {
  send: 'ส่งเข้าครัว',
  resend: 'ส่งอีกครั้ง',
  unsure: 'ไม่แน่ใจว่าส่งถึงครัวหรือยัง',
  unsureHint: 'กด "ส่งอีกครั้ง" ได้ ระบบจะไม่สั่งซ้ำ ถ้าแก้ตะกร้าก่อนส่ง อาจได้ออเดอร์ซ้ำ',
  reopened: 'บิลเดิมของโต๊ะนี้ปิดไปแล้ว ออเดอร์นี้อยู่ในบิลใหม่',
  inactive: 'โต๊ะนี้ปิดใช้งานแล้ว สั่งไม่ได้',
  refusedSoldOut: 'ส่งไม่สำเร็จ มีรายการที่หมดแล้ว',
}

type Ids = { item_id: number; variant_id: number }
type Table = { id: number; token: string; name: string }

let db: pg.Client
let waiterId: string
let managerId: string
let waiterName: string
const madeTables: number[] = []
let waiterContext: BrowserContext
let kitchenContext: BrowserContext
let waiter: Page
let kitchen: Page
let tea: Ids // ชาไทย ราคาเดียว 25
let rice: Ids // ข้าวไก่ตุ๋น ธรรมดา 50
let soup: Ids // เกาเหลาไก่ตุ๋น ธรรมดา 55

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

let tableCount = 0

async function newTable(kind: 'dine_in' | 'takeaway' = 'dine_in', label = 'โต๊ะ'): Promise<Table> {
  const name = `${label} S${++tableCount}${Date.now().toString(36).slice(-3)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, $2, 9300) returning id`,
    [name, kind],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token =
    kind === 'dine_in'
      ? (await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])).token
      : ''
  return { id, token, name }
}

/** The customer's QR order (customer_place_order as anon). */
async function customerOrder(table: Table, lines: unknown[]): Promise<number> {
  await db.query('begin')
  try {
    await db.query('set local role anon')
    const r = await db.query<{ j: { order_id: number } }>('select public.customer_place_order($1, $2::jsonb, $3::uuid) as j', [
      table.token,
      JSON.stringify(lines),
      randomUUID(),
    ])
    await db.query('commit')
    return Number(r.rows[0].j.order_id)
  } catch (e) {
    await db.query('rollback')
    throw e
  }
}

async function orders(tableId: number) {
  const r = await db.query<{ id: string; bill_id: string; source: string; created_by_name: string | null }>(
    `select o.id, o.bill_id, o.source, o.created_by_name
       from public.orders o join public.bills b on b.id = o.bill_id
      where b.table_id = $1 order by o.id`,
    [tableId],
  )
  return r.rows
}

async function openBill(tableId: number): Promise<number> {
  return Number((await oneRow<{ id: string }>(`select id from public.bills where table_id = $1 and status = 'open'`, [tableId])).id)
}

async function billTotal(tableId: number): Promise<number> {
  return Number((await oneRow<{ t: number }>('select public.bill_total($1) as t', [await openBill(tableId)])).t)
}

async function orderTotal(orderId: number): Promise<number> {
  return Number(
    (
      await oneRow<{ t: string }>(
        `select coalesce(sum(p.line_total), 0) as t from public.order_item_prices p
           join public.order_items oi on oi.id = p.order_item_id where oi.order_id = $1`,
        [orderId],
      )
    ).t,
  )
}

/** A cart line in the format of cart-storage.ts (v1). */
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

function staffCartKey(userId: string, tableId: number): string {
  return `noodle-shop.staff.v1.user.${userId}.cart.table.${tableId}`
}

function staffRequestKey(userId: string, tableId: number): string {
  return `noodle-shop.staff.v1.user.${userId}.order-request.table.${tableId}`
}

async function setStorage(page: Page, key: string, lines: unknown[]): Promise<void> {
  await page.evaluate(
    ([k, cart]) => localStorage.setItem(k, JSON.stringify({ v: 1, updatedAt: Date.now(), lines: JSON.parse(cart) })),
    [key, JSON.stringify(lines)],
  )
}

async function getStorage(page: Page, key: string): Promise<string | null> {
  return page.evaluate((k) => localStorage.getItem(k), key)
}

function sendButton(page: Page): Locator {
  return page.locator('.cc-send')
}

/** The waiter's saved cart for `table`, then the order page and "ดูตะกร้า" (history: [.., menu, cart]). */
async function openWaiterCart(page: Page, table: Table, lines: unknown[], userId = waiterId): Promise<void> {
  await setStorage(page, staffCartKey(userId, table.id), lines)
  await page.goto(`/waiter/table/${table.id}/order`)
  await expect(page.locator('.wo-title')).toHaveText(`สั่งอาหาร · ${table.name}`)
  await page.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(page).toHaveURL(new RegExp(`/waiter/table/${table.id}/order/cart$`))
  await expect(page.locator('.cc-total')).toBeVisible()
  await expect(sendButton(page)).toBeEnabled()
}

async function expectBackOnTable(page: Page, table: Table): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`/waiter/table/${table.id}$`))
  await expect(page.locator('.wt-total')).toBeVisible({ timeout: 15_000 })
}

async function shot(page: Page, name: string, width = 390): Promise<void> {
  const h = await page.evaluate(() => document.documentElement.scrollHeight)
  const height = width === 390 ? 844 : 900
  await page.setViewportSize({ width, height: Math.max(height, h) })
  await page.waitForTimeout(250)
  await page.screenshot({ path: `${OUT}/${name}` })
  await page.setViewportSize({ width, height })
}

async function shotView(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(250)
  await page.screenshot({ path: `${OUT}/${name}` })
}

async function newPhone(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
}

async function logIn(page: Page, email: string, home: RegExp): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(email)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(home)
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
  waiterName = (await oneRow<{ n: string }>('select display_name as n from public.staff where user_id = $1', [waiterId])).n
  tea = await variant('ชาไทย', 'ราคาเดียว')
  rice = await variant('ข้าวไก่ตุ๋น', 'ธรรมดา')
  soup = await variant('เกาเหลาไก่ตุ๋น', 'ธรรมดา')
  mkdirSync(OUT, { recursive: true })

  waiterContext = await newPhone(browser)
  kitchenContext = await newPhone(browser)
  waiter = await waiterContext.newPage()
  kitchen = await kitchenContext.newPage()
  await logIn(waiter, WAITER1, /\/waiter$/)
  await logIn(kitchen, KITCHEN1, /\/kitchen$/)
  await kitchen.getByRole('button', { name: 'เริ่มรับออเดอร์' }).click()
  await expect(kitchen.locator('.kb-live--on')).toBeVisible({ timeout: 30_000 })
})

test.afterAll(async () => {
  await waiterContext?.close()
  await kitchenContext?.close()
  if (!db) return
  if (madeTables.length > 0) {
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. a free table: order through menu / dish / cart; the table page, the kitchen and the database', async () => {
  const free = await newTable()
  const home = await newTable('takeaway', 'ห่อกลับ')

  await waiter.goto('/waiter')
  await expect(waiter.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
  const go = waiter.locator(`a[aria-label="สั่งอาหาร ${free.name}"]`)
  await expect(go).toBeVisible()
  await expect(waiter.locator('.wt-subheading')).toHaveText(/^โต๊ะว่าง \(\d+\)$/)
  // Q4ก: a takeaway table is not in "โต๊ะว่าง"; T7.1: no link named after a free table.
  await expect(waiter.locator(`a[aria-label="สั่งอาหาร ${home.name}"]`)).toHaveCount(0)
  await expect(waiter.locator(`a[aria-label="${free.name}"]`)).toHaveCount(0)
  await go.scrollIntoViewIfNeeded()
  await shotView(waiter, 't72-390-tables-empty.png')

  await go.click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${free.id}/order$`))
  await expect(waiter.locator('.wo-title')).toHaveText(`สั่งอาหาร · ${free.name}`)
  await expect(waiter.locator('.wo-back')).toHaveText(`‹ ${free.name}`)
  await expect(waiter.locator('.wo-back')).toHaveAttribute('href', `/waiter/table/${free.id}`)
  // 9.3: no logo, no "คุณนั่ง", no "ดูบิล".
  await expect(waiter.locator('.cm-logo')).toHaveCount(0)
  await expect(waiter.locator('.cm-bill-link')).toHaveCount(0)
  await expect(waiter.getByText('คุณนั่ง')).toHaveCount(0)
  await shotView(waiter, 't72-390-menu.png')

  // The customer's dish page: ชาไทย (no required choice), add.
  await waiter.locator('a.cm-card-link', { hasText: 'ชาไทย' }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${free.id}/order/item/${tea.item_id}$`))
  await waiter.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${free.id}/order$`))
  await expect(waiter.locator('.cm-cartbar-count')).toHaveText('ตะกร้า · 1 ชิ้น')
  // Saved under the waiter's own key, never the customer's.
  expect(await getStorage(waiter, staffCartKey(waiterId, free.id))).not.toBeNull()
  expect(await getStorage(waiter, `noodle-shop.cart.v1.table.${free.id}`)).toBeNull()

  await waiter.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(waiter.locator('.cc-total')).toHaveText('25 บาท')
  await expect(sendButton(waiter)).toHaveText(TEXT.send)
  await shotView(waiter, 't72-390-cart.png')
  await sendButton(waiter).click()

  await expectBackOnTable(waiter, free)
  await expect(waiter.locator('.wt-toast')).toHaveText('ส่งเข้าครัวแล้ว (1 ชิ้น) · เปิดบิลใหม่')
  await expect(waiter.locator('.wt-alert')).toHaveCount(0)
  await expect(waiter.locator('.wt-round-title')).toHaveText([/^รอบที่ 1 · สั่ง \d\d:\d\d · พนักงานสั่ง · เด็กเสิร์ฟ 1$/])
  await expect(waiter.locator('.wt-total')).toHaveText(`ยอดรวม ${await billTotal(free.id)} บาท`)
  await shotView(waiter, 't72-390-sent.png')
  // The bar goes after 4 s.
  await expect(waiter.locator('.wt-toast')).toHaveCount(0, { timeout: 8_000 })

  // "back" does not show the sent cart.
  await waiter.goBack()
  await expect(waiter).not.toHaveURL(/\/cart$/)

  const rows = await orders(free.id)
  expect(rows).toHaveLength(1)
  expect(rows[0].source).toBe('staff')
  expect(rows[0].created_by_name).toBe(waiterName)
  expect(await getStorage(waiter, staffCartKey(waiterId, free.id))).toBeNull()
  expect(await getStorage(waiter, staffRequestKey(waiterId, free.id))).toBeNull()

  // The kitchen sees it without a reload, and no staff name.
  const card = kitchen.locator(`article[aria-label="${free.name}"]`)
  await expect(card).toBeVisible({ timeout: 15_000 })
  await expect(card.locator('.kb-dish-name')).toHaveText(['ชาไทย'])
  await expect(kitchen.getByText(waiterName)).toHaveCount(0)
})

test('2. "สั่งเพิ่ม" on a table with a bill: the new round is in the same bill', async () => {
  const table = await newTable()
  await customerOrder(table, [{ ...rice, options: [], quantity: 1 }])
  const bill = await openBill(table.id)

  await waiter.goto(`/waiter/table/${table.id}`)
  await expect(waiter.locator('.wt-total')).toBeVisible({ timeout: 30_000 })
  const more = waiter.locator('.wt-orderbar-go')
  await expect(more).toHaveText('สั่งเพิ่ม')
  await shotView(waiter, 't72-390-table-ordermore.png')

  await setStorage(waiter, staffCartKey(waiterId, table.id), [cartLine('a', soup, 2, 'เกาเหลาไก่ตุ๋น', 'ธรรมดา')])
  await more.click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${table.id}/order$`))
  await waiter.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(waiter.locator('.cc-total')).toHaveText('110 บาท')
  await sendButton(waiter).click()

  await expectBackOnTable(waiter, table)
  await expect(waiter.locator('.wt-toast')).toHaveText('ส่งเข้าครัวแล้ว (2 ชิ้น)')
  await expect(waiter.locator('.wt-alert')).toHaveCount(0)
  await expect(waiter.locator('.wt-round-title')).toHaveText([/ลูกค้าสั่ง$/, /พนักงานสั่ง · เด็กเสิร์ฟ 1$/])
  const rows = await orders(table.id)
  expect(rows.map((r) => Number(r.bill_id))).toEqual([bill, bill])
  await expect(waiter.locator('.wt-total')).toHaveText(`ยอดรวม ${await billTotal(table.id)} บาท`)
})

test('3. the answer is lost after it reached the database: unsure, then "ส่งอีกครั้ง" = one order', async () => {
  const table = await newTable()
  await openWaiterCart(waiter, table, [cartLine('a', tea, 1, 'ชาไทย', null)])
  const bodies: string[] = []
  await waiter.route(RPC, async (route) => {
    bodies.push(route.request().postData() ?? '')
    await route.fetch() // reaches the database
    await route.abort() // the answer never comes back
  })
  await sendButton(waiter).click()
  const msg = waiter.locator('.wo-send-msg--unsure')
  await expect(msg).toContainText(TEXT.unsure)
  await expect(msg).toContainText(TEXT.unsureHint)
  await expect(sendButton(waiter)).toHaveText(TEXT.resend)
  await expect(waiter).toHaveURL(/\/order\/cart$/)
  await expect(waiter.getByText('ส่งเข้าครัวแล้ว')).toHaveCount(0)
  expect(await orders(table.id)).toHaveLength(1)
  await shotView(waiter, 't72-390-unsure.png')

  await waiter.unroute(RPC)
  await waiter.route(RPC, async (route) => {
    bodies.push(route.request().postData() ?? '')
    await route.continue()
  })
  await sendButton(waiter).click()
  await expectBackOnTable(waiter, table)
  await waiter.unroute(RPC)
  expect(await orders(table.id)).toHaveLength(1)
  const ids = bodies.map((b) => (JSON.parse(b) as { p_request_id: string }).p_request_id)
  expect(ids).toHaveLength(2)
  expect(ids[1]).toBe(ids[0])
})

test('4. the answer is lost before the database: "ส่งอีกครั้ง" = one order', async () => {
  const table = await newTable()
  await openWaiterCart(waiter, table, [cartLine('a', tea, 1, 'ชาไทย', null)])
  await waiter.route(RPC, (route) => route.abort())
  await sendButton(waiter).click()
  await expect(waiter.locator('.wo-send-msg--unsure')).toContainText(TEXT.unsure)
  expect(await orders(table.id)).toHaveLength(0)
  await waiter.unroute(RPC)
  await sendButton(waiter).click()
  await expectBackOnTable(waiter, table)
  expect(await orders(table.id)).toHaveLength(1)
})

test('5. many fast presses: one order', async () => {
  const table = await newTable()
  await openWaiterCart(waiter, table, [cartLine('a', rice, 1, 'ข้าวไก่ตุ๋น', 'ธรรมดา')])
  let calls = 0
  await waiter.route(RPC, async (route) => {
    calls++
    await route.continue()
  })
  await sendButton(waiter).evaluate((b: HTMLButtonElement) => {
    b.click()
    b.click()
    b.click()
  })
  await expectBackOnTable(waiter, table)
  await waiter.unroute(RPC)
  expect(calls).toBe(1)
  expect(await orders(table.id)).toHaveLength(1)
})

test('6. switched off in the cart: refused, marked, cannot send; a price change: the "ราคาปรับ" alert', async () => {
  const table = await newTable()
  await openWaiterCart(waiter, table, [cartLine('a', rice, 1, 'ข้าวไก่ตุ๋น', 'ธรรมดา'), cartLine('b', tea, 1, 'ชาไทย', null)])
  try {
    await db.query('update public.menu_items set is_available = false where id = $1', [tea.item_id])
    await sendButton(waiter).click()
    await expect(waiter.getByRole('alert').filter({ hasText: TEXT.refusedSoldOut })).toBeVisible()
    const teaLine = waiter.locator('.cc-line').filter({ hasText: 'ชาไทย' })
    await expect(teaLine).toHaveAttribute('data-refused', 'true')
    await expect(sendButton(waiter)).toBeDisabled()
    expect(await orders(table.id)).toHaveLength(0)
  } finally {
    await db.query('update public.menu_items set is_available = true where id = $1', [tea.item_id])
  }

  const other = await newTable()
  await openWaiterCart(waiter, other, [cartLine('a', tea, 2, 'ชาไทย', null)])
  await expect(waiter.locator('.cc-total')).toHaveText('50 บาท')
  try {
    await db.query('update public.menu_variants set price = 30 where id = $1', [tea.variant_id])
    await sendButton(waiter).click()
    await expectBackOnTable(waiter, other)
    const [order] = await orders(other.id)
    const total = await orderTotal(Number(order.id))
    expect(total).toBe(60) // the database's figure (30 × 2)
    const alert = waiter.locator('.wt-alert').filter({ hasText: 'ราคาปรับตามเมนูล่าสุด' })
    await expect(alert).toHaveText(new RegExp(`^ราคาปรับตามเมนูล่าสุด ยอดรอบนี้ ${total} บาท`))
    await alert.getByRole('button', { name: 'ปิด' }).click()
    await expect(alert).toHaveCount(0)
  } finally {
    await db.query('update public.menu_variants set price = 25 where id = $1', [tea.variant_id])
  }
})

test('7. Q7: entered from "สั่งเพิ่ม", the bill is cancelled before the send -> the strong orange alert', async () => {
  const table = await newTable()
  await customerOrder(table, [{ ...tea, options: [], quantity: 1 }])
  const oldBill = await openBill(table.id)
  await waiter.goto(`/waiter/table/${table.id}`)
  await expect(waiter.locator('.wt-orderbar-go')).toBeVisible({ timeout: 30_000 })
  await setStorage(waiter, staffCartKey(waiterId, table.id), [cartLine('a', rice, 1, 'ข้าวไก่ตุ๋น', 'ธรรมดา')])
  await waiter.locator('.wt-orderbar-go').click()
  await waiter.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(sendButton(waiter)).toBeEnabled()

  await db.query(`select public.cancel_bill($1, 'e2e: closed while ordering', $2::uuid)`, [oldBill, managerId])
  await sendButton(waiter).click()

  await expectBackOnTable(waiter, table)
  const alert = waiter.locator('.wt-alert--strong')
  await expect(alert).toHaveText(new RegExp(`^${TEXT.reopened}`))
  await expect(alert).toHaveAttribute('role', 'alert')
  await expect(waiter.locator('.wt-toast')).toHaveText('ส่งเข้าครัวแล้ว (1 ชิ้น)')
  expect(await openBill(table.id)).not.toBe(oldBill)
  await shotView(waiter, 't72-390-bill-reopened.png')
  // It stays (not a 4 s bar) until "ปิด".
  await waiter.waitForTimeout(5_000)
  await expect(alert).toBeVisible()
  await alert.getByRole('button', { name: 'ปิด' }).click()
  await expect(waiter.locator('.wt-alert--strong')).toHaveCount(0)
})

test('8. the table is switched off while ordering: "โต๊ะนี้ปิดใช้งานแล้ว สั่งไม่ได้"', async () => {
  const table = await newTable()
  await openWaiterCart(waiter, table, [cartLine('a', tea, 1, 'ชาไทย', null)])
  await db.query('update public.tables set is_active = false where id = $1', [table.id])
  await sendButton(waiter).click()
  const msg = waiter.getByRole('alert').filter({ hasText: TEXT.inactive })
  await expect(msg).toBeVisible()
  await expect(msg.getByRole('link', { name: 'กลับไปหน้าทุกโต๊ะ' })).toHaveAttribute('href', '/waiter')
  await expect(waiter.locator('.cc-line')).toHaveCount(1)
  expect(await orders(table.id)).toHaveLength(0)
})

test('9. carts never mix: customer and waiter on one phone; waiter1 then manager1; two tables', async ({ browser }) => {
  const t1 = await newTable()
  const t2 = await newTable()

  // The customer's QR page of t1 in the waiter's own browser.
  await waiter.goto(`/t/${t1.token}`)
  await expect(waiter.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
  await setStorage(waiter, `noodle-shop.cart.v1.table.${t1.id}`, [cartLine('c', rice, 3, 'ข้าวไก่ตุ๋น', 'ธรรมดา')])
  await setStorage(waiter, staffCartKey(waiterId, t1.id), [cartLine('w', tea, 1, 'ชาไทย', null)])
  await waiter.goto(`/waiter/table/${t1.id}/order`)
  await expect(waiter.locator('.cm-cartbar-count')).toHaveText('ตะกร้า · 1 ชิ้น')
  await waiter.goto(`/t/${t1.token}`)
  await expect(waiter.locator('.cm-cartbar-count')).toHaveText('ตะกร้า · 3 ชิ้น')

  // Another table of the same waiter: its own (empty) cart.
  await waiter.goto(`/waiter/table/${t2.id}/order`)
  await expect(waiter.locator('.wo-title')).toHaveText(`สั่งอาหาร · ${t2.name}`)
  await expect(waiter.locator('.cm-cartbar')).toHaveCount(0)

  // waiter1, then manager1, on one phone.
  const phone = await newPhone(browser)
  const page = await phone.newPage()
  try {
    await logIn(page, WAITER1, /\/waiter$/)
    await setStorage(page, staffCartKey(waiterId, t2.id), [cartLine('w', soup, 1, 'เกาเหลาไก่ตุ๋น', 'ธรรมดา')])
    await page.goto(`/waiter/table/${t2.id}/order`)
    await expect(page.locator('.cm-cartbar-count')).toHaveText('ตะกร้า · 1 ชิ้น')
    await page.goto('/waiter')
    await page.getByRole('button', { name: 'ออกจากระบบ' }).click()
    await expect(page).toHaveURL(/\/login$/)
    await logIn(page, MANAGER1, /\/manager$/)
    await page.goto(`/waiter/table/${t2.id}/order`)
    await expect(page.locator('.wo-title')).toHaveText(`สั่งอาหาร · ${t2.name}`)
    await expect(page.locator('.cm-cartbar')).toHaveCount(0)
    // Signing out does not delete the waiter's cart (it expires by itself).
    expect(await getStorage(page, staffCartKey(waiterId, t2.id))).not.toBeNull()
  } finally {
    await phone.close()
  }
})

test('10. 1280px: "โต๊ะว่าง" in columns', async () => {
  await newTable()
  await waiter.setViewportSize({ width: 1280, height: 900 })
  try {
    await waiter.goto('/waiter')
    await expect(waiter.locator('.wt-free-btn').first()).toBeVisible({ timeout: 30_000 })
    const boxes = await waiter.locator('.wt-free-btn').evaluateAll((els) =>
      els.slice(0, 2).map((e) => e.getBoundingClientRect().top),
    )
    if (boxes.length === 2) expect(boxes[0]).toBe(boxes[1])
    await shot(waiter, 't72-1280-tables-empty.png', 1280)
  } finally {
    await waiter.setViewportSize({ width: 390, height: 844 })
  }
})
