// The waiter's screen in three parts from 1080px (docs/design/waiter-ui.md
// section 16), in a real browser against the LOCAL Supabase stack.
// Run: npm run test:e2e. Before: npm run db:reset && npm run dev:users
//
//   1. 1079px is the old page, 1080px three parts; no sideways scroll
//   2. the left part: links by role, sign out, the sliding highlight
//   3. a table at 1280px: two totals never added, send, cash
//   4. a new takeaway at 1280px, to cash
//   5. unsent dishes: the warning before taking money, both buttons
//   6. crossing 1080px with the cancel or the cash sheet open; one payment
//   7. crossing 1080px while an order is being sent / unsure; one order
//   8. crossing keeps the dish page's choices and the cart
//   9. one Realtime channel for each table
//  10. another table chosen while the first answer is late
//  11. offline: no money taken, no cancel
//  12. the bill beside the menu does not acknowledge a new order
//  13. the cart beside the menu: edit, remove and undo; the cart address
// Screenshots: out/waiter-wide-shots/ (out/ is not committed).

/// <reference lib="dom" />

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { expect, test, type BrowserContext, type Locator, type Page, type Route } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const MANAGER1 = 'noodle-shop+manager1@example.com'
const OUT = 'out/waiter-wide-shots'
const PLACE = '**/rest/v1/rpc/waiter_place_order'
const PAY = '**/rest/v1/rpc/staff_record_payment'
const GET_TABLE = '**/rest/v1/rpc/waiter_get_table'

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
  const name = `โต๊ะ W${++count}${Date.now().toString(36).slice(-3)}`
  const { id } = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9400) returning id`,
    [name],
  )
  madeTables.push(Number(id))
  const { token } = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id: Number(id), token, name }
}

async function as<T extends pg.QueryResultRow>(role: string, claims: string | null, sql: string, params: unknown[]) {
  await db.query('begin')
  try {
    if (claims) await db.query(`select set_config('request.jwt.claims', $1, true)`, [claims])
    await db.query(`set local role ${role}`)
    const r = await db.query<T>(sql, params)
    await db.query('commit')
    return r.rows
  } catch (e) {
    await db.query('rollback')
    throw e
  }
}

const line = (ids: Ids, quantity = 1) => ({ ...ids, options: [], quantity, dining: 'dine_in', note: null })

async function staffOrder(table: Table, lines: unknown[]): Promise<void> {
  await as('authenticated', JSON.stringify({ sub: waiterId, role: 'authenticated' }),
    'select public.waiter_place_order($1, $2::jsonb, $3::uuid)', [table.id, JSON.stringify(lines), randomUUID()])
}

async function customerOrder(table: Table, lines: unknown[]): Promise<void> {
  await as('anon', null, 'select public.customer_place_order($1, $2::jsonb, $3::uuid)', [table.token, JSON.stringify(lines), randomUUID()])
}

async function orderCount(table: Table): Promise<number> {
  const r = await oneRow<{ n: string }>(
    'select count(*) as n from public.orders o join public.bills b on b.id = o.bill_id where b.table_id = $1', [table.id])
  return Number(r.n)
}

async function billTotal(table: Table): Promise<number> {
  const r = await oneRow<{ t: number }>(
    `select public.bill_total(id) as t from public.bills where table_id = $1 and status = 'open'`, [table.id])
  return Number(r.t)
}

async function payments(tableId: number) {
  const r = await db.query<{ amount_due: number; method: string }>(
    `select p.amount_due, p.method from public.payments p join public.bills b on b.id = p.bill_id where b.table_id = $1`, [tableId])
  return r.rows.map((p) => ({ amount_due: Number(p.amount_due), method: p.method }))
}

const cartKey = (tableId: number) => `noodle-shop.staff.v1.user.${waiterId}.cart.table.${tableId}`

async function setCart(table: Table, parts: [Ids, number, string][]): Promise<void> {
  const lines = parts.map(([ids, quantity, itemName], i) => ({
    ...line(ids, quantity), key: `k${i}`, display: { itemName, variantName: null, options: [] },
  }))
  await page.evaluate(([k, v]) => localStorage.setItem(k, v),
    [cartKey(table.id), JSON.stringify({ v: 1, updatedAt: Date.now(), lines })])
}

async function savedPieces(table: Table): Promise<number> {
  const raw = await page.evaluate((k) => localStorage.getItem(k), cartKey(table.id))
  return raw ? (JSON.parse(raw).lines as { quantity: number }[]).reduce((n, l) => n + l.quantity, 0) : 0
}

const width = (w: number, height = 800) => page.setViewportSize({ width: w, height })
const nav = () => page.locator('nav.wv')
const bill = () => page.locator('.wt-panel')
const cart = () => page.locator('.wo-cart')
const dialog = () => page.getByRole('dialog')
const pay = () => page.locator('.wt-paybar-go')
const shot = async (name: string) => {
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${OUT}/${name}.png` })
}
const both = async (name: string) => {
  for (const w of [1080, 1280]) {
    await width(w)
    await shot(`${w}-${name}`)
  }
}

