// T7.5 (part 2): taking cash on the waiter's table page, in real browsers
// against the LOCAL Supabase stack. Design: docs/design/waiter-ui.md 12.
// Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
// Browser contexts (390px): the waiter (waiter1), the manager (manager1,
// also the "other device" on /waiter), the kitchen (kitchen1) and a
// customer (no login, the QR pages). Orders are placed as waiter1 through
// staff_place_order (SQL, logged in), except the customer's QR order in 4.
//   1. exact ("พอดี") -> change 0 -> the paid bill page; the card leaves
//      /waiter on another device without a reload (the bills signal)
//   2. 500 on 205 -> change 295 before confirming = change_given after
//   3. less than the total -> "ยังขาด", confirm disabled, nothing written
//   4. the customer orders more (QR) while the sheet is open -> confirm ->
//      bill_total_changed, the new change, no payment until confirmed again
//   5. waiter1 and manager1 confirm the same bill at once -> one payment;
//      the other device is "unsure", then "ตรวจสอบ" -> paid by the other
//   6. the answer is lost after it reached the database -> unsure ->
//      "ตรวจสอบ" -> the paid bill page, one payment
//   7. the answer is lost before it reached the database -> unsure ->
//      "ตรวจสอบ" -> "ยังไม่ได้รับเงิน" -> confirm again -> one payment
//   8. offline on the table page -> the pay button is disabled
//   9. a 0-baht bill (every dish cancelled) -> what the database allows
//  10. a takeaway paid -> the slot is free again on /waiter without a reload
//  11. the kitchen shows no money
// Money values are literals from SPEC.md 6 (never computed here):
//   กะเพรา หมูสับ 60, ชาไทย 25; 3 กะเพรา + ชาไทย = 205; + ชาไทย = 230;
//   500 on 205 -> 295; 500 on 230 -> 270; 100 on 205 -> short 105.
// Screenshots for review: out/t75-*.png (out/ is not committed).

/// <reference lib="dom" />

import { mkdirSync } from 'node:fs'
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const MANAGER1 = 'noodle-shop+manager1@example.com'
const KITCHEN1 = 'noodle-shop+kitchen1@example.com'
const OUT = 'out'
const PAY_RPC = '**/rest/v1/rpc/staff_record_payment'
// The card must leave /waiter through the signal, well before the 30 s poll.
const SIGNAL_MS = 12_000

type Ids = { item_id: number; variant_id: number }
type Table = { id: number; token: string; name: string }
type Payment = { amount_due: number; cash_received: number; change_given: number; received_by_name: string; clock: string }

let db: pg.Client
let waiterId: string
let managerId: string
const madeTables: number[] = []
let waiterContext: BrowserContext
let managerContext: BrowserContext
let kitchenContext: BrowserContext
let customerContext: BrowserContext
let waiter: Page
let manager: Page
let kitchen: Page
let tea: Ids
let kaprao: Ids
const paidOrders: number[] = []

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

async function newTable(kind: 'dine_in' | 'takeaway' = 'dine_in'): Promise<Table> {
  const name = `${kind === 'takeaway' ? 'ห่อกลับ C' : 'โต๊ะ C'}${Date.now().toString(36).slice(-4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, $2, 9500) returning id`,
    [name, kind],
  )
  const id = Number(table.id)
  madeTables.push(id)
  // a takeaway slot has no QR token
  const token =
    kind === 'takeaway'
      ? ''
      : (await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])).token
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

function line(ids: Ids, quantity = 1) {
  return { ...ids, options: [], quantity }
}

/** waiter1 orders (staff_place_order): the order id. */
async function staffOrder(table: Table, lines: unknown[]): Promise<number> {
  const rows = await asStaff<{ order_id: string }>(waiterId, 'select order_id from public.staff_place_order($1, $2::jsonb)', [
    table.id,
    JSON.stringify(lines),
  ])
  return Number(rows[0].order_id)
}

/** A table with 3 กะเพรา หมูสับ + ชาไทย = 205. */
async function table205(): Promise<{ table: Table; bill: number; order: number }> {
  const table = await newTable()
  const order = await staffOrder(table, [line(kaprao, 3), line(tea)])
  return { table, bill: await billOf(table), order }
}

