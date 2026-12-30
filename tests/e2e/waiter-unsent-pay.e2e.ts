// Dishes left unsent in a table's cart when its bill is paid
// (docs/design/waiter-ui.md 16.4). A real browser on the local stack:
//   1. the table page warns first; "กลับไปส่งก่อน" opens that table's cart
//   2. paid in cash: this cart and its request id go, nothing else does, and
//      the next customers of the table start with an empty cart
//   3. paid by transfer: the same
//   4. the answer is lost, "ตรวจสอบ" finds it paid (cash, transfer): the same
//   5. not paid (back, not received, lost, offline): the cart stays
//   6. an order whose result is not known: the warning says so
//   7. an empty cart: no warning
// each at 390px and 1280px, and
//   8. beside the menu (1280px)
//   9. the transfer's answer comes after "back"
// Screenshots: out/unsent-pay-shots/ (out/ is not committed).

/// <reference lib="dom" />

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const MANAGER1 = 'noodle-shop+manager1@example.com'
const OUT = 'out/unsent-pay-shots'
const CASH = '**/rest/v1/rpc/staff_record_payment'
const TRANSFER = '**/rest/v1/rpc/waiter_confirm_transfer'
const DELETED = 'เมื่อเก็บเงินสำเร็จ รายการที่ยังไม่ส่งจะถูกลบ'
const MAYBE_SENT = 'อาจเข้าครัวไปแล้ว'

type Ids = { item_id: number; variant_id: number }
type Table = { id: number; token: string; name: string }

let db: pg.Client
let context: BrowserContext
let page: Page
let waiterId: string
let managerId: string
let tea: Ids // ชาไทย 25
let rice: Ids // ข้าวไก่ตุ๋น ธรรมดา 50
const madeTables: number[] = []

test.use({ actionTimeout: 15_000 })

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