async function noSideScroll(what: string): Promise<void> {
  const wide = await page.evaluate(() => {
    const over = (e: Element) => e.scrollWidth - e.clientWidth
    return [document.documentElement, ...document.querySelectorAll('.wv, .wt-tables, .wt-panel, .wo-middle, .wo-cart')]
      .filter((e) => over(e) > 1).map((e) => `${e.className || 'html'} +${over(e)}`)
  })
  expect(wide, what).toEqual([])
}

async function openTable(table: Table): Promise<void> {
  await page.goto(`/waiter/table/${table.id}`)
  await expect(bill().locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('.wt-total')).toBeVisible()
}

async function openOrder(table: Table): Promise<void> {
  await page.goto(`/waiter/table/${table.id}/order`)
  await expect(page.locator('.wo-title')).toHaveText(`สั่งอาหาร · ${table.name}`)
}

/** Stops the matching requests until go() is called; counts them. */
async function hold(url: string, when: (r: Route) => boolean = () => true) {
  let go = () => {}
  const gate = new Promise<void>((resolve) => (go = resolve))
  const seen = { n: 0 }
  await page.route(url, async (route) => {
    if (route.request().method() === 'POST' && when(route)) {
      seen.n++
      await gate
    }
    await route.continue().catch(() => {})
  })
  return { go, seen, stop: () => page.unroute(url) }
}

test.beforeAll(async ({ browser }) => {
  for (const u of [dbUrl, supabaseUrl]) {
    if (!['localhost', '127.0.0.1'].includes(new URL(u).hostname)) throw new Error('Refusing to run: Supabase is not local')
  }
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  waiterId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [WAITER1])).id
  managerId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [MANAGER1])).id
  tea = await variant('ชาไทย', 'ราคาเดียว')
  rice = await variant('ข้าวไก่ตุ๋น', 'ธรรมดา')
  mkdirSync(OUT, { recursive: true })
  context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: 'th-TH' })
  page = await context.newPage()
  await logIn(page, WAITER1, /\/waiter$/)
})

async function logIn(p: Page, email: string, home: RegExp): Promise<void> {
  await p.goto('/login')
  await p.getByLabel('อีเมล').fill(email)
  await p.getByLabel('รหัสผ่าน').fill(password)
  await p.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(p).toHaveURL(home)
}

test.afterEach(async () => {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await context.setOffline(false)
  await width(1280)
})

