// T6.3 (part 3a, review): entering a table page acknowledges its new order only
// once the page has loaded and shows it. LOCAL Supabase stack.
// Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
// One waiter phone (waiter1); the customer orders through SQL as anon. Tests
// run in order and share the page; each leaves nothing unread.
//   1. offline, then entering the table: "ยังเชื่อมต่อไม่ได้", still
//      unacknowledged; back online, the page loads -> acknowledged
//   2. the table's load fails while online: stays; "ลองใหม่" works ->
//      acknowledged
//   3. the page is open and drops before it has the new order: stays under
//      the "หลุด" banner; the next good load -> acknowledged
//   4. "รับทราบ" works while offline
//
// Tables made here are switched off in afterAll.

/// <reference lib="dom" />

import { randomUUID } from 'node:crypto'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const TABLE_RPC = '**/rest/v1/rpc/waiter_get_table'
const APP_TITLE = 'เส้นอ้วนข้าวอ้วน'

type Table = { id: number; token: string; name: string }

let db: pg.Client
let waiterId: string
let context: BrowserContext
let waiter: Page
let tea: { item_id: number; variant_id: number }
const madeTables: number[] = []
let tableCount = 0

test.describe.configure({ mode: 'serial' })

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

async function newTable(): Promise<Table> {
  const name = `โต๊ะ S${++tableCount}${Date.now().toString(36).slice(-3)}`
  const row = await db.query<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9500) returning id`,
    [name],
  )
  const id = Number(row.rows[0].id)
  madeTables.push(id)
  const token = (await db.query<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])).rows[0].token
  return { id, token, name }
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
      JSON.stringify([{ ...tea, options: [], quantity: 1 }]),
      randomUUID(),
    ])
    await db.query('commit')
    return Number(r.rows[0].j.order_id)
  } catch (e) {
    await db.query('rollback')
    throw e
  }
}

const bar = (page: Page) => page.locator('.wa-bar')
const barText = (page: Page) => page.locator('.wa-text')
const card = (page: Page, table: Table) => page.locator(`a.wt-card[data-table-id="${table.id}"]`)
const text = (table: Table) => `ออเดอร์ใหม่: ${table.name}`

async function remembered(page: Page): Promise<number[]> {
  const value = await page.evaluate((k) => localStorage.getItem(k), `noodle-shop.staff.v1.user.${waiterId}.acked-orders`)
  return value === null ? [] : (JSON.parse(value) as number[])
}

async function toCards(page: Page): Promise<void> {
  await page.goto('/waiter')
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
}

/** On the cards, with an alert for a table that had no bill. */
async function alertOnCards(table: Table): Promise<number> {
  await toCards(waiter)
  const orderId = await customerOrder(table)
  await expect(barText(waiter)).toHaveText(text(table), { timeout: 15_000 })
  await expect(card(waiter, table)).toHaveClass(/wt-card--new/)
  return orderId
}

async function stillUnread(table: Table, orderId: number): Promise<void> {
  await waiter.waitForTimeout(700)
  await expect(barText(waiter)).toHaveText(text(table))
  await expect(waiter).toHaveTitle('(1) ออเดอร์ใหม่')
  expect(await remembered(waiter)).not.toContain(orderId)
}

async function acknowledged(orderId: number): Promise<void> {
  await expect(bar(waiter)).toHaveCount(0, { timeout: 15_000 })
  await expect(waiter).toHaveTitle(APP_TITLE)
  expect(await remembered(waiter)).toContain(orderId)
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !password) {
    throw new Error('Missing in .env: SUPABASE_DB_URL / VITE_SUPABASE_URL / DEV_USER_PASSWORD (see .env.example)')
  }
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  waiterId = (await db.query<{ id: string }>('select id from auth.users where email = $1', [WAITER1])).rows[0].id
  const row = await db.query<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id from public.menu_variants v
       join public.menu_items i on i.id = v.item_id where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
  )
  tea = { item_id: Number(row.rows[0].item_id), variant_id: Number(row.rows[0].variant_id) }
  context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
  waiter = await context.newPage()
  await waiter.goto('/login')
  await waiter.getByLabel('อีเมล').fill(WAITER1)
  await waiter.getByLabel('รหัสผ่าน').fill(password)
  await waiter.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(waiter).toHaveURL(/\/waiter$/)
  // The first answer is remembered silently before any test orders.
  await expect
    .poll(() => waiter.evaluate((k) => localStorage.getItem(k), `noodle-shop.staff.v1.user.${waiterId}.acked-orders`), {
      timeout: 30_000,
    })
    .not.toBeNull()
})

test.afterAll(async () => {
  await context?.close()
  if (!db) return
  if (madeTables.length > 0) {
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. offline, then entering the table: not acknowledged until the page loads', async () => {
  const table = await newTable()
  const orderId = await alertOnCards(table)

  await context.setOffline(true)
  await card(waiter, table).click()
  await expect(waiter.locator('.wt-retry')).toBeVisible({ timeout: 15_000 })
  await stillUnread(table, orderId)

  await context.setOffline(false)
  await expect(waiter.locator('.wt-total')).toBeVisible({ timeout: 30_000 })
  await acknowledged(orderId)
})

test('2. the table does not load: stays; "ลองใหม่" loads it -> acknowledged', async () => {
  const table = await newTable()
  const orderId = await alertOnCards(table)

  await waiter.route(TABLE_RPC, (route) => route.abort())
  await card(waiter, table).click()
  await expect(waiter.locator('.wt-retry')).toBeVisible({ timeout: 15_000 })
  await stillUnread(table, orderId)

  await waiter.unroute(TABLE_RPC)
  await waiter.locator('.wt-retry').click()
  await expect(waiter.locator('.wt-total')).toBeVisible()
  await acknowledged(orderId)
})

test('3. the page drops before it has the new order: stays until a good load', async () => {
  const table = await newTable()
  const first = await alertOnCards(table)
  await card(waiter, table).click()
  await expect(waiter.locator('.wt-total')).toBeVisible()
  await acknowledged(first)

  await waiter.route(TABLE_RPC, (route) => route.abort())
  const second = await customerOrder(table)
  await expect(waiter.locator('.wt-banner')).toBeVisible({ timeout: 15_000 })
  await expect(barText(waiter)).toHaveText(text(table), { timeout: 15_000 })
  await stillUnread(table, second)

  await waiter.unroute(TABLE_RPC)
  await waiter.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(waiter.locator('.wt-banner')).toHaveCount(0, { timeout: 15_000 })
  await acknowledged(second)
})

test('4. "รับทราบ" works while offline', async () => {
  const table = await newTable()
  const orderId = await alertOnCards(table)

  await context.setOffline(true)
  await card(waiter, table).click()
  await expect(waiter.locator('.wt-retry')).toBeVisible({ timeout: 15_000 })
  await stillUnread(table, orderId)
  await waiter.getByRole('button', { name: 'รับทราบ', exact: true }).click()
  await acknowledged(orderId)
  await context.setOffline(false)
})
