// T9.1 part ก: the whole shop in one run, in real browsers against the
// LOCAL Supabase stack: 6 tables + 3 takeaway slots, order -> kitchen ->
// money -> closed bill -> receipt -> CSV export. Run: npm run test:e2e
// (local only, not in CI). Before: npm run db:reset && npm run dev:users
//
// This is evidence for the LOGIC of phase 1 (SPEC.md 9). It does not
// replace the test on real phones, which is done by hand.
//
// Phones (own browser context each): four customers (tables A-D, QR link),
// waiter1 (orders for tables E and F, takeaway, takes the money), kitchen1,
// manager1 (CSV). Voiding a payment has no screen in phase 1, so it is done
// with SQL (void_payment).
//
// Every table and takeaway slot is made by this file (the seeded ones are not
// used). waiter_open_takeaway chooses among ALL active takeaway tables, so
// beforeAll switches the others off and afterAll switches them on again.
// Rows are never deleted.
//
// Money is a ledger of literals (SPEC.md 6): ข้าวไก่ตุ๋น พิเศษ 65,
// กะเพรา หมูสับ 60, ชาไทย 25. Nothing here reads a price from the database.
//   A 85 + 65 = 150  cash 500, change 350
//   B 65 + 50 = 115  transfer
//   C 85 - 25 = 60   cash, exact (ชาไทย cancelled)
//   D 85 - 85 + 25 = 25  transfer (first round, two dishes, cancelled whole)
//   E 85             transfer
//   F 90             cash 100 -> voided -> cash exact 90
//   takeaway 25 + 60 + 65 + 50 = 200
//   total 525 + 200 = 725
//
// The steps build on each other (serial): read the first one that fails.
// A run that crosses midnight in Thailand fails in the CSV step, saying so.
// Only the fake PromptPay number is used. Screenshots: out/t91-*.png.

/// <reference lib="dom" />

import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const MANAGER1 = 'noodle-shop+manager1@example.com'
const KITCHEN1 = 'noodle-shop+kitchen1@example.com'
const WAITER_NAME = 'เด็กเสิร์ฟ 1'
const FAKE_MOBILE = '0000000000'
const OUT = 'out'
// The customer limit is one order per table per 10 s (customer_order_limits).
const LIMIT_SECONDS = 10.5

type Dish = { name: string; variant: string | null }
const KAPRAO: Dish = { name: 'กะเพรา', variant: 'หมูสับ' } // 60
const RICE: Dish = { name: 'ข้าวไก่ตุ๋น', variant: 'พิเศษ' } // 65
const TEA: Dish = { name: 'ชาไทย', variant: null } // 25

type Key = 'A' | 'B' | 'C' | 'D' | 'E' | 'F'
type Table = { id: number; name: string; token: string }
type Slot = { id: number; name: string }
type Takeaway = { slot: Slot; label: string; total: number }

/** What the script knows each bill of a table must come to. */
const DINE_IN: Record<Key, number> = { A: 150, B: 115, C: 60, D: 25, E: 85, F: 90 }
const TAKEAWAY_TOTALS = [25, 60, 65, 50]
const GRAND_TOTAL = 725

let db: pg.Client
let managerId = ''
let startDay = ''
let wereOn: number[] = []
let shopBefore: { kind: string; id: string } | null = null
const tables = {} as Record<Key, Table>
const slots: Slot[] = []
const takeaways: Takeaway[] = []
const contexts: BrowserContext[] = []
const customers = {} as Record<'A' | 'B' | 'C' | 'D', Page>
let waiter: Page
let kitchen: Page
let manager: Page

test.describe.configure({ mode: 'serial' })

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

async function bangkokDay(): Promise<string> {
  return (await oneRow<{ d: string }>(`select to_char(now() at time zone 'Asia/Bangkok', 'YYYY-MM-DD') as d`)).d
}

async function newPhone(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    locale: 'th-TH',
    acceptDownloads: true,
  })
  contexts.push(context)
  return context.newPage()
}