test.afterAll(async () => {
  await context?.close()
  if (!db) return
  if (madeTables.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by waiter-wide', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`, [madeTables, managerId])
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. 1079px is the old page, 1080px three parts; no sideways scroll', async () => {
  const table = await newTable()
  await staffOrder(table, [line(rice, 2), line(tea)])
  await setCart(table, [[tea, 2, 'ชาไทย']])

  await width(1079)
  await page.goto('/waiter')
  await expect(page.locator(`a[aria-label="${table.name}"]`)).toBeVisible({ timeout: 30_000 })
  await expect(nav()).toHaveCount(0)
  await expect(page.locator('.wt-header').getByRole('button', { name: 'ออกจากระบบ' })).toBeVisible()
  await width(1080)
  await expect(nav()).toBeVisible()
  await expect(page.getByText('เลือกโต๊ะ', { exact: true })).toBeVisible()
  await expect(page.locator('.wt-header').getByRole('button', { name: 'ออกจากระบบ' })).toHaveCount(0)

  // Left, middle, right: side by side, each as high as the screen.
  await page.locator(`a[aria-label="${table.name}"]`).click()
  await expect(page).toHaveURL(new RegExp(`/waiter/table/${table.id}$`))
  await expect(page.locator('.wt-total')).toBeVisible()
  await expect(page.locator(`a[aria-label="${table.name}"]`)).toHaveAttribute('aria-current', 'page')
  const boxes = await Promise.all([nav(), page.locator('.wt-tables'), bill()].map((l) => l.boundingBox()))
  expect(boxes[0]!.x).toBe(18) // the frame stands 18px in from the edge
  expect(boxes[1]!.x).toBeCloseTo(boxes[0]!.x + boxes[0]!.width, 0)
  expect(boxes[2]!.x).toBeCloseTo(boxes[1]!.x + boxes[1]!.width, 0)
  expect(boxes[2]!.x + boxes[2]!.width).toBeCloseTo(1080 - 18, 0)
  for (const b of boxes) expect(b!.height).toBeCloseTo(boxes[0]!.height, 0)
  await expect(pay()).toBeInViewport({ ratio: 1 })

  const paths = ['', `/table/${table.id}`, `/table/${table.id}/order`, `/table/${table.id}/order/item/${rice.item_id}`]
  for (const path of paths) {
    await width(1280)
    await page.goto(`/waiter${path}`)
    await expect(path.includes('order') ? cart().locator('.cc-total') : page.locator('.wt-tables .wt-live--on')).toBeVisible({ timeout: 30_000 })
    for (const w of [1080, 1280, 1920]) {
      await width(w)
      await noSideScroll(`${path} at ${w}`)
    }
    await width(1079)
    await expect(nav()).toHaveCount(0)
    await noSideScroll(`${path} at 1079`)
  }

  await page.goto('/waiter')
  await width(1280)
  await expect(page.locator('.wt-cards')).toBeVisible({ timeout: 30_000 })
  const columns = await page.locator('.wt-cards').evaluate((g) => getComputedStyle(g).gridTemplateColumns.split(' ').map(parseFloat))
  expect(columns.length).toBeGreaterThanOrEqual(2)
  for (const c of columns) expect(c).toBeGreaterThanOrEqual(200)
  await both('tables')
  await openTable(table)
  await both('table-bill')
  await width(390, 844)
  await page.goto('/waiter')
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
  await shot('390-tables')
  await openOrder(table)
  await expect(page.locator('.cm-cartbar-total')).toBeVisible()
  await shot('390-order')
})

test('2. the left part: links by role, the sliding highlight, sign out', async ({ browser }) => {
  await page.goto('/waiter')
  await expect(nav().getByRole('link')).toHaveText(['โต๊ะ'])
  await expect(nav().getByRole('link', { name: 'โต๊ะ' })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByText(/หน้าผู้จัดการ|หน้าครัว/)).toHaveCount(0)

  const other = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'th-TH' })
  const p = await other.newPage()
  try {
    await logIn(p, MANAGER1, /\/manager$/)
    await p.goto('/waiter')
    const links = p.locator('nav.wv').getByRole('link')
    await expect(links).toHaveText(['ภาพรวม', 'จัดการเมนู', 'ส่งออก (CSV)', 'หน้าครัว', 'หน้าเด็กเสิร์ฟ'])
    const bar = p.locator('.wv-slider')
    const y = async () => (await bar.boundingBox())!.y
    const start = await y()
    await links.nth(2).hover()
    await expect.poll(y).toBeCloseTo((await links.nth(2).boundingBox())!.y, 0)
    expect(await bar.evaluate((e) => getComputedStyle(e).transitionDuration)).not.toBe('0s')
    await p.locator('.wt-tables').hover()
    await expect.poll(y).toBeCloseTo(start, 0)
    await p.emulateMedia({ reducedMotion: 'reduce' })
    expect(await bar.evaluate((e) => getComputedStyle(e).transitionProperty)).toBe('none')
    await p.locator('nav.wv').getByRole('button', { name: 'ออกจากระบบ' }).click()
    await expect(p).toHaveURL(/\/login$/)
  } finally {
    await other.close()
  }
})

