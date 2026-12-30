// T2.4 (part 2): the manager's menu screen in real browsers against the LOCAL
// Supabase stack. Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
// Design: docs/design/manager-ui.md.
//
// One manager (manager1, 390px); a second tab of the same manager for
// menu_changed; the customer's QR page on another phone.
//   1. the link on /manager; kitchen and waiter get "ไม่มีสิทธิ์"
//   2. an item switched off here: the customer sees "หมด" and cannot order;
//      switched on again
//   3. a new price: a new order pays it, the bill made before keeps its total
//   4. changed in another tab first: "มีการแก้ก่อนหน้านี้ …"
//   5. offline: the red banner, no edit button; back online
//   6. the answer is lost (after / before the database): "ยังไม่ทราบ …",
//      "ลองอีกครั้ง"
//
// The menu row changed here is น้ำลำไย (one price, SPEC 6.5). It is put back
// after every test. If a run is killed half way: npm run db:reset.

/// <reference lib="dom" />

import { randomUUID } from 'node:crypto'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const MANAGER1 = 'noodle-shop+manager1@example.com'
const ITEM = 'น้ำลำไย'
const SET_PRICE = '**/rest/v1/rpc/manager_set_price'

type Row = { itemId: number; variantId: number; price: number }
type Table = { id: number; token: string }

let db: pg.Client
let row: Row
let context: BrowserContext
let manager: Page
const madeTables: number[] = []
let tableCount = 0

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

async function putBack(): Promise<void> {
  await db.query('update public.menu_items set is_available = true where id = $1', [row.itemId])
  await db.query('update public.menu_variants set price = $2, is_available = true where id = $1', [row.variantId, row.price])
}

async function current(): Promise<{ price: number; item_on: boolean }> {
  return oneRow(
    `select v.price, i.is_available as item_on
       from public.menu_variants v join public.menu_items i on i.id = v.item_id where v.id = $1`,
    [row.variantId],
  )
}

async function lastChangeId(): Promise<number> {
  return Number((await oneRow<{ id: string }>('select coalesce(max(id), 0) as id from public.menu_changes')).id)
}

async function changesSince(id: number): Promise<number> {
  return Number((await oneRow<{ n: string }>('select count(*) as n from public.menu_changes where id > $1', [id])).n)
}