async function logIn(page: Page, email: string, home: RegExp): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(email)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(home)
}

async function gotoTables(page: Page): Promise<void> {
  await page.goto('/waiter')
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
}

async function openTable(page: Page, id: number): Promise<void> {
  await page.goto(`/waiter/table/${id}`)
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('.wt-total')).toBeVisible()
}

/** On a menu page (customer or waiter): open the dish, choose, add to the cart. */
async function addDish(page: Page, dish: Dish): Promise<void> {
  await page
    .locator('a.cm-card-link')
    .filter({ has: page.locator('.cm-card-name', { hasText: new RegExp(`^${dish.name}$`) }) })
    .click()
  await expect(page).toHaveURL(/\/item\/\d+$/)
  if (dish.variant !== null) await page.locator('#cd-variants .cd-row').filter({ hasText: dish.variant }).click()
  await page.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await expect(page).not.toHaveURL(/\/item\/\d+$/)
}

/** Fills the cart from the menu, checks the cart bar and the cart total, stops before "send". */
async function fillCart(page: Page, dishes: Dish[], total: number): Promise<void> {
  for (const dish of dishes) await addDish(page, dish)
  await expect(page.locator('.cm-cartbar-total')).toHaveText(`${total} บาท`)
  await page.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(page.locator('.cc-total')).toHaveText(`${total} บาท`)
  await expect(page.locator('.cc-send')).toBeEnabled()
}

async function customerSend(page: Page): Promise<void> {
  await page.locator('.cc-send').click()
  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
}

/** Waits until the server's limit between two orders of a table has passed. */
async function limitPassed(table: Table): Promise<void> {
  await expect
    .poll(
      async () =>
        Number(
          (
            await oneRow<{ s: string }>(
              `select extract(epoch from now() - max(created_at)) as s
                 from public.customer_order_requests where table_id = $1`,
              [table.id],
            )
          ).s,
        ),
      { timeout: 20_000 },
    )
    .toBeGreaterThan(LIMIT_SECONDS)
}

async function orderIds(tableIds: number[]): Promise<number[]> {
  const r = await db.query<{ id: string }>(
    `select o.id from public.orders o join public.bills b on b.id = o.bill_id
      where b.table_id = any($1::bigint[]) order by o.id`,
    [tableIds],
  )
  return r.rows.map((x) => Number(x.id))
}

function kitchenCard(orderId: number) {
  return kitchen.locator(`#kb-panel-board article[data-order-id="${orderId}"]`)
}

/** The kitchen takes every card: "เริ่มทำ", then "เสร็จ". */
async function cook(ids: number[]): Promise<void> {
  for (const id of ids) {
    const card = kitchenCard(id)
    await expect(card).toBeVisible({ timeout: 30_000 })
    await card.getByRole('button', { name: 'เริ่มทำ', exact: true }).click()
    await expect(card.locator('.kb-status')).toHaveText('กำลังทำ')
    await card.getByRole('button', { name: 'เสร็จ', exact: true }).click()
    await expect(card).toHaveCount(0)
  }
  const r = await db.query<{ s: string }>(
    'select distinct kitchen_status as s from public.orders where id = any($1::bigint[])',
    [ids],
  )
  expect(r.rows.map((x) => x.s)).toEqual(['done'])
}

function waiterCard(page: Page, id: number) {
  return page.locator(`a.wt-card[data-table-id="${id}"]`)
}

/** After paying: the table is in "โต๊ะว่าง" again, without a card. */
async function expectFree(table: Table): Promise<void> {
  await expect(waiter.locator(`a[aria-label="สั่งอาหาร ${table.name}"]`)).toBeVisible({ timeout: 15_000 })
  await expect(waiterCard(waiter, table.id)).toHaveCount(0)
}

async function billOf(tableId: number): Promise<number> {
  return Number((await oneRow<{ id: string }>(`select id from public.bills where table_id = $1 and status = 'open'`, [tableId])).id)
}