test('3. a table at 1280px: two totals, never added; send; cash', async () => {
  const table = await newTable()
  await staffOrder(table, [line(rice, 2)])
  await openTable(table)
  await bill().getByRole('link', { name: 'สั่งเพิ่ม' }).click()
  await expect(page).toHaveURL(new RegExp(`/waiter/table/${table.id}/order$`))
  await expect(cart()).toContainText('ยังไม่ส่ง')
  await expect(cart()).toContainText('ยังไม่มีรายการ')
  await expect(bill()).toContainText('ส่งแล้ว')

  await page.locator('.cm-tab', { hasText: 'เครื่องดื่ม' }).click()
  await page.locator('a.cm-card-link', { hasText: 'ชาไทย' }).click()
  await expect(cart()).toBeVisible()
  await page.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await expect(page).toHaveURL(new RegExp(`/waiter/table/${table.id}/order$`))
  await expect(page.locator('.cm-cartbar')).toHaveCount(0)
  await expect(cart().locator('.cc-total')).toHaveText('25 บาท')
  await expect(bill().locator('.wt-total')).toHaveText('ยอดรวม 100 บาท')
  await expect(pay()).toHaveText('เก็บเงิน 100 บาท')
  expect(await page.locator('body').innerText()).not.toMatch(/\b125\b/)
  await both('order-unsent-and-sent')

  await cart().locator('.cc-send').click()
  await expect(page).toHaveURL(new RegExp(`/waiter/table/${table.id}$`))
  await expect(page.locator('.wt-toast')).toHaveText('ส่งเข้าครัวแล้ว (1 ชิ้น)')
  expect(await billTotal(table)).toBe(125)
  await expect(pay()).toHaveText('เก็บเงิน 125 บาท')
  await pay().click()
  await dialog().getByRole('button', { name: 'เงินสด', exact: true }).click()
  await page.locator('#wt-cash-input').fill('200')
  await expect(page.locator('.wt-cash .wt-change-value')).toHaveText('75 บาท')
  await dialog().getByRole('button', { name: 'ยืนยันรับเงิน 200 บาท' }).click()
  await expect(page).toHaveURL(/\/waiter\/bill\/\d+$/)
  await expect(page.locator('.wt-tag--bill-paid')).toBeVisible()
  await expect(nav()).toBeVisible()
  expect(await payments(table.id)).toEqual([{ amount_due: 125, method: 'cash' }])
})

