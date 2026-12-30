// T7.4 (part 2): the bill page on the waiter's table page, in real browsers
// against the LOCAL Supabase stack. Design: docs/design/waiter-ui.md 11.1.
// Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
// Browser contexts: the waiter (waiter1, 390px) and the kitchen (kitchen1).
// The customer, the payment and the void act through SQL with their own
// identity (customer_place_order as anon; record_payment / void_payment,
// the internal functions, as postgres with waiter1 / manager1 as actor).
// Tests run in order and share table A.
//   1. a customer round (QR) and a waiter round: "ลูกค้าสั่ง" without a
//      name, "พนักงานสั่ง · เด็กเสิร์ฟ 1"; no voided box
//   2. paid in cash by waiter1, voided by manager1 -> the box: amount,
//      received / change, who received and when, who voided and when, the
//      reason, the total now; every figure from the database
//   3. paid again by transfer, voided again -> two rows, in time order
//   4. more ordered after the voids: the amount when received and the total
//      now are both shown (the database's values)
//   5. the kitchen (kitchen1) shows no staff name and no money
//   6. 1280px; 390px has no sideways scroll
//
// Open bills left by earlier runs on switched-off test tables are cancelled
// in beforeAll (local database only). Tables made here are switched off in
// afterAll. Screenshots: out/t74-*.png (out/ is not committed).

/// <reference lib="dom" />

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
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

type Ids = { item_id: number; variant_id: number }
type Table = { id: number; token: string; name: string }
type PaymentRow = {
  amount_due: number
  cash_received: number | null
  change_given: number | null
  received_by_name: string
  received_clock: string
  voided_by_name: string
  voided_clock: string
  void_reason: string
}

let db: pg.Client
let waiterId: string
let managerId: string
const madeTables: number[] = []
let waiterContext: BrowserContext
let kitchenContext: BrowserContext
let waiter: Page
let kitchen: Page
let tea: Ids
let kaprao: Ids

let tableA: Table
let a1: number // round 1 (customer)
let a2: number // round 2 (waiter1)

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

