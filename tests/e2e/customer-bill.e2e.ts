// T5.6: the customer's bill ("ดูบิล", /t/:token/bill) in a real browser
// (390px) against the LOCAL Supabase stack. Run: npm run test:e2e
// (local only, not in CI). Before: npm run db:reset && npm run dev:users
//
// As customer-send-order.e2e.ts: every test makes its own dine-in table
// through a direct Postgres connection (SUPABASE_DB_URL), its token comes
// from the T5.1 trigger, tables are switched off in afterAll. Staff actions
// (a cancelled dish, a second round) are done in SQL with the internal
// functions, as the staff screens do not exist yet. Money: the total on
// screen is compared with bill_total read from the database; SPEC 6.3 and
// 6.5 literals (ข้าวไก่ตุ๋นพิเศษ 65, ชาไทย 25) are the only other numbers.
// Screenshots (390px): out/t56-390-*.png (out/ is not committed).

// The callbacks of page.evaluate run in the browser.
/// <reference lib="dom" />

import { expect, test, type Locator, type Page } from '@playwright/test'
import pg from 'pg'

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const BILL_RPC = '**/rest/v1/rpc/customer_get_bill'
const OUT = 'out'

const TEXT = {
  failed: 'โหลดบิลไม่สำเร็จ แตะเพื่อลองใหม่',
  stale: 'ข้อมูลนี้อาจไม่ใช่ล่าสุด',
  empty: 'ยังไม่มีรายการที่สั่ง',
  invalid: 'QR นี้ใช้ไม่ได้ กรุณาเรียกพนักงาน',
  cancelled: 'ยกเลิกแล้ว',
  pay: 'ชำระเงินกับพนักงานเมื่อทานเสร็จ',
}

type Ids = { item_id: number; variant_id: number }
type Table = { id: number; token: string }

let db: pg.Client
const madeTables: number[] = []
let tea: Ids
let rice: Ids
let waiter: string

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