test('4. a new takeaway at 1280px, to cash', async () => {
  await page.goto('/waiter')
  await page.getByRole('button', { name: 'เปิดห่อกลับ' }).click()
  // The name being typed stays when the screen gets narrow and wide again.
  await dialog().getByLabel('ชื่อหรือเลขคิว').fill('คุณกว้าง')
  await width(800)
  await expect(nav()).toHaveCount(0)
  await width(1280)
  await expect(dialog().getByLabel('ชื่อหรือเลขคิว')).toHaveValue('คุณกว้าง')
  await dialog().getByRole('button', { name: 'เลือกอาหาร ›' }).click()
  await expect(page.locator('.wo-title')).toHaveText('ห่อกลับใหม่ · คุณกว้าง')
  await expect(bill()).toHaveCount(0)
  await page.getByRole('searchbox').fill('ชาไทย')
  await page.locator('.cm-found a.cm-card-link', { hasText: 'ชาไทย' }).click()
  await page.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await expect(cart().locator('.cc-total')).toHaveText('25 บาท')
  await expect(cart().locator('.cc-dining')).toHaveText('ห่อกลับ')
  for (const w of [1080, 1280, 1920]) {
    await width(w)
    await noSideScroll(`takeaway at ${w}`)
  }
  await both('takeaway')
  await cart().locator('.cc-send').click()
  await expect(page).toHaveURL(/\/waiter\/table\/\d+$/)
  const slot = Number(page.url().split('/').pop())
  await expect(bill().locator('.wt-title--table')).toContainText('คุณกว้าง')
  await pay().click()
  await dialog().getByRole('button', { name: 'เงินสด', exact: true }).click()
  await dialog().getByRole('button', { name: 'พอดี' }).click()
  await dialog().getByRole('button', { name: 'ยืนยันรับเงิน 25 บาท' }).click()
  await expect(page).toHaveURL(/\/waiter\/bill\/\d+$/)
  expect((await payments(slot)).at(-1)).toEqual({ amount_due: 25, method: 'cash' })
})

test('5. unsent dishes: the warning before taking money', async () => {
  const table = await newTable()
  await staffOrder(table, [line(rice)])
  await setCart(table, [[tea, 2, 'ชาไทย'], [rice, 1, 'ข้าวไก่ตุ๋น']])
  await openOrder(table)
  await expect(cart().locator('.cc-total')).toHaveText('100 บาท')
  await pay().click()
  await expect(dialog()).toContainText('มีรายการที่ยังไม่ส่ง 3 ชิ้น')
  await expect(dialog().getByRole('button', { name: 'เงินสด', exact: true })).toHaveCount(0)
  await both('unsent-warning')
  await dialog().getByRole('button', { name: 'กลับไปส่งก่อน' }).click()
  await expect(dialog()).toHaveCount(0)
  await expect(cart().locator('.cc-send')).toBeFocused()

  await pay().click()
  await dialog().getByRole('button', { name: 'เก็บเงินเฉพาะที่ส่งแล้ว' }).click()
  await dialog().getByRole('button', { name: 'เงินสด', exact: true }).click()
  await expect(page.locator('.wt-cash-due-value')).toHaveText('50 บาท')
  await dialog().getByRole('button', { name: 'พอดี' }).click()
  await dialog().getByRole('button', { name: 'ยืนยันรับเงิน 50 บาท' }).click()
  await expect(page).toHaveURL(/\/waiter\/bill\/\d+$/)
  expect(await payments(table.id)).toEqual([{ amount_due: 50, method: 'cash' }])
  expect(await savedPieces(table)).toBe(0)

  // An empty cart: no warning.
  const other = await newTable()
  await staffOrder(other, [line(rice)])
  await openOrder(other)
  await pay().click()
  await expect(dialog().getByRole('button', { name: 'เงินสด', exact: true })).toBeVisible()
})

for (const where of ['table', 'order'] as const) {
  test(`6. (${where}) crossing 1080px with a sheet open: kept as typed, one payment`, async () => {
    const table = await newTable()
    await staffOrder(table, [line(rice, 2), line(tea)])
    if (where === 'table') await openTable(table)
    else await openOrder(table)

    await bill().getByRole('button', { name: 'ยกเลิก', exact: true }).first().click()
    await dialog().getByRole('radio', { name: 'อื่นๆ' }).click()
    await page.locator('#wt-note').fill('ลูกค้ารีบ')
    for (const w of [1079, 1080, 700, 1280]) {
      await width(w)
      await expect(page.locator('#wt-note'), `at ${w}`).toHaveValue('ลูกค้ารีบ')
      await expect(dialog().getByRole('button', { name: 'ยืนยันยกเลิก' })).toBeVisible()
    }
    await dialog().getByRole('button', { name: 'กลับ', exact: true }).click()

    await pay().click()
    await dialog().getByRole('button', { name: 'เงินสด', exact: true }).click()
    await page.locator('#wt-cash-input').fill('500')
    for (const w of [1079, 1280, 700]) {
      await width(w)
      await expect(page.locator('#wt-cash-input'), `at ${w}`).toHaveValue('500')
    }
    // The money is being saved while the screen turns, twice.
    const held = await hold(PAY)
    await dialog().getByRole('button', { name: 'ยืนยันรับเงิน 500 บาท' }).click()
    await expect.poll(() => held.seen.n).toBe(1)
    for (const w of [1280, 700]) {
      await width(w)
      await expect(dialog().getByRole('button', { name: 'กำลังบันทึก…' })).toBeDisabled()
    }
    held.go()
    await expect(page).toHaveURL(/\/waiter\/bill\/\d+$/)
    expect(held.seen.n).toBe(1)
    expect(await payments(table.id)).toEqual([{ amount_due: 125, method: 'cash' }])
  })
}

