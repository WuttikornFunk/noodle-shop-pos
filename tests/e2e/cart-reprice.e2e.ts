// T2.4 (part 3, Q5ข): the cart is priced again when the cart page opens and when
// the user comes back to the tab, in real browsers against the LOCAL Supabase
// stack. Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
// The manager's changes go through SQL. Customer (no login) and waiter1, who
// share the cart page.
//   1. a new price shows when the cart page opens, before sending
//   2. and when the tab comes back; not again and again, never two at a time,
//      a failed one changes nothing, an empty cart asks nothing
//   3. a dish switched off shows "หมดแล้ว" when the cart page opens
//   4. an unsure send is not priced again: "ส่งออเดอร์" stays
//   5. the waiter: ordering for a table, and a new takeaway
//
// The menu row changed here is น้ำลำไย (one price, SPEC 6.5). It is put back
// after every test. If a run is killed half way: npm run db:reset.

/// <reference lib="dom" />

import { expect, test, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const ITEM = 'น้ำลำไย'
const PRICE_RPC = '**/rest/v1/rpc/price_cart'
const SEND_RPC = '**/rest/v1/rpc/customer_place_order'
/** More than the gap between two refreshes on return (RETURN_GAP_MS). */
const AFTER_GAP_MS = 3_300

type Row = { itemId: number; variantId: number; price: number }
type Table = { id: number; token: string; name: string }

let db: pg.Client
let row: Row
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

const setPrice = (price: number) => db.query('update public.menu_variants set price = $2 where id = $1', [row.variantId, price])
const setOnSale = (on: boolean) => db.query('update public.menu_items set is_available = $2 where id = $1', [row.itemId, on])

async function putBack(): Promise<void> {
  await setOnSale(true)
  await setPrice(row.price)
}

async function newTable(): Promise<Table> {
  const name = `โต๊ะ R${++tableCount}${Date.now().toString(36).slice(-3)}`
  const made = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9800) returning id`,
    [name],
  )
  const id = Number(made.id)
  madeTables.push(id)
  const { token } = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token, name }
}

async function orderCount(tableId: number): Promise<number> {
  const { n } = await oneRow<{ n: string }>(
    `select count(*) as n from public.orders o join public.bills b on b.id = o.bill_id where b.table_id = $1`,
    [tableId],
  )
  return Number(n)
}

const total = (page: Page) => page.locator('.cc-total')
const send = (page: Page) => page.locator('.cc-send')
const line = (page: Page) => page.locator('.cc-line').filter({ hasText: ITEM })

/** On a menu page: put one น้ำลำไย into the cart, through the dish page. */
async function addToCart(page: Page): Promise<void> {
  await page.locator('a.cm-card-link', { hasText: ITEM }).click()
  await page.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await expect(page.locator('.cm-cartbar-count')).toHaveText('ตะกร้า · 1 ชิ้น')
  // The cart bar has its price: the cart was priced with the old figure.
  await expect(page.locator('.cm-cartbar')).toContainText(`${row.price} บาท`)
}

async function openCart(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(page.getByRole('heading', { name: 'ตะกร้า' })).toBeVisible()
}

async function setVisibility(page: Page, state: 'visible' | 'hidden'): Promise<void> {
  await page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

async function leaveAndReturn(page: Page): Promise<void> {
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible')
}

function countPriceRequests(page: Page): () => number {
  let n = 0
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/rest/v1/rpc/price_cart')) n++
  })
  return () => n
}

test.beforeAll(async () => {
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
})

test.afterEach(async () => {
  await putBack()
})

test.afterAll(async () => {
  if (!db) return
  if (row) await putBack()
  if (madeTables.length > 0) {
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. a new price shows when the cart page opens, before sending', async ({ page }) => {
  const table = await newTable()
  await page.goto(`/t/${table.token}`)
  await addToCart(page)

  await setPrice(row.price + 2)
  await openCart(page)
  await expect(total(page)).toHaveText(`${row.price + 2} บาท`)
  await expect(line(page).locator('.cc-line-price')).toHaveText(`${row.price + 2} บาท`)
  await expect(send(page)).toBeEnabled()
  await send(page).click()
  await expect(page).toHaveURL(/\/sent$/)
  // The total shown was the one charged: no "ราคาปรับ" notice.
  await expect(page.getByText('ราคาปรับตามเมนูล่าสุด')).toHaveCount(0)
})

test('2. back to the tab: the new price, without asking too often', async ({ page }) => {
  const table = await newTable()
  const requests = countPriceRequests(page)
  await page.goto(`/t/${table.token}`)
  await expect(page.locator('a.cm-card-link', { hasText: ITEM })).toBeVisible()
  await leaveAndReturn(page)
  await page.waitForTimeout(500)
  expect(requests()).toBe(0) // an empty cart

  await addToCart(page)
  await openCart(page)
  await expect(total(page)).toHaveText(`${row.price} บาท`)

  await setPrice(row.price + 3)
  await page.waitForTimeout(AFTER_GAP_MS)
  let before = requests()
  for (let i = 0; i < 5; i++) await leaveAndReturn(page)
  await expect(total(page)).toHaveText(`${row.price + 3} บาท`)
  expect(requests()).toBe(before + 1)

  // A slow answer: the old total stays, and no second request goes out.
  await setPrice(row.price + 4)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  await page.route(PRICE_RPC, async (route) => {
    await held
    await route.continue()
  })
  await page.waitForTimeout(AFTER_GAP_MS)
  before = requests()
  await leaveAndReturn(page)
  await page.waitForTimeout(AFTER_GAP_MS)
  await leaveAndReturn(page)
  await expect(total(page)).toHaveText(`${row.price + 3} บาท`)
  await expect(send(page)).toBeEnabled()
  expect(requests()).toBe(before + 1)
  release()
  await expect(total(page)).toHaveText(`${row.price + 4} บาท`)
  await page.unroute(PRICE_RPC)

  // No network: what was there stays, no error text.
  await setPrice(row.price + 5)
  await page.route(PRICE_RPC, (route) => route.abort())
  await page.waitForTimeout(AFTER_GAP_MS)
  before = requests()
  await leaveAndReturn(page)
  await page.waitForTimeout(800)
  expect(requests()).toBe(before + 1)
  await expect(total(page)).toHaveText(`${row.price + 4} บาท`)
  await expect(page.getByText('คำนวณไม่สำเร็จ')).toHaveCount(0)
  await expect(send(page)).toBeEnabled()
})

test('3. a dish switched off shows "หมดแล้ว" when the cart page opens', async ({ page }) => {
  const table = await newTable()
  await page.goto(`/t/${table.token}`)
  await addToCart(page)

  await setOnSale(false)
  await openCart(page)
  await expect(line(page)).toHaveAttribute('data-refused', 'true')
  await expect(line(page).locator('.cc-reason')).toHaveText('หมดแล้ว')
  await expect(send(page)).toBeDisabled()
})

test('4. an unsure send is not priced again: "ส่งออเดอร์" stays', async ({ page }) => {
  const table = await newTable()
  await page.goto(`/t/${table.token}`)
  await addToCart(page)
  await openCart(page)
  await expect(send(page)).toBeEnabled()

  await page.route(SEND_RPC, async (route) => {
    await route.fetch() // reaches the database
    await route.abort() // the answer never comes back
  })
  await send(page).click()
  await expect(page.locator('.cc-send-msg')).toBeVisible()
  await page.unroute(SEND_RPC)

  await setOnSale(false)
  const requests = countPriceRequests(page)
  await page.waitForTimeout(AFTER_GAP_MS)
  await leaveAndReturn(page)
  await page.waitForTimeout(800)
  expect(requests()).toBe(0)
  await expect(send(page)).toBeEnabled()
  await send(page).click()
  await expect(page).toHaveURL(/\/sent$/)
  expect(await orderCount(table.id)).toBe(1)
})

test('5. the waiter: ordering for a table, and a new takeaway', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(WAITER1)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(/\/waiter$/)

  const table = await newTable()
  await page.goto(`/waiter/table/${table.id}/order`)
  await addToCart(page)
  await setPrice(row.price + 2)
  await openCart(page)
  await expect(total(page)).toHaveText(`${row.price + 2} บาท`)

  await setPrice(row.price + 3)
  await page.waitForTimeout(AFTER_GAP_MS)
  await leaveAndReturn(page)
  await expect(total(page)).toHaveText(`${row.price + 3} บาท`)

  await setOnSale(false)
  await page.waitForTimeout(AFTER_GAP_MS)
  await leaveAndReturn(page)
  await expect(line(page).locator('.cc-reason')).toHaveText('หมดแล้ว')
  await expect(send(page)).toBeDisabled()
  await putBack()

  // A new takeaway (name first). Nothing is sent, so no bill is opened.
  await page.goto('/waiter')
  await page.getByRole('button', { name: 'เปิดห่อกลับ', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox').fill('คุณบี')
  await dialog.getByRole('button', { name: 'เลือกอาหาร ›' }).click()
  await expect(page).toHaveURL(/\/waiter\/takeaway\/order$/)
  await addToCart(page)
  await setPrice(row.price + 4)
  await openCart(page)
  await expect(total(page)).toHaveText(`${row.price + 4} บาท`)
})
