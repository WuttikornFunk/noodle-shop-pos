// T7.1 (part 2): the waiter screen in real browsers against the LOCAL Supabase stack.
// Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
// Browser contexts: the waiter (waiter1, 390px) and the kitchen (kitchen1).
// The "other phone" (manager1) and the customer act through SQL with their
// own identity (staff functions as that user; customer_place_order as anon).
// Tests run in order and share the waiter page.
//   1. cards: one per open bill, total = bill_total; open a table: rounds,
//      total = bill_total
//   2. cancel a dish with a reason: Esc closes (focus back), "สั่งผิด" +
//      text; the total drops to the database's figure; reason / name / time
//      shown; the kitchen shows "ยกเลิก" without a reload
//   3. after the kitchen started: C2 warning; "อื่นๆ" empty or spaces only
//      cannot be confirmed; the "ยกเลิกหลังครัวเริ่มทำ" tag
//   4. cancel a whole round
//   5. another phone cancelled first: "รายการนี้ถูกยกเลิกไปแล้ว", the real
//      canceller's name
//   6. offline: banner, confirm disabled; a customer orders meanwhile; back
//      online -> the new round appears without a reload
//   7. the answer of a cancel is lost: "ไม่แน่ใจ…", never "ยกเลิกแล้ว";
//      "ตรวจสอบ" -> cancelled (it had reached the database) / still active
//      (it had not; confirm again works)
//   8. the bill is paid / cancelled while the table is open -> "โต๊ะนี้ไม่มี
//      บิลเปิดอยู่" after the next load; the card leaves /waiter
//   9. the app opened with no connection to Supabase -> "ยังเชื่อมต่อไม่ได้";
//      the connection back -> the cards
//  10. 1280px
//
// Open bills left by earlier runs on switched-off test tables are cancelled
// in beforeAll (local database only; rows are never deleted), so the card
// page shows this run's tables. Tables made here are switched off in
// afterAll. Screenshots: out/t71-*.png (out/ is not committed).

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
const CANCEL_ITEM_RPC = '**/rest/v1/rpc/staff_cancel_order_item'

type Ids = { item_id: number; variant_id: number }
type Table = { id: number; token: string; name: string }

let db: pg.Client
let waiterId: string
let kitchenId: string
let managerId: string
const madeTables: number[] = []
let waiterContext: BrowserContext
let kitchenContext: BrowserContext
let waiter: Page
let kitchen: Page
let tea: Ids
let kaprao: Ids
let rice: Ids
let soup: Ids

// Table A carries tests 1-7.
let tableA: Table
let a1: number // round 1 (customer): rice + tea x2
let a2: number // round 2 (waiter): kaprao + soup + tea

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
  const name = `${label} W${++tableCount}${Date.now().toString(36).slice(-3)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, $2, 9200) returning id`,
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

/** The customer's QR order (customer_place_order as anon); one per table per 10 s. */
async function customerOrder(table: Table, lines: unknown[]): Promise<number> {
  await db.query(
    `update public.customer_order_requests set created_at = created_at - interval '11 seconds' where table_id = $1`,
    [table.id],
  )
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

async function dishes(orderId: number): Promise<number[]> {
  const r = await db.query<{ id: string }>('select id from public.order_items where order_id = $1 order by id', [orderId])
  return r.rows.map((x) => Number(x.id))
}

async function cancelReason(itemId: number): Promise<string | null> {
  return (await oneRow<{ r: string | null }>('select cancel_reason as r from public.order_items where id = $1', [itemId])).r
}

function item(page: Page, id: number): Locator {
  return page.locator(`li[data-item-id="${id}"]`)
}

function round(page: Page, orderId: number): Locator {
  return page.locator(`section[data-order-id="${orderId}"]`)
}

function exactButton(scope: Page | Locator, name: string): Locator {
  return scope.getByRole('button', { name, exact: true })
}

async function shot(page: Page, name: string, width = 390): Promise<void> {
  const h = await page.evaluate(() => document.documentElement.scrollHeight)
  const height = width === 390 ? 844 : 900
  await page.setViewportSize({ width, height: Math.max(height, h) })
  await page.waitForTimeout(250)
  await page.screenshot({ path: `${OUT}/${name}` })
  await page.setViewportSize({ width, height })
}

/** A screenshot of the viewport only (a fixed sheet / bar stays in view). */
async function shotView(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(250)
  await page.screenshot({ path: `${OUT}/${name}` })
}

async function noHorizontalScroll(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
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

/** Make the page load again now (the 'online' event loads at once; no 30 s wait). */
async function nudge(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
}

async function openTable(page: Page, table: Table): Promise<void> {
  await page.goto(`/waiter/table/${table.id}`)
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('.wt-total')).toBeVisible()
}

async function expectTotal(page: Page, table: Table): Promise<void> {
  await expect(page.locator('.wt-total')).toHaveText(`ยอดรวม ${await billTotal(table)} บาท`, { timeout: 15_000 })
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !password) {
    throw new Error('Missing in .env: SUPABASE_DB_URL / VITE_SUPABASE_URL / DEV_USER_PASSWORD (see .env.example)')
  }
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  waiterId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [WAITER1])).id
  kitchenId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [KITCHEN1])).id
  managerId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [MANAGER1])).id
  tea = await variant('ชาไทย', 'ราคาเดียว')
  kaprao = await variant('กะเพรา', 'หมูสับ')
  rice = await variant('ข้าวไก่ตุ๋น', 'ธรรมดา')
  soup = await variant('เกาเหลาไก่ตุ๋น', 'ธรรมดา')

  // Open bills of earlier runs on switched-off test tables -> cancelled.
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