test('6b. narrow on the order page: the bill stops when its sheet closes', async () => {
  const table = await newTable()
  await staffOrder(table, [line(rice)])
  await openOrder(table)
  await pay().click()
  await width(700)
  await expect(dialog()).toBeVisible()
  await expect(bill()).toBeHidden()
  await dialog().getByRole('button', { name: 'กลับ', exact: true }).click()
  await expect(bill()).toHaveCount(0)
  await expect(page.locator('.cm-pager')).toBeVisible()
})

test('7. crossing 1080px while an order is being sent: one order, the cart not lost', async () => {
  // Wide -> narrow -> wide, and narrow at the end.
  for (const [start, turns] of [[1280, [700, 1280]], [1280, [700]], [700, [1280]]] as const) {
    const table = await newTable()
    await width(1280)
    await setCart(table, [[tea, 2, 'ชาไทย']])
    await width(start)
    await openOrder(table)
    if (start < 1080) await page.getByRole('link', { name: 'ดูตะกร้า' }).click()
    const held = await hold(PLACE)
    await page.locator('.cc-send').click()
    await expect.poll(() => held.seen.n).toBe(1)
    if (start >= 1080) await expect(page.locator('.wo-middle')).toHaveAttribute('inert', '')
    for (const w of turns) {
      await width(w)
      await expect(page.locator('.cc-send'), `${start} -> ${w}`).toHaveText('กำลังส่ง…')
      await expect(page.locator('.cc-send')).toBeDisabled()
      expect(await savedPieces(table)).toBe(2)
    }
    held.go()
    await expect(page).toHaveURL(new RegExp(`/waiter/table/${table.id}$`))
    await expect(page.locator('.wt-total')).toHaveText('ยอดรวม 50 บาท')
    expect(held.seen.n).toBe(1)
    expect(await orderCount(table)).toBe(1)
    expect(await savedPieces(table)).toBe(0)
    await held.stop()
  }
})

test('7b. the answer is lost: "ไม่แน่ใจ" stays when the screen turns; again = the same order', async () => {
  const table = await newTable()
  await setCart(table, [[tea, 1, 'ชาไทย']])
  await openOrder(table)
  const ids: string[] = []
  let lose = true
  await page.route(PLACE, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    ids.push(String(route.request().postDataJSON().p_request_id))
    if (!lose) return route.continue()
    lose = false
    await route.fetch()
    await route.abort('connectionreset')
  })
  await cart().locator('.cc-send').click()
  await expect(cart()).toContainText('ไม่แน่ใจว่าส่งถึงครัวหรือยัง')
  await width(700)
  await expect(page.getByRole('alert')).toContainText('ไม่แน่ใจว่าส่งถึงครัวหรือยัง')
  await expect(page.locator('.cc-send')).toHaveText('ส่งอีกครั้ง')
  await width(1280)
  await expect(cart()).toContainText('ไม่แน่ใจว่าส่งถึงครัวหรือยัง')
  await cart().locator('.cc-send').click()
  await expect(page).toHaveURL(new RegExp(`/waiter/table/${table.id}$`))
  expect(ids).toHaveLength(2)
  expect(ids[0]).toBe(ids[1])
  expect(await orderCount(table)).toBe(1)
})