async function billOf(table: Table): Promise<number> {
  return Number((await oneRow<{ id: string }>(`select id from public.bills where table_id = $1 and status = 'open'`, [table.id])).id)
}

async function payments(bill: number): Promise<Payment[]> {
  const r = await db.query<Payment>(
    `select amount_due, cash_received, change_given, received_by_name,
            to_char(received_at at time zone 'Asia/Bangkok', 'HH24:MI') as clock
       from public.payments where bill_id = $1 order by id`,
    [bill],
  )
  return r.rows
}

async function billStatus(bill: number): Promise<string> {
  return (await oneRow<{ status: string }>('select status from public.bills where id = $1', [bill])).status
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

async function openTable(page: Page, table: Table): Promise<void> {
  await page.goto(`/waiter/table/${table.id}`)
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('.wt-total')).toBeVisible()
}

async function gotoTables(page: Page): Promise<void> {
  await page.goto('/waiter')
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
}

function payButton(page: Page): Locator {
  return page.locator('.wt-paybar-go')
}
function sheet(page: Page): Locator {
  return page.getByRole('dialog')
}
function cashBox(page: Page): Locator {
  return page.locator('#wt-cash-input')
}
function confirmButton(page: Page): Locator {
  return sheet(page).getByRole('button', { name: /^(ยืนยันรับเงิน|กำลังบันทึก)/ })
}
function changeValue(page: Page): Locator {
  return page.locator('.wt-cash .wt-change-value')
}

/** Opens the cash sheet from the table page and waits for "ยอดที่ต้องรับ". */
async function openSheet(page: Page, total: number): Promise<void> {
  await expect(payButton(page)).toHaveText(`เก็บเงิน ${total} บาท`)
  await expect(payButton(page)).toBeEnabled()
  await payButton(page).click()
  // T7.6 (13.4): the pay button opens the method step first
  await sheet(page).getByRole('button', { name: 'เงินสด', exact: true }).click()
  await expect(sheet(page)).toBeVisible()
  await expect(page.locator('.wt-cash-due-value')).toHaveText(`${total} บาท`)
}

async function shot(page: Page, name: string, width = 390): Promise<void> {
  if (width !== 390) await page.setViewportSize({ width, height: 900 })
  await page.waitForTimeout(250)
  await page.screenshot({ path: `${OUT}/${name}` })
  if (width !== 390) await page.setViewportSize({ width: 390, height: 844 })
}

/** The "ห่อกลับ · ว่าง n จาก m" heading as the database answers it (as waiter-takeaway.e2e.ts). */
async function takeawayHeading(): Promise<string> {
  const r = await oneRow<{ total: string; free: string }>(
    `select count(*) filter (where t.is_active or b.id is not null) as total,
            count(*) filter (where t.is_active and b.id is null) as free
       from public.tables t
       left join public.bills b on b.table_id = t.id and b.status = 'open'
      where t.kind = 'takeaway'`,
    [],
  )
  return `ห่อกลับ · ว่าง ${Number(r.free)} จาก ${Number(r.total)}`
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
  tea = await variant('ชาไทย', 'ราคาเดียว')
  kaprao = await variant('กะเพรา', 'หมูสับ')
  mkdirSync(OUT, { recursive: true })

  waiterContext = await newPhone(browser)
  managerContext = await newPhone(browser)
  kitchenContext = await newPhone(browser)
  customerContext = await newPhone(browser)
  waiter = await waiterContext.newPage()
  manager = await managerContext.newPage()
  kitchen = await kitchenContext.newPage()
  await logIn(waiter, WAITER1, /\/waiter$/)
  await logIn(manager, MANAGER1, /\/manager$/)
  await logIn(kitchen, KITCHEN1, /\/kitchen$/)
  await kitchen.getByRole('button', { name: 'เริ่มรับออเดอร์' }).click()
  await expect(kitchen.locator('.kb-live--on')).toBeVisible({ timeout: 30_000 })
})