async function openPaySheet(tableId: number, total: number): Promise<void> {
  await openTable(waiter, tableId)
  await expect(waiter.locator('.wt-total')).toHaveText(`ยอดรวม ${total} บาท`)
  const pay = waiter.locator('.wt-paybar-go')
  await expect(pay).toHaveText(`เก็บเงิน ${total} บาท`)
  await expect(pay).toBeEnabled()
  await pay.click()
}

async function payCash(tableId: number, total: number, received: number, change: number): Promise<number> {
  const bill = await billOf(tableId)
  await openPaySheet(tableId, total)
  const sheet = waiter.getByRole('dialog')
  await sheet.getByRole('button', { name: 'เงินสด', exact: true }).click()
  await expect(waiter.locator('.wt-cash-due-value')).toHaveText(`${total} บาท`)
  await waiter.locator('#wt-cash-input').fill(String(received))
  await expect(waiter.locator('.wt-cash .wt-change-value')).toHaveText(`${change} บาท`)
  await sheet.getByRole('button', { name: /^ยืนยันรับเงิน/ }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(waiter.locator('.wt-paid-bar')).toHaveText('รับเงินแล้ว')
  await expect(waiter.locator('.wt-change--paid .wt-change-value')).toHaveText(`${change} บาท`)
  await expect(waiter.locator('.wt-bill-amount')).toHaveText(`เงินสด ${total} บาท · รับ ${received} · ทอน ${change}`)
  return bill
}

async function payTransfer(tableId: number, total: number): Promise<void> {
  const bill = await billOf(tableId)
  await openPaySheet(tableId, total)
  await waiter.getByRole('dialog').getByRole('button', { name: 'โอน (พร้อมเพย์)', exact: true }).click()
  const transfer = waiter.locator('.wt-transfer')
  await expect(transfer.locator('.wt-qr')).toHaveAttribute('aria-label', `QR พร้อมเพย์ ${total} บาท`)
  await transfer.getByRole('button', { name: 'ได้รับเงินแล้ว', exact: true }).click()
  await transfer.getByRole('button', { name: `ยืนยันได้รับ ${total} บาท`, exact: true }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(waiter.locator('.wt-tag--bill-paid')).toHaveText('ชำระแล้ว')
  await expect(waiter.locator('.wt-bill-amount')).toHaveText(`โอน ${total} บาท`)
}

/** waiter1 opens a takeaway bill by name through the screens; the slot comes from the URL. */
async function openTakeaway(label: string, dishes: Dish[], total: number): Promise<Takeaway> {
  await gotoTables(waiter)
  await waiter.getByRole('button', { name: 'เปิดห่อกลับ', exact: true }).click()
  const dialog = waiter.getByRole('dialog', { name: 'เปิดห่อกลับ' })
  await dialog.getByLabel('ชื่อหรือเลขคิว').fill(label)
  await dialog.getByRole('button', { name: 'เลือกอาหาร ›' }).click()
  await expect(waiter).toHaveURL(/\/waiter\/takeaway\/order$/)
  await fillCart(waiter, dishes, total)
  await waiter.locator('.cc-send').click()
  await expect(waiter).toHaveURL(/\/waiter\/table\/\d+$/)
  const id = Number(/\d+$/.exec(waiter.url())![0])
  const slot = slots.find((s) => s.id === id)
  expect(slot, 'the takeaway went into a slot of this file').toBeDefined()
  await expect(waiter.locator('.wt-title--table')).toHaveText(`${slot!.name} · ${label}`)
  await expect(waiter.locator('.wt-total')).toHaveText(`ยอดรวม ${total} บาท`)
  return { slot: slot!, label, total }
}

/** A CSV of the export as rows of fields (RFC 4180 quoting; BOM and header dropped). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  const s = text.replace(/^\uFEFF/, '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quoted) {
      if (c !== '"') field += c
      else if (s[i + 1] === '"') field += s[++i]
      else quoted = false
    } else if (c === '"') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n') {
      row.push(field.replace(/\r$/, ''))
      rows.push(row)
      row = []
      field = ''
    } else field += c
  }
  if (field !== '' || row.length > 0) rows.push([...row, field])
  return rows.slice(1)
}

async function download(set: string): Promise<string[][]> {
  const [file] = await Promise.all([
    manager.waitForEvent('download'),
    manager.getByRole('button', { name: `ดาวน์โหลด ${set}`, exact: true }).click(),
  ])
  return parseCsv(await readFile(await file.path(), 'utf8'))
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !password) {
    throw new Error('Missing in .env: SUPABASE_DB_URL / VITE_SUPABASE_URL / DEV_USER_PASSWORD (see .env.example)')
  }
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  managerId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [MANAGER1])).id
  startDay = await bangkokDay()
  mkdirSync(OUT, { recursive: true })

  // The fake recipient for the transfer QR; what was there is put back.
  shopBefore =
    (await db.query<{ kind: string; id: string }>('select promptpay_kind as kind, promptpay_id as id from public.shop_settings'))
      .rows[0] ?? null
  await db.query(
    `insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', $1)
     on conflict (id) do update set promptpay_kind = excluded.promptpay_kind, promptpay_id = excluded.promptpay_id`,
    [FAKE_MOBILE],
  )

  // An empty kitchen board to start from (open kitchen orders of other files -> done).
  await db.query(
    `update public.orders o set kitchen_status = 'done'
       from public.bills b
      where b.id = o.bill_id and b.status <> 'cancelled' and o.kitchen_status in ('pending', 'cooking')`,
  )

  const on = await db.query<{ id: string }>(
    `update public.tables set is_active = false where kind = 'takeaway' and is_active returning id`,
  )
  wereOn = on.rows.map((r) => Number(r.id))
  const stamp = Date.now().toString(36).slice(-3)
  for (const [i, key] of (['A', 'B', 'C', 'D', 'E', 'F'] as const).entries()) {
    const name = `โต๊ะ F${key}${stamp}`
    const row = await oneRow<{ id: string }>(
      `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', $2) returning id`,
      [name, 9700 + i],
    )
    const { token } = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [row.id])
    tables[key] = { id: Number(row.id), name, token }
  }
  for (const i of [1, 2, 3]) {
    const name = `ห่อกลับ F${i}${stamp}`
    const row = await oneRow<{ id: string }>(
      `insert into public.tables (name, kind, sort_order) values ($1, 'takeaway', $2) returning id`,
      [name, 9700 + i],
    )
    slots.push({ id: Number(row.id), name })
  }

  for (const key of ['A', 'B', 'C', 'D'] as const) customers[key] = await newPhone(browser)
  waiter = await newPhone(browser)
  kitchen = await newPhone(browser)
  manager = await newPhone(browser)
  await logIn(waiter, WAITER1, /\/waiter$/)
  await logIn(manager, MANAGER1, /\/manager$/)
  await logIn(kitchen, KITCHEN1, /\/kitchen$/)
  await kitchen.getByRole('button', { name: 'เริ่มรับออเดอร์' }).click()
  await expect(kitchen.locator('.kb-live--on')).toBeVisible({ timeout: 30_000 })
})

test.afterAll(async () => {
  for (const c of contexts) await c.close()
  if (!db) return
  const mine = [...Object.values(tables), ...slots].map((t) => t.id)
  if (mine.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by full-circuit', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
      [mine, managerId],
    )
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [mine])
  }
  if (wereOn.length > 0) await db.query('update public.tables set is_active = true where id = any($1::bigint[])', [wereOn])
  if (shopBefore) {
    await db.query('update public.shop_settings set promptpay_kind = $1, promptpay_id = $2', [shopBefore.kind, shopBefore.id])
  }
  await db.end()
})

test('1. four customers send from their QR links at the same time; the kitchen and the waiter get all four', async () => {
  await gotoTables(waiter)
  const carts: Record<'A' | 'B' | 'C' | 'D', [Dish[], number]> = {
    A: [[KAPRAO, TEA], 85],
    B: [[RICE], 65],
    C: [[KAPRAO, TEA], 85],
    D: [[KAPRAO, TEA], 85],
  }
  await Promise.all(
    (['A', 'B', 'C', 'D'] as const).map(async (key) => {
      const page = customers[key]
      await page.goto(`/t/${tables[key].token}`)
      await fillCart(page, ...carts[key])
    }),
  )
  await Promise.all(Object.values(customers).map(customerSend))

  for (const key of ['A', 'B', 'C', 'D'] as const) {
    const [id] = await orderIds([tables[key].id])
    await expect(kitchenCard(id)).toBeVisible({ timeout: 30_000 })
    await expect(kitchenCard(id).locator('.kb-table')).toHaveText(tables[key].name)
    await expect(kitchenCard(id).locator('.kb-item')).toHaveCount(carts[key][0].length)
    const card = waiterCard(waiter, tables[key].id)
    await expect(card.locator('.wt-card-total')).toHaveText(`${carts[key][1]} บาท`, { timeout: 30_000 })
    await expect(card).toHaveClass(/wt-card--new/)
  }
  await waiter.screenshot({ path: `${OUT}/t91-390-alerts.png` })
})

test('2. the waiter orders for tables E and F: own orders are not announced; six cards in the kitchen', async () => {
  for (const [key, dishes, total] of [
    ['E', [KAPRAO, TEA], 85],
    ['F', [RICE, TEA], 90],
  ] as const) {
    await gotoTables(waiter)
    await waiter.locator(`a[aria-label="สั่งอาหาร ${tables[key].name}"]`).click()
    await fillCart(waiter, [...dishes], total)
    await waiter.locator('.cc-send').click()
    await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${tables[key].id}$`))
    await expect(waiter.locator('.wt-total')).toHaveText(`ยอดรวม ${total} บาท`)
    await expect(waiter.locator('.wt-round-title')).toHaveText([new RegExp(`พนักงานสั่ง · ${WAITER_NAME}$`)])
  }
  await gotoTables(waiter)
  for (const key of ['E', 'F'] as const) {
    await expect(waiterCard(waiter, tables[key].id).locator('.wt-card-total')).toHaveText(`${DINE_IN[key]} บาท`)
    await expect(waiterCard(waiter, tables[key].id)).not.toHaveClass(/wt-card--new/)
  }
  const ids = await orderIds(Object.values(tables).map((t) => t.id))
  expect(ids).toHaveLength(6)
  for (const id of ids) await expect(kitchenCard(id)).toBeVisible({ timeout: 30_000 })
})

test('3. a second round: customer A from the phone, the waiter for B', async () => {
  await limitPassed(tables.A)
  await customers.A.getByRole('button', { name: 'สั่งเพิ่ม' }).click()
  await fillCart(customers.A, [RICE], 65)
  await customerSend(customers.A)

  await openTable(waiter, tables.B.id)
  await waiter.getByRole('link', { name: 'สั่งเพิ่ม' }).click()
  await fillCart(waiter, [TEA, TEA], 50)
  await waiter.locator('.cc-send').click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${tables.B.id}$`))
  await expect(waiter.locator('.wt-round-title')).toHaveCount(2)
  await expect(waiter.locator('.wt-total')).toHaveText(`ยอดรวม ${DINE_IN.B} บาท`)

  for (const key of ['A', 'B'] as const) {
    const ids = await orderIds([tables[key].id])
    expect(ids).toHaveLength(2)
    for (const id of ids) await expect(kitchenCard(id)).toBeVisible({ timeout: 30_000 })
  }
})

test('4. cancelling: one dish of C, the whole round of D, then D orders again', async () => {
  await openTable(waiter, tables.C.id)
  await waiter.locator('.wt-item').filter({ hasText: TEA.name }).getByRole('button', { name: 'ยกเลิก', exact: true }).click()
  const dialog = waiter.getByRole('dialog')
  await dialog.getByRole('radio', { name: 'ลูกค้าเปลี่ยนใจ' }).click()
  await dialog.getByRole('button', { name: 'ยืนยันยกเลิก', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(waiter.locator('.wt-total')).toHaveText(`ยอดรวม ${DINE_IN.C} บาท`)
  const [c] = await orderIds([tables.C.id])
  await expect(kitchenCard(c).locator('.kb-item--cancelled')).toHaveCount(1, { timeout: 30_000 })
  await expect(kitchenCard(c).locator('.kb-item--cancelled .kb-dish-name')).toContainText(TEA.name)

  await openTable(waiter, tables.D.id)
  await waiter.getByRole('button', { name: 'ยกเลิกทั้งรอบ', exact: true }).click()
  await dialog.getByRole('radio', { name: 'ของหมด' }).click()
  await dialog.getByRole('button', { name: 'ยืนยันยกเลิก', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(waiter.locator('.wt-total')).toHaveText('ยอดรวม 0 บาท')
  const [d1] = await orderIds([tables.D.id])
  await expect(kitchenCard(d1).locator('.kb-item--cancelled')).toHaveCount(2, { timeout: 30_000 })

  await limitPassed(tables.D)
  await customers.D.getByRole('button', { name: 'สั่งเพิ่ม' }).click()
  await fillCart(customers.D, [TEA], 25)
  await customerSend(customers.D)
  await expect(waiter.locator('.wt-total')).toHaveText(`ยอดรวม ${DINE_IN.D} บาท`, { timeout: 30_000 })
  const ids = await orderIds([tables.D.id])
  expect(ids).toHaveLength(2)
  await expect(kitchenCard(ids[1])).toBeVisible({ timeout: 30_000 })
})

test('5. the kitchen starts and finishes every order', async () => {
  const ids = await orderIds(Object.values(tables).map((t) => t.id))
  expect(ids).toHaveLength(9)
  await cook(ids)
  await kitchen.getByRole('tab', { name: /^เสร็จแล้ววันนี้/ }).click()
  for (const table of Object.values(tables)) {
    await expect(kitchen.locator('.kb-table', { hasText: table.name }).first()).toBeVisible()
  }
  await kitchen.getByRole('tab', { name: /^กำลังทำอยู่/ }).click()
})

test('6. A to D see their bill and pay: cash with change, transfer, cash exact; each table is free again', async () => {
  for (const key of ['A', 'B', 'C', 'D'] as const) {
    await customers[key].goto(`/t/${tables[key].token}/bill`)
    await expect(customers[key].locator('.cb-total-value')).toHaveText(`${DINE_IN[key]} บาท`)
  }
  await expect(customers.A.locator('.cb-round')).toHaveCount(2)
  await expect(customers.C.locator('.cb-row[data-cancelled="true"]')).toContainText(TEA.name)
  await customers.C.screenshot({ path: `${OUT}/t91-390-bill-cancelled.png` })

  await payCash(tables.A.id, DINE_IN.A, 500, 350)
  await gotoTables(waiter)
  await expectFree(tables.A)
  await payTransfer(tables.B.id, DINE_IN.B)
  await gotoTables(waiter)
  await expectFree(tables.B)
  await payCash(tables.C.id, DINE_IN.C, 60, 0)
  await gotoTables(waiter)
  await expectFree(tables.C)
  await payTransfer(tables.D.id, DINE_IN.D)
  await gotoTables(waiter)
  await expectFree(tables.D)
})

test('7. the customers open their receipts from the bill page, without reloading it', async () => {
  for (const key of ['A', 'B', 'C', 'D'] as const) {
    const page = customers[key]
    const link = page.getByRole('link', { name: 'ดูใบเสร็จ', exact: true })
    await expect(link).toBeVisible({ timeout: 30_000 }) // the page asks every 20 s
    await link.click()
    await expect(page).toHaveURL(/\/r\/[^/]+$/)
    await expect(page.locator('main')).toContainText(`ยอดรวม ${DINE_IN[key]} บาท`)
  }
  await expect(customers.A.locator('.rc-line')).toHaveCount(3)
  await expect(customers.C.locator('.rc-line')).toHaveCount(1)
  await expect(customers.C.locator('main')).not.toContainText(TEA.name)
  await customers.A.screenshot({ path: `${OUT}/t91-390-receipt.png` })
})

test('8. E pays by transfer; F pays cash, the manager voids it, the table is open again and is paid again', async () => {
  await payTransfer(tables.E.id, DINE_IN.E)
  const bill = await payCash(tables.F.id, DINE_IN.F, 100, 10)
  await gotoTables(waiter)
  await expectFree(tables.E)
  await expectFree(tables.F)

  const { id } = await oneRow<{ id: string }>('select id from public.payments where bill_id = $1 and voided_at is null', [bill])
  await db.query('select public.void_payment($1, $2, $3::uuid)', [Number(id), 'e2e: กดรับเงินผิดบิล', managerId])
  // The card comes back by itself (no reload of /waiter).
  await expect(waiterCard(waiter, tables.F.id).locator('.wt-card-total')).toHaveText(`${DINE_IN.F} บาท`, { timeout: 45_000 })
  await openTable(waiter, tables.F.id)
  await expect(waiter.locator('.wt-voided')).toContainText('การรับเงินที่ถูกยกเลิก')
  await waiter.screenshot({ path: `${OUT}/t91-390-voided.png` })

  expect(await payCash(tables.F.id, DINE_IN.F, 90, 0)).toBe(bill)
  await gotoTables(waiter)
  for (const table of Object.values(tables)) await expectFree(table)
})

test('9. three takeaways by name fill the slots; the kitchen shows the names; a fourth cannot be opened', async () => {
  takeaways.push(await openTakeaway('คิว 1', [TEA], 25))
  takeaways.push(await openTakeaway('คิว 2', [KAPRAO], 60))
  takeaways.push(await openTakeaway('คิว 3', [RICE], 65))
  expect(new Set(takeaways.map((t) => t.slot.id)).size).toBe(3)

  await gotoTables(waiter)
  await expect(waiter.locator('.wt-takeaway-heading')).toHaveText(/^ห่อกลับ · ว่าง 0 จาก \d+$/)
  await expect(waiter.getByRole('button', { name: 'เปิดห่อกลับ', exact: true })).toBeDisabled()
  await expect(waiter.locator('.wt-takeaway-full')).toHaveText(/^ห่อกลับเต็มทั้ง \d+ ช่อง/)
  await waiter.locator('.wt-takeaway').scrollIntoViewIfNeeded()
  await waiter.screenshot({ path: `${OUT}/t91-390-takeaway-full.png` })

  for (const t of takeaways) {
    const [id] = await orderIds([t.slot.id])
    await expect(kitchenCard(id).locator('.kb-label')).toHaveText(t.label, { timeout: 30_000 })
    await expect(kitchenCard(id).locator('.kb-card-head .kb-tag--takeaway')).toHaveText('ห่อกลับ')
  }
  await cook(await orderIds(slots.map((s) => s.id)))
})

test('10. a paid takeaway frees its slot, a new one takes it; then all are paid', async () => {
  const [first, second, third] = takeaways
  await payCash(first.slot.id, first.total, 100, 75)
  await gotoTables(waiter)
  await expect(waiter.locator('.wt-takeaway-heading')).toHaveText(/^ห่อกลับ · ว่าง 1 จาก \d+$/)

  const fourth = await openTakeaway('คิว 4', [TEA, TEA], 50)
  expect(fourth.slot.id).toBe(first.slot.id)
  takeaways.push(fourth)
  const ids = await orderIds([fourth.slot.id])
  await cook([ids[ids.length - 1]])

  await payTransfer(second.slot.id, second.total)
  await payCash(third.slot.id, third.total, 65, 0)
  await payCash(fourth.slot.id, fourth.total, 50, 0)
  await gotoTables(waiter)
  await expect(waiter.locator('.wt-takeaway-heading')).toHaveText(/^ห่อกลับ · ว่าง 3 จาก \d+$/)
  await expect(waiter.getByRole('button', { name: 'เปิดห่อกลับ', exact: true })).toBeEnabled()
})

test("11. the manager downloads today's four CSV files; they agree with what was ordered and paid", async () => {
  expect(await bangkokDay(), 'the run crossed midnight in Thailand: run it again').toBe(startDay)
  await manager.getByRole('button', { name: 'เพิ่มเติม' }).click()
  await manager.getByRole('dialog').getByRole('link', { name: 'ส่งออก (CSV)' }).click()
  await expect(manager.getByRole('button', { name: 'ดาวน์โหลด บิล', exact: true })).toBeEnabled()
  const bills = await download('บิล')
  const items = await download('รายการในออเดอร์')
  const payments = await download('การจ่ายเงิน')
  const cancellations = await download('รายการยกเลิก')

  const mine = new Set([...Object.values(tables), ...slots].map((t) => t.name))
  // bills: 0 id, 1 table, 3 status, 6 total
  const myBills = bills.filter((r) => mine.has(r[1]))
  expect(myBills).toHaveLength(10)
  expect([...new Set(myBills.map((r) => r[3]))]).toEqual(['paid'])
  for (const key of Object.keys(DINE_IN) as Key[]) {
    expect(
      myBills.filter((r) => r[1] === tables[key].name).map((r) => Number(r[6])),
      `bill of table ${key}`,
    ).toEqual([DINE_IN[key]])
  }
  expect(
    myBills
      .filter((r) => slots.some((s) => s.name === r[1]))
      .map((r) => Number(r[6]))
      .sort((a, b) => a - b),
  ).toEqual([...TAKEAWAY_TOTALS].sort((a, b) => a - b))
  expect(sum(myBills.map((r) => Number(r[6])))).toBe(GRAND_TOTAL)

  // items: 0 bill id, 7 dining, 14 line total, 15 status
  for (const bill of myBills) {
    const lines = items.filter((r) => r[0] === bill[0])
    expect(
      sum(lines.filter((r) => r[15] !== 'cancelled').map((r) => Number(r[14]))),
      `dishes of ${bill[1]}`,
    ).toBe(Number(bill[6]))
    const takeaway = slots.some((s) => s.name === bill[1])
    expect([...new Set(lines.map((r) => r[7]))]).toEqual([takeaway ? 'takeaway' : 'dine_in'])
  }

  // payments: 1 bill id, 2 table, 3 method, 4 amount, 5 received, 6 change, 9 status
  const myPayments = payments.filter((r) => mine.has(r[2]))
  expect(myPayments).toHaveLength(11)
  for (const bill of myBills) {
    const valid = myPayments.filter((r) => r[1] === bill[0] && r[9] === 'valid')
    expect(valid.map((r) => Number(r[4])), `the one payment of ${bill[1]}`).toEqual([Number(bill[6])])
  }
  expect(sum(myPayments.filter((r) => r[9] === 'valid').map((r) => Number(r[4])))).toBe(GRAND_TOTAL)
  const paid = (key: Key) =>
    myPayments.filter((r) => r[2] === tables[key].name).map((r) => [r[3], r[4], r[5], r[6], r[9]])
  expect(paid('A')).toEqual([['cash', '150', '500', '350', 'valid']])
  expect(paid('B')).toEqual([['transfer', '115', '', '', 'valid']])
  expect(paid('F')).toEqual([
    ['cash', '90', '100', '10', 'voided'],
    ['cash', '90', '90', '0', 'valid'],
  ])

  // cancellations: 3 table, 4 dish, 7 value, 8 time, 9 who, 10 reason
  const cancelled = cancellations.filter((r) => mine.has(r[3]))
  expect(cancelled.map((r) => [r[3], r[4], r[7], r[9], r[10]])).toEqual([
    [tables.C.name, TEA.name, '25', WAITER_NAME, 'ลูกค้าเปลี่ยนใจ'],
    [tables.D.name, KAPRAO.name, '60', WAITER_NAME, 'ของหมด'],
    [tables.D.name, TEA.name, '25', WAITER_NAME, 'ของหมด'],
  ])
  for (const row of cancelled) expect(row[8]).not.toBe('')
})