test('8. crossing keeps the choices on the dish page and the cart', async () => {
  const table = await newTable()
  await setCart(table, [[tea, 4, 'ชาไทย']])
  await page.goto(`/waiter/table/${table.id}/order/item/${rice.item_id}`)
  await page.locator('.cd-note').fill('ไม่ใส่ผัก')
  await page.locator('.cd-bar').getByRole('button', { name: 'เพิ่มจำนวน' }).click()
  for (const w of [1079, 1080, 390, 1280]) {
    await width(w)
    await expect(page.locator('.cd-note'), `at ${w}`).toHaveValue('ไม่ใส่ผัก')
    await expect(page.locator('.cd-bar .cm-step-value')).toHaveText('2')
    expect(await savedPieces(table)).toBe(4)
  }
  await expect(cart()).toContainText('รวม 4 ชิ้น')
  await expect(page.locator('.cd-add')).toBeInViewport({ ratio: 1 })
})

test('9. one Realtime channel for each table', async () => {
  const table = await newTable()
  const second = await newTable()
  for (const t of [table, second]) await staffOrder(t, [line(rice)])
  const p = await context.newPage()
  const open = new Map<string, string>() // join ref -> table id
  let most = 0
  p.on('websocket', (ws) =>
    ws.on('framesent', ({ payload }) => {
      const text = String(payload)
      const id = /realtime:waiter-table-(\d+)/.exec(text)?.[1]
      if (!id) return
      const topic = /realtime:waiter-table-[\w-]+/.exec(text)![0]
      if (text.includes('phx_join')) open.set(topic, id)
      if (text.includes('phx_leave')) open.delete(topic)
      for (const one of open.values()) most = Math.max(most, [...open.values()].filter((x) => x === one).length)
    }),
  )
  const now = () => [...open.values()].map(Number).toSorted()
  try {
    await p.goto(`/waiter/table/${table.id}`)
    await expect.poll(now).toEqual([table.id])
    await p.locator(`a[aria-label="${second.name}"]`).click()
    await expect.poll(now).toEqual([second.id])
    await p.locator('.wt-panel').getByRole('link', { name: 'สั่งเพิ่ม' }).click()
    await expect(p.locator('.wo-cart')).toBeVisible()
    await expect.poll(now).toEqual([second.id])
    await p.locator('.cm-tab').nth(1).click()
    await p.setViewportSize({ width: 700, height: 800 })
    await expect.poll(now).toEqual([])
    await p.setViewportSize({ width: 1280, height: 800 })
    await expect.poll(now).toEqual([second.id])
    expect(most).toBe(1)
  } finally {
    await p.close()
  }
})

test('10. another table while the first answer is late: never the first bill', async () => {
  const a = await newTable()
  const b = await newTable()
  await staffOrder(a, [line(rice, 3)]) // 150
  await staffOrder(b, [line(tea)]) // 25
  await openTable(b)
  const held = await hold(GET_TABLE, (r) => r.request().postDataJSON().p_table_id === a.id)
  await page.locator(`a[aria-label="${a.name}"]`).click()
  await expect.poll(() => held.seen.n).toBeGreaterThan(0)
  // While it loads: not the bill of the table before.
  await expect(bill()).toContainText('กำลังโหลด')
  await expect(page.locator('.wt-total')).toHaveCount(0)
  await page.locator(`a[aria-label="${b.name}"]`).click()
  await expect(page.locator('.wt-total')).toHaveText('ยอดรวม 25 บาท')
  held.go()
  await page.waitForTimeout(800)
  await expect(page.locator('.wt-total')).toHaveText('ยอดรวม 25 บาท')
  await expect(bill().locator('.wt-title--table')).toHaveText(b.name)
  await expect(pay()).toHaveText('เก็บเงิน 25 บาท')
  // And back to the first one, at once.
  await page.locator(`a[aria-label="${a.name}"]`).click()
  await expect(page.locator('.wt-total')).toHaveText('ยอดรวม 150 บาท')
  await expect(bill().locator('.wt-live--on')).toBeVisible({ timeout: 15_000 })
})