test.afterAll(async () => {
  for (const c of [waiterContext, managerContext, kitchenContext, customerContext]) await c?.close()
  if (!db) return
  if (madeTables.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by waiter-cash', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
      [madeTables, managerId],
    )
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. exact ("พอดี") -> change 0 -> the paid bill page; the card leaves /waiter on another device without a reload', async () => {
  const { table, bill, order } = await table205()
  paidOrders.push(order)
  await gotoTables(manager)
  const card = manager.getByRole('link', { name: table.name, exact: true })
  await expect(card).toBeVisible({ timeout: 15_000 })

  await openTable(waiter, table)
  await expect(waiter.locator('.wt-orderbar-go')).toHaveText('สั่งเพิ่ม')
  await expect(payButton(waiter)).toHaveText('เก็บเงิน 205 บาท')
  await shot(waiter, 't75-390-table-buttons.png')

  await openSheet(waiter, 205)
  await expect(sheet(waiter)).toHaveAttribute('aria-modal', 'true')
  await expect(cashBox(waiter)).toBeFocused()
  await expect(cashBox(waiter)).toHaveAttribute('inputmode', 'numeric')
  await expect(confirmButton(waiter)).toBeDisabled()
  await expect(sheet(waiter).getByRole('heading')).toHaveText(`เก็บเงินสด · ${table.name}`)
  await shot(waiter, 't75-390-cash-empty.png')

  await sheet(waiter).getByRole('button', { name: 'พอดี', exact: true }).click()
  await expect(cashBox(waiter)).toHaveValue('205')
  await expect(changeValue(waiter)).toHaveText('0 บาท')
  await expect(confirmButton(waiter)).toHaveText('ยืนยันรับเงิน 205 บาท')
  await confirmButton(waiter).click()

  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(waiter.locator('.wt-paid-bar')).toHaveText('รับเงินแล้ว')
  await expect(waiter.locator('.wt-tag--bill-paid')).toHaveText('ชำระแล้ว')
  await expect(waiter.locator('.wt-change--paid .wt-change-value')).toHaveText('0 บาท')
  const [p] = await payments(bill)
  expect(p).toMatchObject({ amount_due: 205, cash_received: 205, change_given: 0, received_by_name: 'เด็กเสิร์ฟ 1' })
  await expect(waiter.locator('.wt-bill-amount')).toHaveText('เงินสด 205 บาท · รับ 205 · ทอน 0')
  await expect(waiter.locator('.wt-bill-by')).toHaveText(`รับเงินโดย เด็กเสิร์ฟ 1 · ${p.clock}`)
  // read only: no cancel / pay buttons on the bill page
  await expect(waiter.getByRole('button', { name: 'ยกเลิก', exact: true })).toHaveCount(0)
  await expect(payButton(waiter)).toHaveCount(0)

  await expect(card).toHaveCount(0, { timeout: SIGNAL_MS })
})