async function newTable(): Promise<Table> {
  const name = `โต๊ะ G${++tableCount}${Date.now().toString(36).slice(-3)}`
  const made = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9700) returning id`,
    [name],
  )
  const id = Number(made.id)
  madeTables.push(id)
  const { token } = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token }
}

/** The customer's QR order (as anon). */
async function customerOrder(table: Table): Promise<void> {
  await db.query('begin')
  try {
    await db.query('set local role anon')
    await db.query('select public.customer_place_order($1, $2::jsonb, $3::uuid)', [
      table.token,
      JSON.stringify([{ item_id: row.itemId, variant_id: row.variantId, options: [], quantity: 1 }]),
      randomUUID(),
    ])
    await db.query('commit')
  } catch (e) {
    await db.query('rollback')
    throw e
  }
}

async function billTotal(tableId: number): Promise<number> {
  const { t } = await oneRow<{ t: number }>(
    `select public.bill_total(id) as t from public.bills where table_id = $1 and status = 'open'`,
    [tableId],
  )
  return Number(t)
}

async function logIn(page: Page, email: string, home: RegExp): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(email)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(home)
}

async function newPhone(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
}

const card = (page: Page) => page.getByRole('region', { name: ITEM, exact: true })
const itemSwitch = (page: Page) => page.getByRole('switch', { name: `เปิดขาย ${ITEM}`, exact: true })
const editPrice = (page: Page) => page.getByRole('button', { name: `ราคา / ทุน ${ITEM} ราคาเดียว`, exact: true })
const notice = (page: Page) => page.locator('.mg-notice')
const dialog = (page: Page) => page.getByRole('dialog')

/** The menu page, searched down to the test's item. */
async function openMenu(page: Page): Promise<void> {
  await page.goto('/manager/menu')
  await page.getByRole('searchbox').fill(ITEM)
  await expect(card(page)).toBeVisible()
}

async function toConfirm(page: Page, price: number): Promise<void> {
  await editPrice(page).click()
  await dialog(page).getByLabel('ราคาใหม่').fill(String(price))
  await dialog(page).getByRole('button', { name: 'ถัดไป' }).click()
  await expect(dialog(page)).toContainText(`→ ${price} บาท`)
  await expect(dialog(page)).toContainText('มีผลกับออเดอร์ใหม่เท่านั้น')
}

async function confirmPrice(page: Page): Promise<void> {
  await dialog(page).getByRole('button', { name: 'ยืนยัน' }).click()
  await expect(dialog(page)).toHaveCount(0)
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !password) {
    throw new Error('Missing in .env: SUPABASE_DB_URL / VITE_SUPABASE_URL / DEV_USER_PASSWORD (see .env.example)')
  }
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  const found = await oneRow<{ item_id: string; variant_id: string; price: number }>(
    `select i.id as item_id, v.id as variant_id, v.price
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = $1 and v.name = 'ราคาเดียว'`,
    [ITEM],
  )
  row = { itemId: Number(found.item_id), variantId: Number(found.variant_id), price: found.price }
  context = await newPhone(browser)
  manager = await context.newPage()
  await logIn(manager, MANAGER1, /\/manager$/)
})

test.afterEach(async () => {
  await context.setOffline(false)
  await manager.unroute(SET_PRICE)
  await putBack()
})

test.afterAll(async () => {
  await context?.close()
  if (!db) return
  if (row) await putBack()
  if (madeTables.length > 0) {
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. the link on /manager; kitchen and waiter may not open the page', async ({ browser }) => {
  await manager.goto('/manager')
  await manager.getByRole('link', { name: 'จัดการเมนู' }).click()
  await expect(manager).toHaveURL(/\/manager\/menu$/)
  await expect(manager.getByRole('heading', { level: 1 })).toHaveText('จัดการเมนู')
  await expect(manager.locator('.mg-card').first()).toBeVisible()

  for (const [email, home] of [
    ['noodle-shop+kitchen1@example.com', /\/kitchen$/],
    ['noodle-shop+waiter1@example.com', /\/waiter$/],
  ] as const) {
    const other = await newPhone(browser)
    const page = await other.newPage()
    await logIn(page, email, home)
    await page.goto('/manager/menu')
    await expect(page.getByRole('heading', { name: 'ไม่มีสิทธิ์เข้าหน้านี้' })).toBeVisible()
    await expect(page.locator('.mg-card')).toHaveCount(0)
    await other.close()
  }
})

test('2. switched off here: the customer sees "หมด" and cannot order; switched on again', async ({ browser }) => {
  const table = await newTable()
  const phone = await newPhone(browser)
  const customer = await phone.newPage()

  await openMenu(manager)
  await expect(itemSwitch(manager)).toHaveAttribute('aria-checked', 'true')
  await itemSwitch(manager).click()
  await expect(notice(manager)).toContainText('บันทึกแล้ว')
  await expect(notice(manager)).toContainText('ออเดอร์ที่ส่งแล้วไม่ถูกยกเลิก')
  await expect(itemSwitch(manager)).toHaveAttribute('aria-checked', 'false')
  await expect(card(manager)).toContainText('ปิดอยู่ (ลูกค้าเห็นว่าหมด)')
  await expect(card(manager)).toContainText('แก้ล่าสุด: ผู้จัดการ 1')
  expect((await current()).item_on).toBe(false)

  await customer.goto(`/t/${table.token}`)
  const dish = customer.locator('.cm-card', { hasText: ITEM })
  await expect(dish).toContainText('หมดแล้ววันนี้')
  await expect(dish.locator('a')).toHaveCount(0)
  await customer.goto(`/t/${table.token}/item/${row.itemId}`)
  await expect(customer.getByText('รายการนี้หมดแล้ว')).toBeVisible()
  await expect(customer.locator('.cd-add')).toHaveCount(0)

  // "เฉพาะที่ปิด" finds it again.
  await manager.getByRole('searchbox').fill('')
  await manager.getByRole('checkbox', { name: 'เฉพาะที่ปิด' }).check()
  await expect(manager.locator('.mg-card')).toHaveCount(1)
  await itemSwitch(manager).click()
  await expect(notice(manager)).toContainText('บันทึกแล้ว')
  await expect(manager.locator('.mg-card')).toHaveCount(0)
  expect((await current()).item_on).toBe(true)

  await customer.goto(`/t/${table.token}`)
  await expect(customer.locator('.cm-card', { hasText: ITEM })).toContainText(`${row.price} บาท`)
  await phone.close()
})

test('3. a new price: a new order pays it, the bill made before does not change', async ({ browser }) => {
  const before = await newTable()
  await customerOrder(before)
  expect(await billTotal(before.id)).toBe(row.price)
  const price = row.price + 2

  await openMenu(manager)
  await toConfirm(manager, price)
  await expect(dialog(manager)).toContainText(`${ITEM} ราคาเดียว: ${row.price} → ${price} บาท`)
  await confirmPrice(manager)
  await expect(notice(manager)).toContainText('บันทึกแล้ว')
  await expect(card(manager)).toContainText(`${price} บาท`)
  expect((await current()).price).toBe(price)

  const table = await newTable()
  const phone = await newPhone(browser)
  const customer = await phone.newPage()
  await customer.goto(`/t/${table.token}`)
  await customer.locator('a.cm-card-link', { hasText: ITEM }).click()
  await customer.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await customer.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(customer.locator('.cc-total')).toHaveText(`${price} บาท`)
  await customer.locator('.cc-send').click()
  await expect(customer).toHaveURL(/\/sent$/)
  expect(await billTotal(table.id)).toBe(price)
  expect(await billTotal(before.id)).toBe(row.price)
  await phone.close()
})

test('4. changed in another tab first: menu_changed, nothing saved, the current price shown', async () => {
  const second = await context.newPage()
  await openMenu(manager)
  await toConfirm(manager, row.price + 3)

  await openMenu(second)
  await toConfirm(second, row.price + 1)
  await confirmPrice(second)
  await expect(notice(second)).toContainText('บันทึกแล้ว')

  await confirmPrice(manager)
  await expect(notice(manager)).toContainText('มีการแก้ก่อนหน้านี้ ตรวจค่าปัจจุบันแล้วลองใหม่')
  await expect(notice(manager)).not.toContainText('บันทึกแล้ว')
  await expect(card(manager)).toContainText(`${row.price + 1} บาท`)
  expect((await current()).price).toBe(row.price + 1)
  await second.close()
})

test('5. offline: the red banner and no edit button; back online', async () => {
  await openMenu(manager)
  await context.setOffline(true)
  await expect(manager.locator('.wt-banner')).toBeVisible()
  await expect(itemSwitch(manager)).toBeDisabled()
  await expect(editPrice(manager)).toBeDisabled()
  await context.setOffline(false)
  await expect(manager.locator('.wt-banner')).toHaveCount(0)
  await expect(itemSwitch(manager)).toBeEnabled()
  await expect(editPrice(manager)).toBeEnabled()
})

test('6. the answer is lost: never "saved", the value read again, "ลองอีกครั้ง"', async () => {
  const price = row.price + 4
  await openMenu(manager)
  const since = await lastChangeId()

  // After the database: the change is there, the answer is not.
  await manager.route(SET_PRICE, async (route) => {
    await route.fetch()
    await route.abort()
  })
  await toConfirm(manager, price)
  await confirmPrice(manager)
  await expect(notice(manager)).toContainText('ยังไม่ทราบว่าบันทึกหรือไม่')
  await expect(notice(manager)).not.toContainText('บันทึกแล้ว')
  await expect(card(manager)).toContainText(`${price} บาท`)
  await manager.unroute(SET_PRICE)
  await notice(manager).getByRole('button', { name: 'ลองอีกครั้ง' }).click()
  await expect(notice(manager)).toContainText('บันทึกแล้ว')
  expect(await changesSince(since)).toBe(1)

  // Before the database: nothing changed until "ลองอีกครั้ง".
  await manager.route(SET_PRICE, (route) => route.abort())
  await toConfirm(manager, row.price)
  await confirmPrice(manager)
  await expect(notice(manager)).toContainText('ยังไม่ทราบว่าบันทึกหรือไม่')
  await expect(card(manager)).toContainText(`${price} บาท`)
  expect((await current()).price).toBe(price)
  await manager.unroute(SET_PRICE)
  await notice(manager).getByRole('button', { name: 'ลองอีกครั้ง' }).click()
  await expect(notice(manager)).toContainText('บันทึกแล้ว')
  await expect(card(manager)).toContainText(`${row.price} บาท`)
  expect((await current()).price).toBe(row.price)
})