async function newTable(): Promise<Table> {
  const name = `โต๊ะ B${Date.now().toString(36).slice(-4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9300) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = (await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])).token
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

async function staffOrder(table: Table, lines: unknown[]): Promise<number> {
  const rows = await asStaff<{ order_id: string }>(waiterId, 'select order_id from public.staff_place_order($1, $2::jsonb)', [
    table.id,
    JSON.stringify(lines),
  ])
  return Number(rows[0].order_id)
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

async function billOf(table: Table): Promise<number> {
  return Number((await oneRow<{ id: string }>(`select id from public.bills where table_id = $1 and status = 'open'`, [table.id])).id)
}

async function billTotal(table: Table): Promise<number> {
  return Number((await oneRow<{ t: number }>('select public.bill_total($1) as t', [await billOf(table)])).t)
}

/** record_payment then void_payment (internal functions, as postgres): the payment id. */
async function payAndVoid(table: Table, method: 'cash' | 'transfer', cash: number | null, by: string, reason: string): Promise<number> {
  const bill = await billOf(table)
  const total = await billTotal(table)
  const paid = await oneRow<{ payment_id: string }>('select payment_id from public.record_payment($1, $2, $3, $4::uuid, $5)', [
    bill,
    method,
    cash,
    by,
    total,
  ])
  await db.query('select public.void_payment($1, $2, $3::uuid)', [paid.payment_id, reason, managerId])
  return Number(paid.payment_id)
}

/** The payment row as the screen should show it (clock in Asia/Bangkok). */
async function paymentRow(id: number): Promise<PaymentRow> {
  return oneRow<PaymentRow>(
    `select amount_due, cash_received, change_given, received_by_name,
            to_char(received_at at time zone 'Asia/Bangkok', 'HH24:MI') as received_clock,
            voided_by_name, to_char(voided_at at time zone 'Asia/Bangkok', 'HH24:MI') as voided_clock, void_reason
       from public.payments where id = $1`,
    [id],
  )
}

function expectedTexts(p: PaymentRow): string[] {
  const amount =
    p.cash_received === null
      ? `โอน ${p.amount_due} บาท`
      : `เงินสด ${p.amount_due} บาท · รับ ${p.cash_received} · ทอน ${p.change_given}`
  return [
    'ยกเลิกการรับเงิน',
    amount,
    `รับเงินโดย ${p.received_by_name} · ${p.received_clock}`,
    `เหตุผล: ${p.void_reason}`,
    `ยกเลิกโดย ${p.voided_by_name} · ${p.voided_clock}`,
  ]
}

async function rowTexts(page: Page): Promise<string[][]> {
  return page
    .locator('.wt-voided-row')
    .evaluateAll((rows) => rows.map((r) => Array.from(r.children).map((c) => (c.textContent ?? '').trim())))
}

async function shot(page: Page, name: string, width = 390): Promise<void> {
  const h = await page.evaluate(() => document.documentElement.scrollHeight)
  const height = width === 390 ? 844 : 900
  await page.setViewportSize({ width, height: Math.max(height, h) })
  await page.waitForTimeout(250)
  await page.screenshot({ path: `${OUT}/${name}` })
  await page.setViewportSize({ width, height })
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

/** Make the page load again now (the 'online' event loads at once). */
async function nudge(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
}

async function openTable(page: Page, table: Table): Promise<void> {
  await page.goto(`/waiter/table/${table.id}`)
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('.wt-total')).toBeVisible()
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

  await db.query(
    `select public.cancel_bill(b.id, 'e2e: left by an earlier run', $1::uuid)
       from public.bills b join public.tables t on t.id = b.table_id
      where b.status = 'open' and not t.is_active`,
    [managerId],
  )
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

test('1. a customer round has no name; the waiter round says "พนักงานสั่ง · เด็กเสิร์ฟ 1"; no voided box', async () => {
  tableA = await newTable()
  a1 = await customerOrder(tableA, [line(tea)])
  a2 = await staffOrder(tableA, [line(kaprao), line(tea)])
  await openTable(waiter, tableA)
  await expect(waiter.locator('.wt-round-title')).toHaveText([
    /^รอบที่ 1 · สั่ง \d\d:\d\d · ลูกค้าสั่ง$/,
    /^รอบที่ 2 · สั่ง \d\d:\d\d · พนักงานสั่ง · เด็กเสิร์ฟ 1$/,
  ])
  const name = await oneRow<{ n: string }>('select created_by_name as n from public.orders where id = $1', [a2])
  expect(name.n).toBe('เด็กเสิร์ฟ 1')
  await expect(waiter.locator('.wt-total')).toHaveText(`ยอดรวม ${await billTotal(tableA)} บาท`)
  await expect(waiter.locator('.wt-voided')).toHaveCount(0)
  await shot(waiter, 't74-390-table-staff.png')
})

let pay1: number

test('2. paid in cash and voided: the box shows amount, received / change, who and when, the reason, the total now', async () => {
  pay1 = await payAndVoid(tableA, 'cash', 500, waiterId, 'กดผิดโต๊ะ')
  await nudge(waiter)
  await expect(waiter.locator('.wt-voided')).toBeVisible({ timeout: 15_000 })
  await expect(waiter.locator('.wt-voided-title')).toHaveText('การรับเงินที่ถูกยกเลิก')
  const p = await paymentRow(pay1)
  expect([p.received_by_name, p.voided_by_name, p.cash_received]).toEqual(['เด็กเสิร์ฟ 1', 'ผู้จัดการ 1', 500])
  expect(await rowTexts(waiter)).toEqual([expectedTexts(p)])
  const total = await billTotal(tableA)
  await expect(waiter.locator('.wt-voided-footer')).toHaveText(`บิลนี้กลับมาเปิดแล้ว ต้องเก็บเงินใหม่ · ยอดรวมตอนนี้ ${total} บาท`)
  await expect(waiter.locator('.wt-total')).toHaveText(`ยอดรวม ${total} บาท`)
  // the box sits under the total box, before round 1
  const order = await waiter
    .locator('.wt-main > *')
    .evaluateAll((els) => els.map((e) => e.className.split(' ')[0]))
  expect(order.indexOf('wt-voided')).toBe(order.indexOf('wt-totalbox') + 1)
  expect(order.indexOf('wt-voided')).toBeLessThan(order.indexOf('wt-round'))
  await shot(waiter, 't74-390-voided.png')
})

test('3. voided twice: both payments, in time order', async () => {
  const pay2 = await payAndVoid(tableA, 'transfer', null, managerId, 'โอนเข้าบัญชีผิด')
  await nudge(waiter)
  await expect(waiter.locator('.wt-voided-row')).toHaveCount(2, { timeout: 15_000 })
  const order = await db.query<{ id: string }>(
    'select id from public.payments where bill_id = $1 order by received_at, id',
    [await billOf(tableA)],
  )
  expect(order.rows.map((r) => Number(r.id))).toEqual([pay1, pay2])
  expect(await rowTexts(waiter)).toEqual([expectedTexts(await paymentRow(pay1)), expectedTexts(await paymentRow(pay2))])
  await shot(waiter, 't74-390-voided-twice.png')
})

test('4. more ordered after the voids: the amount when received and the total now are both shown', async () => {
  const before = await billTotal(tableA)
  await staffOrder(tableA, [line(kaprao)])
  const after = await billTotal(tableA)
  expect(after).not.toBe(before)
  await nudge(waiter)
  await expect(waiter.locator('.wt-total')).toHaveText(`ยอดรวม ${after} บาท`, { timeout: 15_000 })
  await expect(waiter.locator('.wt-voided-footer')).toHaveText(`บิลนี้กลับมาเปิดแล้ว ต้องเก็บเงินใหม่ · ยอดรวมตอนนี้ ${after} บาท`)
  const p = await paymentRow(pay1)
  expect(p.amount_due).toBe(before)
  await expect(waiter.locator('.wt-voided-amount').first()).toHaveText(
    `เงินสด ${p.amount_due} บาท · รับ ${p.cash_received} · ทอน ${p.change_given}`,
  )
})

test('5. the kitchen shows no staff name and no money', async () => {
  const card = kitchen.locator(`article[data-order-id="${a2}"]`)
  await expect(card).toBeVisible({ timeout: 15_000 })
  await expect(kitchen.locator(`article[data-order-id="${a1}"]`)).toBeVisible()
  const text = (await kitchen.locator('body').innerText()).replace(/\s+/g, ' ')
  for (const word of ['เด็กเสิร์ฟ 1', 'ผู้จัดการ 1', 'พนักงานสั่ง', 'บาท', 'เงินสด', 'โอน', 'ทอน', 'รับเงิน', 'ยกเลิกการรับเงิน']) {
    expect(text, word).not.toContain(word)
  }
})

test('6. 1280px; 390px has no sideways scroll', async () => {
  expect(await waiter.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
  await shot(waiter, 't74-1280-table.png', 1280)
  await expect(waiter.locator('.wt-voided-row')).toHaveCount(2)
  await waiter.setViewportSize({ width: 390, height: 844 })
})