test('2. 500 on 205 -> change 295 shown before confirming = change_given in the database after', async () => {
  const { table, bill, order } = await table205()
  paidOrders.push(order)
  await openTable(waiter, table)
  await openSheet(waiter, 205)
  await cashBox(waiter).fill('500')
  await expect(changeValue(waiter)).toHaveText('295 บาท')
  await expect(confirmButton(waiter)).toHaveText('ยืนยันรับเงิน 500 บาท')
  await expect(confirmButton(waiter)).toBeEnabled()
  await shot(waiter, 't75-390-cash-change.png')
  expect(await payments(bill)).toEqual([])

  await confirmButton(waiter).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  const [p] = await payments(bill)
  expect(p).toMatchObject({ amount_due: 205, cash_received: 500, change_given: 295 })
  await expect(waiter.locator('.wt-change--paid .wt-change-value')).toHaveText(`${p.change_given} บาท`)
  await expect(waiter.locator('.wt-bill-closed')).toHaveText(/^ปิดบิล \d\d:\d\d$/)
  await shot(waiter, 't75-390-bill-paid.png')
  await shot(waiter, 't75-1280-bill-paid.png', 1280)
  expect(await waiter.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
})

test('3. less than the total -> "ยังขาด", confirm disabled; non-digits are not kept; nothing written', async () => {
  const { table, bill } = await table205()
  await openTable(waiter, table)
  await openSheet(waiter, 205)
  await cashBox(waiter).pressSequentially('1a0-0.')
  await expect(cashBox(waiter)).toHaveValue('100')
  await expect(waiter.locator('.wt-change-short')).toHaveText('เงินที่รับน้อยกว่ายอด ยังขาด 105 บาท')
  await expect(confirmButton(waiter)).toBeDisabled()
  await shot(waiter, 't75-390-cash-short.png')
  await cashBox(waiter).press('Enter')
  await cashBox(waiter).fill('1234567')
  await expect(cashBox(waiter)).toHaveValue('123456')
  await sheet(waiter).getByRole('button', { name: '100', exact: true }).click()
  await expect(cashBox(waiter)).toHaveValue('100')
  await sheet(waiter).getByRole('button', { name: '100', exact: true }).click()
  await expect(cashBox(waiter)).toHaveValue('100') // put, not added
  await expect(confirmButton(waiter)).toBeDisabled()
  await waiter.keyboard.press('Escape')
  await expect(sheet(waiter)).toHaveCount(0)
  await expect(payButton(waiter)).toBeFocused()
  expect(await payments(bill)).toEqual([])
  expect(await billStatus(bill)).toBe('open')
})

test('4. the customer orders more (QR) while the sheet is open -> bill_total_changed, the new change, no payment until confirmed again', async () => {
  const { table, bill, order } = await table205()
  paidOrders.push(order)
  await openTable(waiter, table)
  await openSheet(waiter, 205)
  await cashBox(waiter).fill('500')
  await expect(changeValue(waiter)).toHaveText('295 บาท')

  const customer = await customerContext.newPage()
  await customer.goto(`/t/${table.token}/item/${tea.item_id}`)
  await customer.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await customer.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await customer.locator('.cc-send').click()
  await expect(customer).toHaveURL(/\/sent$/, { timeout: 15_000 })
  await customer.close()

  // the sheet does not follow the new total by itself: the database refuses the old one
  await expect(changeValue(waiter)).toHaveText('295 บาท')
  await confirmButton(waiter).click()
  await expect(waiter.locator('.wt-cash-notice')).toHaveText(
    'ยอดเปลี่ยนเป็น 230 บาท (มีรายการเพิ่มหรือยกเลิก) ตรวจเงินทอนใหม่แล้วยืนยันอีกครั้ง',
  )
  await expect(waiter.locator('.wt-cash-due-value')).toHaveText('230 บาท')
  await expect(changeValue(waiter)).toHaveText('270 บาท')
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${table.id}$`))
  expect(await payments(bill)).toEqual([])
  await shot(waiter, 't75-390-total-changed.png')

  await confirmButton(waiter).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  const rows = await payments(bill)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ amount_due: 230, cash_received: 500, change_given: 270 })
})

test('5. waiter1 and manager1 confirm the same bill at once -> one payment; the other is unsure, then "ตรวจสอบ" shows who received it', async () => {
  const { table, bill, order } = await table205()
  paidOrders.push(order)
  for (const page of [waiter, manager]) {
    await openTable(page, table)
    await openSheet(page, 205)
    await cashBox(page).fill('500')
    await expect(changeValue(page)).toHaveText('295 บาท')
    await expect(confirmButton(page)).toBeEnabled()
  }
  await Promise.all([confirmButton(waiter).click(), confirmButton(manager).click()])

  const billUrl = new RegExp(`/waiter/bill/${bill}$`)
  await expect
    .poll(async () => [waiter, manager].filter((p) => billUrl.test(p.url())).length, { timeout: 25_000 })
    .toBe(1)
  const winner = billUrl.test(waiter.url()) ? waiter : manager
  const loser = winner === waiter ? manager : waiter
  await expect(winner.locator('.wt-paid-bar')).toHaveText('รับเงินแล้ว')

  const unsure = loser.locator('.wt-unsure')
  await expect(unsure).toContainText('ไม่แน่ใจว่ารับเงินสำเร็จหรือไม่')
  await expect(unsure).toContainText('กด "ตรวจสอบ" ก่อน อย่ารับเงินซ้ำ')
  await expect(confirmButton(loser)).toHaveCount(0)
  await shot(loser, 't75-390-unsure.png')

  const rows = await payments(bill)
  expect(rows).toHaveLength(1)
  const who = rows[0].received_by_name
  expect(who).toBe(winner === waiter ? 'เด็กเสิร์ฟ 1' : 'ผู้จัดการ 1')

  await loser.getByRole('button', { name: 'ตรวจสอบ', exact: true }).click()
  await expect(loser).toHaveURL(billUrl)
  // received by the other device: no green bar, no big change, the orange box with who and when
  await expect(loser.locator('.wt-paid-other')).toHaveText(
    `${who} รับเงินโต๊ะนี้ไปแล้ว · ${rows[0].clock} ไม่ต้องรับหรือทอนเงินซ้ำ`,
  )
  await expect(loser.locator('.wt-paid-other')).toHaveAttribute('role', 'alert')
  await expect(loser.locator('.wt-paid-bar')).toHaveCount(0)
  await expect(loser.locator('.wt-change--paid')).toHaveCount(0)
  await expect(payButton(loser)).toHaveCount(0)
  await shot(loser, 't75-390-checked-paid-by-other.png')
  // the table page has nothing to pay any more
  await loser.goto(`/waiter/table/${table.id}`)
  await expect(loser.getByText('โต๊ะนี้ไม่มีบิลเปิดอยู่')).toBeVisible({ timeout: 15_000 })
  await expect(payButton(loser)).toHaveCount(0)
  expect(await payments(bill)).toHaveLength(1)
})

test('6. the answer is lost after it reached the database -> unsure -> "ตรวจสอบ" -> the paid bill page, one payment', async () => {
  const { table, bill, order } = await table205()
  paidOrders.push(order)
  await openTable(waiter, table)
  await openSheet(waiter, 205)
  await cashBox(waiter).fill('500')
  await expect(changeValue(waiter)).toHaveText('295 บาท')
  await waiter.route(PAY_RPC, async (route) => {
    await route.fetch() // reaches the database
    await route.abort() // the answer never comes back
  })
  await confirmButton(waiter).click()
  await expect(waiter.locator('.wt-unsure')).toContainText('ไม่แน่ใจว่ารับเงินสำเร็จหรือไม่')
  await expect(confirmButton(waiter)).toHaveCount(0)
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${table.id}$`))
  await waiter.unroute(PAY_RPC)
  const rows = await payments(bill)
  expect(rows).toHaveLength(1)

  await waiter.getByRole('button', { name: 'ตรวจสอบ', exact: true }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(waiter.locator('.wt-paid-bar')).toHaveText('รับเงินแล้ว (คำตอบหายระหว่างส่ง แต่บันทึกสำเร็จ)')
  await expect(waiter.locator('.wt-change--paid .wt-change-value')).toHaveText('295 บาท')
  expect(await payments(bill)).toHaveLength(1)
})