async function newTable(): Promise<Table> {
  const name = `E2E ${++tableCount}-${Date.now().toString(36).slice(-4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token }
}

/** What the database says the open bill of the table is worth. */
async function billTotal(tableId: number): Promise<number> {
  const row = await oneRow<{ total: number }>(
    `select public.bill_total(b.id) as total from public.bills b where b.table_id = $1 and b.status = 'open'`,
    [tableId],
  )
  return Number(row.total)
}

/** Staff cancels the dish (internal function, as the staff wrapper does). */
async function cancelDish(tableId: number, itemName: string): Promise<void> {
  const dish = await oneRow<{ id: string }>(
    `select oi.id from public.order_items oi
       join public.orders o on o.id = oi.order_id join public.bills b on b.id = o.bill_id
      where b.table_id = $1 and b.status = 'open' and oi.item_name = $2 and oi.status = 'active'
      order by oi.id limit 1`,
    [tableId, itemName],
  )
  await db.query('select public.cancel_order_item($1, $2, $3)', [Number(dish.id), 'ลูกค้าเปลี่ยนใจ', waiter])
}

/** A second round, as a waiter's order would be (internal place_order). */
async function staffRound(tableId: number, ids: Ids, quantity: number): Promise<void> {
  const lines = [{ item_id: ids.item_id, variant_id: ids.variant_id, options: [], quantity }]
  await db.query('select public.place_order($1, $2::jsonb, $3)', [tableId, JSON.stringify(lines), waiter])
}

function line(key: string, ids: Ids, quantity: number, itemName: string, variantName: string | null) {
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

function cartKey(tableId: number): string {
  return `noodle-shop.cart.v1.table.${tableId}`
}

/** Menu with the cart saved on the phone. */
async function openMenuWithCart(page: Page, table: Table, lines: unknown[]): Promise<void> {
  await page.goto(`/t/${table.token}`)
  await expect(page.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
  await page.evaluate(
    ([key, cart]) => localStorage.setItem(key, JSON.stringify({ v: 1, updatedAt: Date.now(), lines: JSON.parse(cart) })),
    [cartKey(table.id), JSON.stringify(lines)] as const,
  )
  await page.reload()
  await expect(page.getByRole('link', { name: 'ดูตะกร้า' })).toBeVisible()
}

/** Cart -> "ส่งออเดอร์" -> "ส่งออเดอร์แล้ว". */
async function sendCart(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(page.getByRole('heading', { name: 'ตะกร้า' })).toBeVisible()
  await expect(page.locator('.cc-send')).toBeEnabled()
  await page.locator('.cc-send').click()
  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
}

async function shot(page: Page, name: string): Promise<void> {
  const h = await page.evaluate(() => document.documentElement.scrollHeight)
  await page.setViewportSize({ width: 390, height: Math.max(844, h) })
  await page.waitForTimeout(150)
  await page.screenshot({ path: `${OUT}/${name}` })
  await page.setViewportSize({ width: 390, height: 844 })
}

async function noHorizontalScroll(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
}

async function expectTouchTarget(locator: Locator): Promise<void> {
  const box = await locator.boundingBox()
  expect(box).not.toBeNull()
  expect(box!.height).toBeGreaterThanOrEqual(44)
  expect(box!.width).toBeGreaterThanOrEqual(44)
}

function totalBar(page: Page): Locator {
  return page.locator('.cb-total-value')
}

test.beforeAll(async () => {
  if (!dbUrl) throw new Error('Missing in .env: SUPABASE_DB_URL (see .env.example)')
  if (!isLocal(dbUrl)) throw new Error('Refusing to run: SUPABASE_DB_URL is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  tea = await variant('ชาไทย', 'ราคาเดียว')
  rice = await variant('ข้าวไก่ตุ๋น', 'พิเศษ')
  waiter = (await oneRow<{ user_id: string }>(`select user_id from public.staff where role = 'waiter' and active order by user_id limit 1`, [])).user_id
})

test.afterAll(async () => {
  if (!db) return
  if (madeTables.length > 0) {
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. send an order, "ดูบิล" shows round 1; a dish cancelled by staff shows struck after "อัปเดต" and the total drops', async ({ page }) => {
  const table = await newTable()
  await openMenuWithCart(page, table, [line('a', rice, 1, 'ข้าวไก่ตุ๋น', 'พิเศษ'), line('b', tea, 2, 'ชาไทย', null)])

  // "ดูบิล" on the menu, next to the title: clear of the cart bar below.
  const menuBill = page.getByRole('link', { name: 'ดูบิล' })
  await expect(menuBill).toBeVisible()
  await expectTouchTarget(menuBill)
  await shot(page, 't56-390-menu-bill-button.png')
  const cartBar = await page.locator('.cm-cartbar').boundingBox()
  const billBox = await menuBill.boundingBox()
  expect(billBox!.y + billBox!.height).toBeLessThan(cartBar!.y)

  await sendCart(page)

  // On the sent page, a secondary button under "สั่งเพิ่ม".
  const more = page.getByRole('button', { name: 'สั่งเพิ่ม' })
  const sentBill = page.getByRole('link', { name: 'ดูบิล' })
  await expect(sentBill).toBeVisible()
  await expectTouchTarget(sentBill)
  const moreBox = await more.boundingBox()
  const sentBox = await sentBill.boundingBox()
  expect(sentBox!.y).toBeGreaterThan(moreBox!.y + moreBox!.height - 1)
  await shot(page, 't56-390-sent-bill-button.png')

  await sentBill.click()
  await expect(page.getByRole('heading', { name: /^บิล/ })).toBeVisible()
  await expect(page.getByRole('heading', { name: /รอบที่ 1 · \d\d:\d\d/ })).toBeVisible()
  await expect(page.locator('.cb-row')).toHaveCount(2)
  await expect(page.getByText(/อัปเดตล่าสุด \d\d:\d\d/)).toBeVisible()
  await expect(page.getByText(TEXT.pay)).toBeVisible()
  await expectTouchTarget(page.getByRole('button', { name: 'อัปเดต' }))

  // Every figure is the database's.
  const before = await billTotal(table.id)
  await expect(totalBar(page)).toHaveText(`${before} บาท`)
  await expect(page.locator('.cb-row .cs-price').first()).toHaveText('65 บาท') // SPEC 6.3

  // Staff cancels the tea; nothing changes until "อัปเดต" (no realtime yet).
  await cancelDish(table.id, 'ชาไทย')
  await expect(totalBar(page)).toHaveText(`${before} บาท`)
  await page.getByRole('button', { name: 'อัปเดต' }).click()

  const after = await billTotal(table.id)
  expect(after).toBeLessThan(before)
  await expect(totalBar(page)).toHaveText(`${after} บาท`)
  const teaRow = page.locator('.cb-row', { hasText: 'ชาไทย' })
  await expect(teaRow).toHaveAttribute('data-cancelled', 'true')
  await expect(teaRow.getByText(TEXT.cancelled)).toBeVisible()
  await expect(teaRow.locator('.cs-item')).toHaveCSS('text-decoration-line', 'line-through')
  await expect(teaRow.locator('.cs-price')).toHaveCSS('text-decoration-line', 'line-through')
  await expect(teaRow.locator('.cs-price')).toHaveText('50 บาท') // the price is still shown (SPEC 6.5: 25 x 2)
  await expect(page.locator('.cb-row').first()).not.toHaveAttribute('data-cancelled', 'true')
  expect(await noHorizontalScroll(page)).toBe(true)

  // A second round (a waiter's order), then update: two cards.
  await staffRound(table.id, tea, 1)
  await page.getByRole('button', { name: 'อัปเดต' }).click()
  await expect(page.getByRole('heading', { name: /รอบที่ 2 · \d\d:\d\d/ })).toBeVisible()
  await expect(totalBar(page)).toHaveText(`${await billTotal(table.id)} บาท`)
  await shot(page, 't56-390-bill-two-rounds.png')

  // Back goes to the menu.
  await page.getByRole('button', { name: 'กลับไปหน้าเมนู' }).click()
  await expect(page.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
})

test('2. the menu button opens the bill, back returns to the menu', async ({ page }) => {
  const table = await newTable()
  await page.goto(`/t/${table.token}`)
  await page.getByRole('link', { name: 'ดูบิล' }).click()
  await expect(page.getByText(TEXT.empty)).toBeVisible()
  await page.getByRole('button', { name: 'กลับไปหน้าเมนู' }).click()
  await expect(page.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
})

test('3. no bill yet: "ยังไม่มีรายการที่สั่ง" and a button to the menu', async ({ page }) => {
  const table = await newTable()
  await page.goto(`/t/${table.token}/bill`)
  await expect(page.getByText(TEXT.empty)).toBeVisible()
  await expect(page.locator('.cb-total-value')).toHaveCount(0)
  await shot(page, 't56-390-bill-empty.png')
  await page.getByRole('button', { name: 'ไปเลือกเมนู' }).click()
  await expect(page.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
})

test('4. a failed first load: "โหลดบิลไม่สำเร็จ แตะเพื่อลองใหม่", no figure; tapping tries again', async ({ page }) => {
  const table = await newTable()
  await page.route(BILL_RPC, (route) => route.abort())
  await page.goto(`/t/${table.token}/bill`)
  const retry = page.getByRole('button', { name: TEXT.failed })
  await expect(retry).toBeVisible()
  await expectTouchTarget(retry)
  await expect(page.locator('.cb-total-value')).toHaveCount(0)
  await shot(page, 't56-390-bill-failed.png')

  await page.unroute(BILL_RPC)
  await retry.click()
  await expect(page.getByText(TEXT.empty)).toBeVisible()
})

test('5. an update that fails keeps the old bill under "ข้อมูลนี้อาจไม่ใช่ล่าสุด"; a good update clears it', async ({ page }) => {
  const table = await newTable()
  await openMenuWithCart(page, table, [line('a', rice, 1, 'ข้าวไก่ตุ๋น', 'พิเศษ')])
  await sendCart(page)
  await page.getByRole('link', { name: 'ดูบิล' }).click()
  const total = await billTotal(table.id)
  await expect(totalBar(page)).toHaveText(`${total} บาท`)
  const updated = await page.locator('.cb-updated').textContent()

  await page.route(BILL_RPC, (route) => route.abort())
  await page.getByRole('button', { name: 'อัปเดต' }).click()
  const warning = page.getByRole('alert').filter({ hasText: TEXT.stale })
  await expect(warning).toBeVisible()
  // The old bill and its old "updated" time are still there, not renewed.
  await expect(totalBar(page)).toHaveText(`${total} บาท`)
  await expect(page.locator('.cb-updated')).toHaveText(updated ?? '')
  await shot(page, 't56-390-bill-stale.png')

  await page.unroute(BILL_RPC)
  await page.getByRole('button', { name: 'อัปเดต' }).click()
  await expect(warning).toHaveCount(0)
})

test('6. a wrong token on the bill page: the same message as the menu', async ({ page }) => {
  await page.goto(`/t/${'0'.repeat(32)}/bill`)
  await expect(page.getByText(TEXT.invalid)).toBeVisible()
})