test('1. cards per open bill (total = bill_total); the table page: rounds, total = bill_total', async () => {
  tableA = await newTable()
  const home = await newTable('takeaway', 'ห่อกลับ')
  a1 = await customerOrder(tableA, [line(rice), line(tea, 2)])
  a2 = await staffOrder(tableA, [line(kaprao), line(soup), line(tea)])
  await staffOrder(home, [{ ...line(kaprao), dining: 'takeaway' }])
  await asStaff(kitchenId, `select public.kitchen_set_status($1, 'pending', 'cooking')`, [a1])
  const empty = await newTable() // no bill: no card

  await waiter.goto('/waiter')
  await expect(waiter.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
  const cardA = waiter.locator(`a[aria-label="${tableA.name}"]`)
  await expect(cardA).toBeVisible()
  await expect(cardA.locator('.wt-card-total')).toHaveText(`${await billTotal(tableA)} บาท`)
  await expect(cardA.locator('.wt-card-dishes')).toHaveText('6 ชิ้น')
  await expect(cardA.locator('.wt-chip')).toHaveText(['รอทำ 1', 'กำลังทำ 1'])
  await expect(cardA.locator('.wt-card-time')).toContainText(/^เปิดบิล \d\d:\d\d · สั่งล่าสุด \d\d:\d\d/)
  const cardHome = waiter.locator(`a[aria-label="${home.name}"]`)
  // the tag only when the name does not say it already
  await expect(cardHome.locator('.wt-tag--takeaway')).toHaveCount(home.name.includes('ห่อกลับ') ? 0 : 1)
  await expect(waiter.locator(`a[aria-label="${empty.name}"]`)).toHaveCount(0)
  await expect(waiter.locator('.wt-heading')).toHaveText(/^โต๊ะที่เปิดบิล \(\d+\)$/)
  expect(await noHorizontalScroll(waiter)).toBe(true)
  await shot(waiter, 't71-390-tables.png')

  await cardA.click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${tableA.id}$`))
  await expect(waiter.locator('.wt-title--table')).toHaveText(tableA.name)
  await expectTotal(waiter, tableA)
  await expect(waiter.locator('.wt-round-title')).toHaveText([
    /^รอบที่ 1 · สั่ง \d\d:\d\d · ลูกค้าสั่ง$/,
    /^รอบที่ 2 · สั่ง \d\d:\d\d · พนักงานสั่ง · เด็กเสิร์ฟ 1$/,
  ])
  await expect(waiter.locator('.wt-status')).toHaveText(['กำลังทำ', 'รอทำ'])
  // Each line shows its line_total from the database.
  const [riceId] = await dishes(a1)
  const lt = await oneRow<{ t: number }>('select line_total as t from public.order_item_prices where order_item_id = $1', [riceId])
  await expect(item(waiter, riceId).locator('.wt-line-total')).toHaveText(String(lt.t))
  await expect(exactButton(round(waiter, a2), 'ยกเลิกทั้งรอบ')).toBeVisible()
  expect(await noHorizontalScroll(waiter)).toBe(true)
})

test('2. cancel a dish with a reason: total from the database, reason / name / time, the kitchen shows "ยกเลิก"', async () => {
  const [, , teaId] = await dishes(a2)
  const before = await billTotal(tableA)
  const open = exactButton(item(waiter, teaId), 'ยกเลิก')

  // Esc closes the dialog and gives the focus back.
  await open.click()
  const dialog = waiter.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute('aria-modal', 'true')
  await expect(dialog.getByRole('heading')).toHaveText('ยกเลิก ชาไทย × 1')
  await expect(dialog.getByRole('radio', { name: 'ลูกค้าเปลี่ยนใจ' })).toBeFocused()
  await expect(dialog.getByRole('radiogroup')).toBeVisible()
  await expect(dialog.getByText('ครัวเริ่มทำแล้ว')).toHaveCount(0) // round 2 is still pending
  await expect(exactButton(dialog, 'ยืนยันยกเลิก')).toBeDisabled()
  await expect(dialog.getByText('เลือกเหตุผลก่อน')).toBeVisible()
  await waiter.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(open).toBeFocused()

  await open.click()
  await dialog.getByRole('radio', { name: 'สั่งผิด' }).click()
  await expect(dialog.getByRole('radio', { name: 'สั่งผิด' })).toHaveAttribute('aria-checked', 'true')
  await dialog.getByLabel('รายละเอียดเพิ่ม (ไม่บังคับ)').fill('  ลูกค้าจะเอาชาเย็น  ')
  await shotView(waiter, 't71-390-dialog.png')
  await exactButton(dialog, 'ยืนยันยกเลิก').click()

  await expect(waiter.locator('.wt-toast')).toHaveText(/ยกเลิกแล้ว: ชาไทย/)
  await expect(dialog).toHaveCount(0)
  expect(await cancelReason(teaId)).toBe('สั่งผิด: ลูกค้าจะเอาชาเย็น')
  const after = await billTotal(tableA)
  expect(after).toBeLessThan(before)
  await expectTotal(waiter, tableA)
  const row = item(waiter, teaId)
  await expect(row.locator('.wt-tag--cancelled')).toHaveText('ยกเลิก')
  await expect(row.locator('.wt-cancel-reason')).toHaveText('เหตุผล: สั่งผิด: ลูกค้าจะเอาชาเย็น')
  await expect(row.locator('.wt-cancel-by')).toHaveText(/^โดย เด็กเสิร์ฟ 1 · \d\d:\d\d$/)
  await expect(row.locator('.wt-tag--after')).toHaveCount(0)
  await expect(exactButton(row, 'ยกเลิก')).toHaveCount(0)
  expect(await row.locator('.wt-dish-name').evaluate((e) => getComputedStyle(e).textDecorationLine)).toBe('line-through')

  // The kitchen: the dish struck through with "ยกเลิก", no reload; no reason / name there.
  const kitchenCard = kitchen.locator(`article[data-order-id="${a2}"]`)
  await expect(kitchenCard.locator('.kb-item--cancelled .kb-tag--cancelled')).toHaveText('ยกเลิก', { timeout: 30_000 })
  await expect(kitchen.getByText('ลูกค้าจะเอาชาเย็น')).toHaveCount(0)
  await expect(kitchen.getByText('เด็กเสิร์ฟ 1')).toHaveCount(0)
})

test('3. after the kitchen started: C2 warning; "อื่นๆ" needs text; the "ยกเลิกหลังครัวเริ่มทำ" tag', async () => {
  const [riceId] = await dishes(a1) // round 1 is cooking
  await exactButton(item(waiter, riceId), 'ยกเลิก').click()
  const dialog = waiter.getByRole('dialog')
  await expect(dialog.getByText('ครัวเริ่มทำแล้ว จะบันทึกว่ายกเลิกหลังครัวเริ่มทำ')).toBeVisible()

  await dialog.getByRole('radio', { name: 'อื่นๆ' }).click()
  const note = dialog.getByLabel('ระบุเหตุผล (ต้องกรอก)')
  await expect(note).toBeFocused()
  const confirm = exactButton(dialog, 'ยืนยันยกเลิก')
  await expect(confirm).toBeDisabled()
  await expect(dialog.getByText('พิมพ์เหตุผลก่อน')).toBeVisible()
  await note.fill('     ')
  await expect(confirm).toBeDisabled()
  await shotView(waiter, 't71-390-dialog-other.png')
  await note.fill('ลูกค้ารอนานเกินไป')
  await expect(confirm).toBeEnabled()
  await confirm.click()

  await expect(waiter.locator('.wt-toast')).toHaveText(/ยกเลิกแล้ว: ข้าวไก่ตุ๋น ธรรมดา/)
  expect(await cancelReason(riceId)).toBe('อื่นๆ: ลูกค้ารอนานเกินไป')
  const row = item(waiter, riceId)
  await expect(row.locator('.wt-tag--after')).toHaveText('ยกเลิกหลังครัวเริ่มทำ')
  await expect(row.locator('.wt-cancel-reason')).toHaveText('เหตุผล: อื่นๆ: ลูกค้ารอนานเกินไป')
  await expectTotal(waiter, tableA)
})

test('4. cancel a whole round', async () => {
  const b = await staffOrder(tableA, [line(kaprao), line(tea, 2)])
  await expect(round(waiter, b)).toBeVisible({ timeout: 30_000 })
  await exactButton(round(waiter, b), 'ยกเลิกทั้งรอบ').click()
  const dialog = waiter.getByRole('dialog')
  await expect(dialog.getByRole('heading')).toHaveText('ยกเลิกทั้งรอบที่ 3 (2 รายการ)')
  await expect(dialog.locator('.wt-sheet-list li')).toHaveText(['กะเพรา หมูสับ × 1', 'ชาไทย × 2'])
  await dialog.getByRole('radio', { name: 'ของหมด' }).click()
  await exactButton(dialog, 'ยืนยันยกเลิก').click()

  await expect(waiter.locator('.wt-toast')).toHaveText(/ยกเลิกรอบที่ 3 แล้ว \(2 รายการ\)/)
  await expect(round(waiter, b).locator('.wt-round-head .wt-tag--cancelled')).toHaveText('ยกเลิกครบทุกรายการ')
  await expect(round(waiter, b).locator('.wt-item--cancelled')).toHaveCount(2)
  await expect(exactButton(round(waiter, b), 'ยกเลิกทั้งรอบ')).toHaveCount(0)
  for (const id of await dishes(b)) expect(await cancelReason(id)).toBe('ของหมด')
  await expectTotal(waiter, tableA)
})

test('5. another phone cancelled first: "รายการนี้ถูกยกเลิกไปแล้ว" and the real canceller', async () => {
  const [, teaId] = await dishes(a1) // round 1: rice (cancelled), tea x2
  await exactButton(item(waiter, teaId), 'ยกเลิก').click()
  const dialog = waiter.getByRole('dialog')
  await dialog.getByRole('radio', { name: 'ลูกค้าเปลี่ยนใจ' }).click()

  // The manager's phone cancels it while this dialog is open.
  await asStaff(managerId, `select public.staff_cancel_order_item($1, 'ลูกค้าเปลี่ยนใจ')`, [teaId])
  await exactButton(dialog, 'ยืนยันยกเลิก').click()

  await expect(waiter.locator('.wt-toast')).toHaveText(/รายการนี้ถูกยกเลิกไปแล้ว/)
  await expect(dialog).toHaveCount(0)
  await expect(item(waiter, teaId).locator('.wt-cancel-by')).toHaveText(/^โดย ผู้จัดการ 1 · \d\d:\d\d$/)
  // Round 1 is now cancelled dish by dish (waiter, then manager): the tag says so, not the button's text.
  await expect(round(waiter, a1).locator('.wt-round-head .wt-tag--cancelled')).toHaveText('ยกเลิกครบทุกรายการ')
  await expect(waiter.getByText('ยกเลิกแล้ว: ชาไทย')).toHaveCount(0)
})

test('6. offline: banner, no confirm; a customer orders meanwhile; back online -> the round appears by itself', async () => {
  const [kapraoId] = await dishes(a2)
  await waiterContext.setOffline(true)
  const banner = waiter.getByRole('alert').filter({ hasText: 'เชื่อมต่อหลุด กำลังเชื่อมต่อใหม่… ข้อมูลอาจไม่ใช่ล่าสุด' })
  await expect(banner).toBeVisible({ timeout: 15_000 })
  await expect(banner).toContainText(/ข้อมูลล่าสุด \d\d:\d\d/)
  await expect(waiter.locator('.wt-live--off')).toBeVisible()
  await expect(waiter.locator('.wt-main--stale')).toBeVisible()

  await exactButton(item(waiter, kapraoId), 'ยกเลิก').click()
  const dialog = waiter.getByRole('dialog')
  await dialog.getByRole('radio', { name: 'สั่งผิด' }).click()
  await expect(exactButton(dialog, 'ยืนยันยกเลิก')).toBeDisabled()
  await expect(dialog.getByText('เชื่อมต่อหลุด ยกเลิกไม่ได้ตอนนี้')).toBeVisible()
  await exactButton(dialog, 'กลับ').click()
  await expect(dialog).toHaveCount(0)
  await shot(waiter, 't71-390-dropped.png')

  const missed = await customerOrder(tableA, [line(soup)])
  await waiter.waitForTimeout(2000)
  await expect(round(waiter, missed)).toHaveCount(0)

  await waiterContext.setOffline(false)
  await expect(round(waiter, missed)).toBeVisible({ timeout: 45_000 })
  await expect(banner).toBeHidden({ timeout: 45_000 })
  await expect(waiter.locator('.wt-main--stale')).toHaveCount(0)
  await expectTotal(waiter, tableA)
  expect(await cancelReason(kapraoId)).toBeNull()
})

test('7. the answer of a cancel is lost: "ไม่แน่ใจ…", never shown as done; "ตรวจสอบ" finds the truth', async () => {
  const [kapraoId, soupId] = await dishes(a2)

  // (a) The request reaches the database, the answer is lost.
  await waiter.route(CANCEL_ITEM_RPC, async (route) => {
    await route.fetch()
    await route.abort('failed')
  })
  await exactButton(item(waiter, kapraoId), 'ยกเลิก').click()
  const dialog = waiter.getByRole('dialog')
  await dialog.getByRole('radio', { name: 'ลูกค้าเปลี่ยนใจ' }).click()
  await exactButton(dialog, 'ยืนยันยกเลิก').click()
  const unsure = dialog.getByRole('alert').filter({ hasText: 'ไม่แน่ใจว่ายกเลิกสำเร็จหรือไม่' })
  await expect(unsure).toBeVisible()
  await expect(waiter.locator('.wt-toast')).toHaveCount(0)
  await shotView(waiter, 't71-390-unsure.png')
  await waiter.unroute(CANCEL_ITEM_RPC)
  expect(await cancelReason(kapraoId)).toBe('ลูกค้าเปลี่ยนใจ') // it did reach the database
  await exactButton(dialog, 'ตรวจสอบ').click()
  await expect(dialog).toHaveCount(0, { timeout: 15_000 })
  await expect(waiter.locator('.wt-toast')).toHaveText(/รายการนี้ถูกยกเลิกแล้ว/)
  await expect(item(waiter, kapraoId).locator('.wt-tag--cancelled')).toBeVisible()

  // (b) The request never reaches the database.
  await waiter.route(CANCEL_ITEM_RPC, (route) => route.abort('internetdisconnected'))
  await exactButton(item(waiter, soupId), 'ยกเลิก').click()
  await dialog.getByRole('radio', { name: 'ของหมด' }).click()
  await exactButton(dialog, 'ยืนยันยกเลิก').click()
  await expect(unsure).toBeVisible()
  await waiter.unroute(CANCEL_ITEM_RPC)
  expect(await cancelReason(soupId)).toBeNull()
  await exactButton(dialog, 'ตรวจสอบ').click()
  // Still active: back to the reason, which is kept; confirming again works.
  const confirm = exactButton(dialog, 'ยืนยันยกเลิก')
  await expect(confirm).toBeEnabled({ timeout: 15_000 })
  await expect(dialog.getByRole('radio', { name: 'ของหมด' })).toHaveAttribute('aria-checked', 'true')
  await confirm.click()
  await expect(waiter.locator('.wt-toast')).toHaveText(/ยกเลิกแล้ว: เกาเหลาไก่ตุ๋น ธรรมดา/)
  expect(await cancelReason(soupId)).toBe('ของหมด')
  await expectTotal(waiter, tableA)
})

test('8. the bill is paid / cancelled while the table is open -> "โต๊ะนี้ไม่มีบิลเปิดอยู่"', async () => {
  // Paid (by another phone).
  const paid = await newTable()
  await staffOrder(paid, [line(tea)])
  await openTable(waiter, paid)
  const total = await billTotal(paid)
  await asStaff(waiterId, `select public.staff_record_payment($1, 'cash', $2, $2)`, [await billOf(paid), total])
  await nudge(waiter)
  await expect(waiter.getByText('โต๊ะนี้ไม่มีบิลเปิดอยู่')).toBeVisible({ timeout: 15_000 })
  await expect(waiter.getByRole('link', { name: 'กลับไปหน้าทุกโต๊ะ' })).toBeVisible()

  // Cancelled by the manager.
  const gone = await newTable()
  await staffOrder(gone, [line(tea)])
  await openTable(waiter, gone)
  await asStaff(managerId, `select public.manager_cancel_bill($1, 'ลูกค้าไม่มา')`, [await billOf(gone)])
  await nudge(waiter)
  await expect(waiter.getByText('โต๊ะนี้ไม่มีบิลเปิดอยู่')).toBeVisible({ timeout: 15_000 })

  await waiter.getByRole('link', { name: 'กลับไปหน้าทุกโต๊ะ' }).click()
  await expect(waiter).toHaveURL(/\/waiter$/)
  await expect(waiter.locator(`a[aria-label="${tableA.name}"]`)).toBeVisible({ timeout: 30_000 })
  await expect(waiter.locator(`a[aria-label="${paid.name}"]`)).toHaveCount(0)
  await expect(waiter.locator(`a[aria-label="${gone.name}"]`)).toHaveCount(0)
})

test('9. opened with no connection: "ยังเชื่อมต่อไม่ได้"; the connection back -> the cards', async () => {
  const page = await waiterContext.newPage()
  const supabase = `${supabaseUrl}/**`
  await page.route(supabase, (route) => route.abort('internetdisconnected'))
  await page.goto('/waiter')
  await expect(page.getByText('ยังเชื่อมต่อไม่ได้')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('ตรวจสอบอินเทอร์เน็ตของเครื่องนี้ ระบบกำลังลองใหม่เอง')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'เด็กเสิร์ฟ' })).toBeVisible()
  await expect(page.locator('.wt-card')).toHaveCount(0)
  const stored = await page.evaluate(() => Object.keys(localStorage).join(','))
  expect(stored).not.toMatch(/waiter|table|bill/)
  await shot(page, 't71-390-offline-start.png')

  await page.unroute(supabase)
  // It tries again by itself.
  await expect(page.locator(`a[aria-label="${tableA.name}"]`)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('ยังเชื่อมต่อไม่ได้')).toHaveCount(0)
  await page.close()
})

test('10. 1280px wide: cards in columns; the table page', async () => {
  const wide = await waiterContext.newPage()
  await wide.setViewportSize({ width: 1280, height: 900 })
  await wide.goto('/waiter')
  await expect(wide.locator(`a[aria-label="${tableA.name}"]`)).toBeVisible({ timeout: 30_000 })
  const columns = await wide
    .locator('.wt-cards')
    .evaluate((g) => getComputedStyle(g).gridTemplateColumns.split(' ').filter(Boolean).length)
  expect(columns).toBeGreaterThanOrEqual(2)
  expect(await noHorizontalScroll(wide)).toBe(true)
  await shot(wide, 't71-1280-tables.png', 1280)
  // From 1080px the tables stay beside the bill, each with its own badge:
  // the same checks as openTable, in the part of the bill.
  await wide.goto(`/waiter/table/${tableA.id}`)
  await expect(wide.locator('.wt-panel .wt-live--on')).toBeVisible({ timeout: 30_000 })
  await expect(wide.locator('.wt-panel .wt-total')).toBeVisible()
  expect(await noHorizontalScroll(wide)).toBe(true)
  await shot(wide, 't71-1280-table.png', 1280)
  await wide.close()

  // The 390px table page with every kind of line, for review.
  await openTable(waiter, tableA)
  await shot(waiter, 't71-390-table.png')
})