test('7. the answer is lost before it reached the database -> unsure -> "ยังไม่ได้รับเงิน" -> confirm again -> one payment', async () => {
  const { table, bill, order } = await table205()
  paidOrders.push(order)
  await openTable(waiter, table)
  await openSheet(waiter, 205)
  await cashBox(waiter).fill('500')
  await expect(changeValue(waiter)).toHaveText('295 บาท')
  await waiter.route(PAY_RPC, (route) => route.abort())
  await confirmButton(waiter).click()
  await expect(waiter.locator('.wt-unsure')).toContainText('ไม่แน่ใจว่ารับเงินสำเร็จหรือไม่')
  await waiter.unroute(PAY_RPC)
  expect(await payments(bill)).toEqual([])

  await waiter.getByRole('button', { name: 'ตรวจสอบ', exact: true }).click()
  await expect(waiter.locator('.wt-cash-notice--ok')).toHaveText('ยังไม่ได้รับเงิน กดยืนยันได้อีกครั้ง')
  await expect(changeValue(waiter)).toHaveText('295 บาท')
  await expect(confirmButton(waiter)).toBeEnabled()
  await confirmButton(waiter).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(waiter.locator('.wt-paid-bar')).toHaveText('รับเงินแล้ว')
  const rows = await payments(bill)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ amount_due: 205, cash_received: 500, change_given: 295 })
})