let count = 0
async function newTable(): Promise<Table> {
  const name = `โต๊ะ U${++count}${Date.now().toString(36).slice(-3)}`
  const { id } = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9700) returning id`, [name])
  madeTables.push(Number(id))
  const { token } = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id: Number(id), token, name }
}

async function as(role: string, claims: string | null, sql: string, params: unknown[]): Promise<void> {
  await db.query('begin')
  try {
    if (claims) await db.query(`select set_config('request.jwt.claims', $1, true)`, [claims])
    await db.query(`set local role ${role}`)
    await db.query(sql, params)
    await db.query('commit')
  } catch (e) {
    await db.query('rollback')
    throw e
  }
}

const line = (ids: Ids, quantity = 1) => ({ ...ids, options: [], quantity, dining: 'dine_in', note: null })

const staffOrder = (table: Table, lines: unknown[]) =>
  as('authenticated', JSON.stringify({ sub: waiterId, role: 'authenticated' }),
    'select public.waiter_place_order($1, $2::jsonb, $3::uuid)', [table.id, JSON.stringify(lines), randomUUID()])
const customerOrder = (table: Table, lines: unknown[]) =>
  as('anon', null, 'select public.customer_place_order($1, $2::jsonb, $3::uuid)', [table.token, JSON.stringify(lines), randomUUID()])

async function methods(table: Table): Promise<string[]> {
  const r = await db.query<{ method: string }>(
    `select p.method from public.payments p join public.bills b on b.id = p.bill_id where b.table_id = $1`, [table.id])
  return r.rows.map((p) => p.method)
}

const staffKey = (what: string, tableId: number, user = waiterId) => `noodle-shop.staff.v1.user.${user}.${what}.table.${tableId}`
const cartKey = (tableId: number, user?: string) => staffKey('cart', tableId, user)
const requestKey = (tableId: number, user?: string) => staffKey('order-request', tableId, user)
const saved = (key: string) => page.evaluate((k) => localStorage.getItem(k), key)

/** 2 ชาไทย + 1 ข้าวไก่ตุ๋น under `key`. */
async function putCart(key: string): Promise<void> {
  const lines = ([[tea, 2, 'ชาไทย'], [rice, 1, 'ข้าวไก่ตุ๋น']] as const).map(([ids, quantity, itemName], i) => ({
    ...line(ids, quantity), key: `k${i}`, display: { itemName, variantName: null, options: [] },
  }))
  await page.evaluate(([k, v]) => localStorage.setItem(k, v), [key, JSON.stringify({ v: 1, updatedAt: Date.now(), lines })])
}

async function putRequest(key: string): Promise<void> {
  await page.evaluate(([k, v]) => localStorage.setItem(k, v),
    [key, JSON.stringify({ v: 1, savedAt: Date.now(), requestId: randomUUID(), signature: '[sent before]' })])
}

/** A bill of 50 baht, and 3 pieces not sent (with a request id left behind). */
async function tableWithCart(): Promise<Table> {
  const table = await newTable()
  await staffOrder(table, [line(rice)])
  await putCart(cartKey(table.id))
  await putRequest(requestKey(table.id))
  return table
}

const dialog = () => page.getByRole('dialog')
const button = (name: string) => dialog().getByRole('button', { name, exact: true })
const pay = () => page.locator('.wt-paybar-go')

async function openTable(table: Table): Promise<void> {
  await page.goto(`/waiter/table/${table.id}`)
  await expect(pay()).toBeEnabled({ timeout: 30_000 })
}

async function toMethod(): Promise<void> {
  await pay().click()
  await expect(dialog()).toContainText('มีรายการที่ยังไม่ส่ง 3 ชิ้น')
  await button('เก็บเงินเฉพาะที่ส่งแล้ว').click()
}

async function toCashConfirm(): Promise<void> {
  await toMethod()
  await button('เงินสด').click()
  await button('พอดี').click()
  await expect(button('ยืนยันรับเงิน 50 บาท')).toBeEnabled()
}

async function toTransferConfirm(): Promise<void> {
  await toMethod()
  await button('โอน (พร้อมเพย์)').click()
  await button('ได้รับเงินแล้ว').click()
  await expect(button('ยืนยันได้รับ 50 บาท')).toBeEnabled()
}

async function expectKept(table: Table, when: string): Promise<void> {
  expect(await saved(cartKey(table.id)), `cart: ${when}`).not.toBeNull()
  expect(await saved(requestKey(table.id)), `request id: ${when}`).not.toBeNull()
}

async function expectPaidAndForgotten(table: Table, method: string): Promise<void> {
  await expect(page).toHaveURL(/\/waiter\/bill\/\d+$/)
  expect(await methods(table)).toEqual([method])
  expect(await saved(cartKey(table.id))).toBeNull()
  expect(await saved(requestKey(table.id))).toBeNull()
}

async function shot(name: string): Promise<void> {
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${OUT}/${name}.png` })
}

test.beforeAll(async ({ browser }) => {
  for (const u of [dbUrl, supabaseUrl]) {
    if (!['localhost', '127.0.0.1'].includes(new URL(u).hostname)) throw new Error('Refusing to run: Supabase is not local')
  }
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  // The seed's fake recipient (another file may have stopped half way).
  await db.query(
    `insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000')
     on conflict (id) do update set promptpay_kind = excluded.promptpay_kind, promptpay_id = excluded.promptpay_id`)
  waiterId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [WAITER1])).id
  managerId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [MANAGER1])).id
  tea = await variant('ชาไทย', 'ราคาเดียว')
  rice = await variant('ข้าวไก่ตุ๋น', 'ธรรมดา')
  mkdirSync(OUT, { recursive: true })
  context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, locale: 'th-TH' })
  page = await context.newPage()
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(WAITER1)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(/\/waiter$/)
})

test.afterEach(async () => {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await context.setOffline(false)
})