for (const where of ['table', 'order'] as const) {
  test(`11. (${where}) offline: no money taken, no cancel`, async () => {
    const table = await newTable()
    await staffOrder(table, [line(rice), line(tea)])
    if (where === 'table') await openTable(table)
    else await openOrder(table)
    await expect(pay()).toBeEnabled()
    await bill().getByRole('button', { name: 'ยกเลิก', exact: true }).first().click()
    await dialog().getByRole('radio', { name: 'สั่งผิด' }).click()
    const confirm: Locator = dialog().getByRole('button', { name: 'ยืนยันยกเลิก' })
    await expect(confirm).toBeEnabled()
    await context.setOffline(true)
    await expect(confirm).toBeDisabled({ timeout: 30_000 })
    await expect(dialog()).toContainText('เชื่อมต่อหลุด ยกเลิกไม่ได้ตอนนี้')
    await dialog().getByRole('button', { name: 'กลับ', exact: true }).click()
    await expect(pay()).toBeDisabled()
    await expect(bill()).toContainText('เชื่อมต่อหลุด เก็บเงินไม่ได้ตอนนี้')
    await context.setOffline(false)
    await expect(pay()).toBeEnabled({ timeout: 30_000 })
  })
}

test('12. the bill beside the menu does not acknowledge a new order', async () => {
  const table = await newTable()
  await openOrder(table)
  await expect(bill()).toContainText('ยังไม่มีรายการที่ส่งแล้ว')
  await customerOrder(table, [line(rice)])
  await expect(page.locator('.wt-total')).toHaveText('ยอดรวม 50 บาท', { timeout: 15_000 })
  await expect(page.locator('.wa-bar')).toContainText(table.name, { timeout: 15_000 })
  await page.waitForTimeout(1_500)
  await expect(page.locator('.wa-bar')).toContainText(table.name)
  await expect(pay()).toBeInViewport({ ratio: 1 })
  await noSideScroll('with the new-order bar')
  await page.locator('.wo-back').click()
  await expect(page).toHaveURL(new RegExp(`/waiter/table/${table.id}$`))
  await expect(page.locator('.wa-bar')).toHaveCount(0, { timeout: 15_000 })
})

test('13. the cart beside the menu: edit, remove and undo; the cart address', async () => {
  const table = await newTable()
  await setCart(table, [[tea, 1, 'ชาไทย'], [rice, 1, 'ข้าวไก่ตุ๋น']])
  await openOrder(table)
  await cart().getByRole('button', { name: 'แก้ไข ชาไทย' }).click()
  await expect(page).toHaveURL(new RegExp(`/order/item/${tea.item_id}\\?edit=k0$`))
  await page.locator('.cd-bar').getByRole('button', { name: 'เพิ่มจำนวน' }).click()
  await page.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await expect(page).toHaveURL(new RegExp(`/waiter/table/${table.id}/order$`))
  await expect(cart()).toContainText('รวม 3 ชิ้น')
  await expect(page.locator('.cm-toast')).toContainText('บันทึกการแก้ไขแล้ว')
  await cart().getByRole('button', { name: 'ลบ ชาไทย' }).click()
  await expect(cart()).toContainText('รวม 1 ชิ้น')
  await page.locator('.cm-toast').getByRole('button', { name: 'เลิกทำ' }).click()
  await expect(cart()).toContainText('รวม 3 ชิ้น')
  await expect(cart().locator('.cc-total')).toHaveText('100 บาท')

  await page.goto(`/waiter/table/${table.id}/order/cart`)
  await expect(cart().locator('.cc-total')).toHaveText('100 บาท')
  await expect(page.locator('.cm-pager')).toBeVisible()
  await expect(page.locator('.cc-send')).toHaveCount(1)
  await width(700)
  await expect(page.getByRole('heading', { name: 'ตะกร้า' })).toBeVisible()
  await expect(page.locator('.cc-total')).toHaveText('100 บาท')
})