test('8. offline on the table page -> the pay button is disabled; back online -> enabled', async () => {
  const { table, bill } = await table205()
  await openTable(waiter, table)
  await expect(payButton(waiter)).toBeEnabled()
  await waiterContext.setOffline(true)
  await expect(payButton(waiter)).toBeDisabled()
  await expect(waiter.locator('.wt-pay-dropped')).toHaveText('เชื่อมต่อหลุด เก็บเงินไม่ได้ตอนนี้')
  await waiterContext.setOffline(false)
  await expect(payButton(waiter)).toBeEnabled({ timeout: 30_000 })
  await expect(waiter.locator('.wt-pay-dropped')).toHaveCount(0)
  expect(await payments(bill)).toEqual([])
})

test('9. a 0-baht bill (every dish cancelled): the database allows cash 0, change 0', async () => {
  const table = await newTable()
  const order = await staffOrder(table, [line(tea)])
  const bill = await billOf(table)
  await asStaff(waiterId, `select public.staff_cancel_order($1, 'e2e: ลูกค้าไม่เอา')`, [order])
  await openTable(waiter, table)
  await openSheet(waiter, 0)
  await sheet(waiter).getByRole('button', { name: 'พอดี', exact: true }).click()
  await expect(cashBox(waiter)).toHaveValue('0')
  await expect(changeValue(waiter)).toHaveText('0 บาท')
  await expect(confirmButton(waiter)).toHaveText('ยืนยันรับเงิน 0 บาท')
  await confirmButton(waiter).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(waiter.locator('.wt-tag--bill-paid')).toHaveText('ชำระแล้ว')
  await expect(waiter.locator('.wt-bill-amount')).toHaveText('เงินสด 0 บาท · รับ 0 · ทอน 0')
  expect(await payments(bill)).toMatchObject([{ amount_due: 0, cash_received: 0, change_given: 0 }])
  expect(await billStatus(bill)).toBe('paid')
})

test('10. a takeaway paid -> the slot is free again on /waiter without a reload', async () => {
  const slot = await newTable('takeaway')
  const order = await staffOrder(slot, [line(tea)])
  paidOrders.push(order)
  await db.query(`update public.bills set customer_label = 'คุณซี' where table_id = $1 and status = 'open'`, [slot.id])
  const bill = await billOf(slot)
  await gotoTables(manager)
  const heading = manager.locator('#wt-takeaway-h')
  await expect(heading).toHaveText(await takeawayHeading(), { timeout: 15_000 })
  const before = await takeawayHeading()

  await openTable(waiter, slot)
  await openSheet(waiter, 25)
  await expect(sheet(waiter).getByRole('heading')).toHaveText(`เก็บเงินสด · ${slot.name} · คุณซี`)
  await cashBox(waiter).fill('100')
  await expect(changeValue(waiter)).toHaveText('75 บาท')
  await confirmButton(waiter).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(waiter.locator('.wt-title--table')).toHaveText(`${slot.name} · คุณซี`)

  const after = await takeawayHeading()
  expect(after).not.toBe(before)
  await expect(heading).toHaveText(after, { timeout: SIGNAL_MS })
})

test('11. the kitchen shows no money', async () => {
  // the kitchen screen has been live since beforeAll: the paid orders are on it
  await expect(kitchen.locator('.kb-live--on')).toBeVisible()
  await expect(kitchen.locator(`article[data-order-id="${paidOrders[paidOrders.length - 1]}"]`)).toBeVisible({ timeout: 15_000 })
  const text = (await kitchen.locator('body').innerText()).replace(/\s+/g, ' ')
  for (const word of ['บาท', 'เงินสด', 'เงินทอน', 'ทอน', 'รับเงิน', 'ชำระแล้ว', 'เก็บเงิน', 'ยอด']) {
    expect(text, word).not.toContain(word)
  }
})

test('the bill page of an unknown bill: "ไม่พบบิลนี้"', async () => {
  await waiter.goto('/waiter/bill/999999999999')
  await expect(waiter.getByText('ไม่พบบิลนี้')).toBeVisible({ timeout: 15_000 })
})