test.afterAll(async () => {
  await context?.close()
  if (!db) return
  if (madeTables.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by waiter-unsent-pay', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`, [madeTables, managerId])
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

for (const width of [390, 1280]) {
  test.describe(`${width}px`, () => {
    test.beforeEach(() => page.setViewportSize({ width, height: 844 }))

    test('1. the table page warns first; "กลับไปส่งก่อน" opens the cart of that table', async () => {
      const table = await newTable()
      await staffOrder(table, [line(rice)])
      await putCart(cartKey(table.id))
      await openTable(table)
      await pay().click()
      await expect(dialog()).toContainText('มีรายการที่ยังไม่ส่ง 3 ชิ้น')
      await expect(dialog()).toContainText(DELETED)
      await expect(dialog()).not.toContainText(MAYBE_SENT)
      await expect(button('เงินสด')).toHaveCount(0)
      await shot(`${width}-table-warning`)
      await button('กลับไปส่งก่อน').click()
      await expect(page).toHaveURL(new RegExp(`/waiter/table/${table.id}/order/cart$`))
      await expect(dialog()).toHaveCount(0)
      await expect(page.locator('.cc-line')).toHaveCount(2)
      await expect(page.locator('.cc-count')).toHaveText('รวม 3 ชิ้น')
      await expect(page.locator('.cc-send')).toBeEnabled()
      expect(await methods(table)).toEqual([])
      expect(await saved(cartKey(table.id))).not.toBeNull()
    })

    test('2. cash: this cart goes and no other; the next customers start empty', async () => {
      const table = await tableWithCart()
      const other = await newTable()
      const others = [
        cartKey(other.id), requestKey(other.id), // another table
        cartKey(0), requestKey(0), // the draft of a new takeaway
        cartKey(table.id, managerId), requestKey(table.id, managerId), // another user, this table
        `noodle-shop.cart.v1.table.${table.id}`, `noodle-shop.order-request.v1.table.${table.id}`, // the customer's own
      ]
      for (const k of others) await (k.includes('order-request') ? putRequest(k) : putCart(k))
      const before = await Promise.all(others.map(saved))

      await openTable(table)
      await toCashConfirm()
      await button('ยืนยันรับเงิน 50 บาท').click()
      await expectPaidAndForgotten(table, 'cash')
      expect(await Promise.all(others.map(saved))).toEqual(before)
      await page.evaluate((keys) => keys.forEach((k) => localStorage.removeItem(k)), others)

      await customerOrder(table, [line(tea)])
      await page.goto(`/waiter/table/${table.id}/order/cart`)
      await expect(page.getByText(width === 390 ? 'ยังไม่มีอะไรในตะกร้า' : 'ยังไม่มีรายการ แตะเมนูเพื่อเริ่มสั่ง')).toBeVisible({ timeout: 30_000 })
      await expect(page.locator('.cc-line')).toHaveCount(0)
      await openTable(table)
      await pay().click()
      await expect(button('เงินสด')).toBeVisible()
    })

    test('3. transfer: the cart and the request id go', async () => {
      const table = await tableWithCart()
      await openTable(table)
      await toTransferConfirm()
      await expectKept(table, 'before confirming')
      await button('ยืนยันได้รับ 50 บาท').click()
      await expectPaidAndForgotten(table, 'transfer')
    })

    for (const [method, rpc, confirm] of [
      ['cash', CASH, 'ยืนยันรับเงิน 50 บาท'],
      ['transfer', TRANSFER, 'ยืนยันได้รับ 50 บาท'],
    ] as const) {
      test(`4. ${method}, the answer lost: kept while unsure; "ตรวจสอบ" finds it paid: gone`, async () => {
        const table = await tableWithCart()
        await openTable(table)
        await (method === 'cash' ? toCashConfirm() : toTransferConfirm())
        await page.route(rpc, async (route) => {
          await route.fetch()
          await route.abort()
        })
        await button(confirm).click()
        await expect(button('ตรวจสอบ')).toBeVisible()
        expect(await methods(table)).toEqual([method])
        await expectKept(table, 'unsure')
        await button('ตรวจสอบ').click()
        await expectPaidAndForgotten(table, method)
      })

      test(`5. ${method}, not received: the cart stays`, async () => {
        const table = await tableWithCart()
        await openTable(table)
        await pay().click()
        await page.keyboard.press('Escape')
        await expect(dialog()).toHaveCount(0)
        await expectKept(table, 'the warning closed')

        await (method === 'cash' ? toCashConfirm() : toTransferConfirm())
        await context.setOffline(true)
        await page.evaluate(() => window.dispatchEvent(new Event('offline')))
        await expect(button(confirm)).toBeDisabled()
        await expectKept(table, 'offline')
        await context.setOffline(false)
        await expect(button(confirm)).toBeEnabled({ timeout: 30_000 })

        // Lost before the database saw it: "ตรวจสอบ" finds the bill open.
        await page.route(rpc, (route) => route.abort())
        await button(confirm).click()
        await button('ตรวจสอบ').click()
        await expect(dialog()).toContainText('ยังไม่ได้รับเงิน')
        await expectKept(table, 'checked, not paid')
        await page.unroute(rpc)

        // Refused by the database.
        await page.route(rpc, (route) => route.fulfill({
          status: 400, contentType: 'application/json',
          body: JSON.stringify({ code: 'P0001', message: 'bill_total_changed', details: null, hint: null }),
        }))
        if (method === 'transfer') await button('ได้รับเงินแล้ว').click()
        await button(confirm).click()
        await expect(dialog()).toContainText(/ยอด(บิล)?เปลี่ยน/)
        await expectKept(table, 'refused')
        await button('กลับ').click()
        await expect(dialog()).toHaveCount(0)
        await expectKept(table, 'back')
        expect(await methods(table)).toEqual([])
      })
    }

    test('6. an order whose result is not known: the warning says to check first', async () => {
      const table = await tableWithCart()
      await openTable(table)
      await pay().click()
      await expect(dialog()).toContainText(MAYBE_SENT)
      await expect(dialog()).toContainText('ตรวจ')
      await expect(dialog()).toContainText(DELETED)
      await shot(`${width}-table-warning-unsure`)
    })

    test('7. nothing in the cart of this table: no warning', async () => {
      const table = await newTable()
      const other = await newTable()
      await staffOrder(table, [line(rice)])
      await putCart(cartKey(other.id))
      await openTable(table)
      await pay().click()
      await expect(button('เงินสด')).toBeVisible()
      await expect(dialog()).not.toContainText('ยังไม่ส่ง')
    })
  })
}

test('8. beside the menu: the same words, and paying empties the cart', async () => {
  await page.setViewportSize({ width: 1280, height: 844 })
  const table = await newTable()
  await staffOrder(table, [line(rice)])
  await putCart(cartKey(table.id))
  await page.goto(`/waiter/table/${table.id}/order`)
  await expect(page.locator('.wo-cart .cc-total')).toHaveText('100 บาท')
  // The order does not reach the database and the answer is lost.
  await page.route('**/rest/v1/rpc/waiter_place_order', (route) => route.abort())
  await page.locator('.wo-cart .cc-send').click()
  await expect(page.locator('.wo-cart')).toContainText('ไม่แน่ใจว่าส่งถึงครัวหรือยัง')
  await pay().click()
  await expect(dialog()).toContainText(DELETED)
  await expect(dialog()).toContainText(MAYBE_SENT)
  await button('เก็บเงินเฉพาะที่ส่งแล้ว').click()
  await button('โอน (พร้อมเพย์)').click()
  await button('ได้รับเงินแล้ว').click()
  await expectKept(table, 'before confirming')
  await button('ยืนยันได้รับ 50 บาท').click()
  await expectPaidAndForgotten(table, 'transfer')
})

test('9. the transfer is recorded after "back" was pressed: the cart still goes', async () => {
  await page.setViewportSize({ width: 390, height: 844 })
  const table = await tableWithCart()
  await page.goto('/waiter')
  await page.locator(`a[aria-label="${table.name}"]`).click()
  await expect(pay()).toBeEnabled({ timeout: 30_000 })
  await toTransferConfirm()
  let go = () => {}
  const gate = new Promise<void>((resolve) => (go = resolve))
  let asked = false
  await page.route(TRANSFER, async (route) => {
    asked = true
    await gate
    await route.continue()
  })
  await button('ยืนยันได้รับ 50 บาท').click()
  await expect.poll(() => asked).toBe(true)
  await page.goBack()
  await expect(page).toHaveURL(/\/waiter$/)
  await expectKept(table, 'no answer yet')
  go()
  await expect.poll(() => methods(table)).toEqual(['transfer'])
  await expect.poll(() => saved(cartKey(table.id))).toBeNull()
  expect(await saved(requestKey(table.id))).toBeNull()
})