// T7.5 fix (owner, 28 Nov 2026): the big change only for the one who received the money.
test('13. our answer is lost but saved -> "ตรวจสอบ" -> the big change is ours to give (also after a reload)', async () => {
  const { table, bill } = await table205()
  await openTable(waiter, table)
  await openSheet(waiter, 205)
  await cashBox(waiter).fill('1000')
  await expect(changeValue(waiter)).toHaveText('795 บาท')
  await waiter.route(PAY_RPC, async (route) => {
    await route.fetch()
    await route.abort()
  })
  await confirmButton(waiter).click()
  await expect(waiter.locator('.wt-unsure')).toContainText('ไม่แน่ใจว่ารับเงินสำเร็จหรือไม่')
  await waiter.unroute(PAY_RPC)
  await waiter.getByRole('button', { name: 'ตรวจสอบ', exact: true }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(waiter.locator('.wt-paid-bar')).toHaveText('รับเงินแล้ว (คำตอบหายระหว่างส่ง แต่บันทึกสำเร็จ)')
  await expect(waiter.locator('.wt-change--paid .wt-change-value')).toHaveText('795 บาท')
  await expect(waiter.locator('.wt-paid-other')).toHaveCount(0)
  await shot(waiter, 't75-390-checked-paid-by-me.png')
  // a direct link / reload: the same rule (no bar, the change still shown to its receiver)
  await waiter.reload()
  await expect(waiter.locator('.wt-change--paid .wt-change-value')).toHaveText('795 บาท', { timeout: 15_000 })
  await expect(waiter.locator('.wt-paid-bar')).toHaveCount(0)
  await expect(waiter.locator('.wt-paid-other')).toHaveCount(0)
  expect(await payments(bill)).toMatchObject([{ received_by_name: 'เด็กเสิร์ฟ 1', change_given: 795 }])
})

test('14. another device received it -> "ตรวจสอบ" -> no big change, the orange box with the name (also after a reload)', async () => {
  const { table, bill } = await table205()
  await openTable(waiter, table)
  await openSheet(waiter, 205)
  await cashBox(waiter).fill('500')
  await expect(changeValue(waiter)).toHaveText('295 บาท')
  // manager1 takes the money on their own phone meanwhile
  await asStaff(managerId, `select * from public.staff_record_payment($1, 'cash', 1000, 205)`, [bill])
  await confirmButton(waiter).click()
  await expect(waiter.locator('.wt-unsure')).toContainText('ไม่แน่ใจว่ารับเงินสำเร็จหรือไม่')
  await waiter.getByRole('button', { name: 'ตรวจสอบ', exact: true }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  const [p] = await payments(bill)
  expect(p).toMatchObject({ received_by_name: 'ผู้จัดการ 1', cash_received: 1000, change_given: 795 })
  const box = waiter.locator('.wt-paid-other')
  await expect(box).toHaveText(`ผู้จัดการ 1 รับเงินโต๊ะนี้ไปแล้ว · ${p.clock} ไม่ต้องรับหรือทอนเงินซ้ำ`)
  await expect(box).toHaveAttribute('role', 'alert')
  await expect(waiter.locator('.wt-change--paid')).toHaveCount(0)
  await expect(waiter.locator('.wt-paid-bar')).toHaveCount(0)
  await expect(waiter.locator('.wt-bill-amount')).toHaveText('เงินสด 205 บาท · รับ 1000 · ทอน 795')
  await shot(waiter, 't75-390-checked-paid-by-other.png')
  await waiter.reload()
  await expect(box).toBeVisible({ timeout: 15_000 })
  await expect(waiter.locator('.wt-change--paid')).toHaveCount(0)
  // and manager1 opening the same bill sees their own change
  await manager.goto(`/waiter/bill/${bill}`)
  await expect(manager.locator('.wt-change--paid .wt-change-value')).toHaveText('795 บาท', { timeout: 15_000 })
  await expect(manager.locator('.wt-paid-other')).toHaveCount(0)
  expect(await payments(bill)).toHaveLength(1)
})
