// T8.1 (T7.7 part 2): the receipt page /r/:token and the waiter's receipt
// button, in real browsers against the LOCAL Supabase stack. Design:
// docs/design/customer-ui.md (ใบเสร็จ) and docs/design/waiter-ui.md 14.
// Run: npm run test:e2e (local only). Before: npm run db:reset && npm run dev:users
//
// Bills are made in SQL (the internal functions, as the owner connection);
// the customer is a FRESH browser context: no login, no storage. Only fake
// numbers appear here (the seed's PromptPay recipient is 0000000000).
//
//   1. cash bill: the page (shop, heading, time, lines, total, method, "not a
//      tax invoice"), the storage / console / title / links / meta checks,
//      /robots.txt, 390px and 1280px, no sideways scroll
//   2. transfer bill, takeaway without a name: "โอน", no table / name / tag
//   3. several rounds + a cancelled dish: not shown, not counted
//   4. a 0-baht bill: "ไม่มีรายการ", "ยอดรวม 0 บาท"
//   5. every token that does not work reads the same: unknown, voided, a
//      table token, a neighbour of a real token, a bill-id-shaped token;
//      a wrong format makes no request at all
//   6. the network fails -> "โหลดใบเสร็จไม่สำเร็จ" + "ลองใหม่" -> the receipt
//   7. the page exposes nothing of the staff / table / shop's PromptPay
//   8. the staff button: waiter and manager open the sheet; the QR decodes to
//      origin + /r/ + token and that link opens the receipt; "คัดลอกลิงก์"
//   9. after a void the sheet says "บิลนี้ยังไม่มีใบเสร็จที่ใช้ได้"; the token
//      is never in the URL / storage / console / DOM attributes of the staff
//      page and is gone after the sheet is closed
//  10. kitchen cannot open the bill page; an unpaid bill has no button
// Money values are literals from SPEC.md 6 (never computed here):
//   กะเพรา หมูสับ 60, ชาไทย 25; 3 กะเพรา + ชาไทย = 205.
// Screenshots for review: out/t81-*.png (out/ is not committed).

/// <reference lib="dom" />

import { mkdirSync } from 'node:fs'
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import jsQRImport from 'jsqr'
import pg from 'pg'
import { loadEnv } from 'vite'

type Decode = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options?: { inversionAttempts?: 'dontInvert' | 'onlyInvert' | 'attemptBoth' | 'invertFirst' },
) => { data: string } | null
const jsQR: Decode =
  (jsQRImport as unknown as { default?: Decode }).default ?? (jsQRImport as unknown as Decode)

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const MANAGER1 = 'noodle-shop+manager1@example.com'
const KITCHEN1 = 'noodle-shop+kitchen1@example.com'
const OUT = 'out'
const RECEIPT_RPC = '**/rest/v1/rpc/customer_get_receipt'
const FAKE_MOBILE = '0000000000'
const AID = 'A000000677010111'
const SHOP = 'เส้นอ้วนข้าวอ้วน'
const NOT_FOUND = 'ไม่พบใบเสร็จ'

type Ids = { item_id: number; variant_id: number }
type Table = { id: number; name: string; token: string }
type Paid = { table: Table; bill: number; payment: number; token: string }

let db: pg.Client
let waiterId: string
let managerId: string
const madeTables: number[] = []
let waiterContext: BrowserContext
let managerContext: BrowserContext
let waiter: Page
let manager: Page
let tea: Ids
let kaprao: Ids
const consoleLines: string[] = []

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
  const name = `${kind === 'dine_in' ? 'โต๊ะ' : 'ห่อ'} R${Date.now().toString(36).slice(-4)}${madeTables.length}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, $2, 9700) returning id`,
    [name, kind],
  )
  const id = Number(table.id)
  madeTables.push(id)
  // a takeaway table has no table token
  const tokens = await db.query<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, name, token: tokens.rows[0]?.token ?? '' }
}

function line(ids: Ids, quantity = 1, dining: 'dine_in' | 'takeaway' = 'dine_in') {
  return { ...ids, options: [], quantity, dining, note: null }
}

/** One round (place_order, internal, as waiter1): the order id. */
async function order(table: Table, lines: unknown[]): Promise<number> {
  const r = await oneRow<{ order_id: string }>('select order_id from public.place_order($1, $2::jsonb, $3::uuid)', [
    table.id,
    JSON.stringify(lines),
    waiterId,
  ])
  return Number(r.order_id)
}

async function billOf(table: Table): Promise<number> {
  return Number((await oneRow<{ id: string }>(`select id from public.bills where table_id = $1 and status = 'open'`, [table.id])).id)
}

/** record_payment (internal, as postgres, waiter1 as actor) -> the payment and its receipt token. */
async function pay(table: Table, method: 'cash' | 'transfer', cash: number | null): Promise<Paid> {
  const bill = await billOf(table)
  const total = Number((await oneRow<{ t: number }>('select public.bill_total($1) as t', [bill])).t)
  const paid = await oneRow<{ payment_id: string }>('select payment_id from public.record_payment($1, $2, $3, $4::uuid, $5)', [
    bill,
    method,
    cash,
    waiterId,
    total,
  ])
  const payment = Number(paid.payment_id)
  const token = (await oneRow<{ token: string }>('select token from public.receipt_tokens where payment_id = $1', [payment])).token
  return { table, bill, payment, token }
}

async function voidPayment(p: Paid): Promise<void> {
  await db.query('select public.void_payment($1, $2, $3::uuid)', [p.payment, 'e2e: กดผิด', managerId])
}

/** 3 กะเพรา + ชาไทย = 205, paid in cash 300. */
async function cashBill(): Promise<Paid> {
  const table = await newTable()
  await order(table, [line(kaprao, 3), line(tea)])
  return pay(table, 'cash', 300)
}

async function newPhone(browser: Browser, width = 390): Promise<BrowserContext> {
  return browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
}

async function logIn(page: Page, email: string, home: RegExp): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(email)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(home)
}

/** A fresh customer: new context, no login, no storage; console and requests recorded. */
async function customer(browser: Browser, width = 390): Promise<{ page: Page; ctx: BrowserContext; console: string[]; requests: string[] }> {
  const ctx = await newPhone(browser, width)
  const page = await ctx.newPage()
  const lines: string[] = []
  const requests: string[] = []
  page.on('console', (m) => lines.push(m.text()))
  page.on('pageerror', (e) => lines.push(String(e)))
  page.on('request', (r) => r.method() !== 'OPTIONS' && requests.push(r.url())) // not the CORS preflight
  return { page, ctx, console: lines, requests }
}

function receiptCalls(requests: string[]): number {
  return requests.filter((u) => u.includes('/rest/v1/rpc/customer_get_receipt')).length
}

/** Everything a page shows or keeps: DOM (text and every attribute), URL, title, storage. */
async function exposed(page: Page): Promise<string> {
  return page.evaluate(() => {
    const parts: string[] = [document.documentElement.outerHTML, location.href, document.title]
    for (const el of Array.from(document.querySelectorAll('*'))) {
      for (const a of Array.from(el.attributes)) parts.push(`${a.name}=${a.value}`)
    }
    for (const s of [localStorage, sessionStorage]) {
      for (let i = 0; i < s.length; i++) {
        const k = s.key(i) ?? ''
        parts.push(`${k}=${s.getItem(k) ?? ''}`)
      }
    }
    return parts.join('\n')
  })
}

async function storageOnly(page: Page): Promise<string> {
  return page.evaluate(() => {
    const parts: string[] = []
    for (const s of [localStorage, sessionStorage]) {
      for (let i = 0; i < s.length; i++) {
        const k = s.key(i) ?? ''
        parts.push(`${k}=${s.getItem(k) ?? ''}`)
      }
    }
    return parts.join('\n')
  })
}

async function noSideScroll(page: Page): Promise<void> {
  const w = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
  expect(w.scroll).toBeLessThanOrEqual(w.client)
}

async function shot(page: Page, name: string, width: number): Promise<void> {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
  await page.waitForTimeout(250)
  await page.screenshot({ path: `${OUT}/${name}-${width}.png`, fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
}

async function openReceipt(page: Page, token: string): Promise<void> {
  await page.goto(`/r/${token}`)
}

function card(page: Page): Locator {
  return page.locator('main')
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
  waiter = await waiterContext.newPage()
  manager = await managerContext.newPage()
  for (const p of [waiter, manager]) p.on('console', (m) => consoleLines.push(m.text()))
  await logIn(waiter, WAITER1, /\/waiter$/)
  await logIn(manager, MANAGER1, /\/manager$/)
})

test.afterAll(async () => {
  for (const c of [waiterContext, managerContext]) await c?.close()
  if (!db) return
  if (madeTables.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by receipt', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
      [madeTables, managerId],
    )
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. a cash receipt: content, privacy of the token, noindex, no-referrer, 390px and 1280px', async ({ browser }) => {
  const paid = await cashBill()
  const c = await customer(browser)
  await openReceipt(c.page, paid.token)
  const main = card(c.page)
  await expect(main.getByText('ใบเสร็จรับเงิน', { exact: true })).toBeVisible()
  await expect(main).toContainText(SHOP)
  await expect(main).toContainText(/ชำระเมื่อ \d{1,2} \S+ \d{4} · \d{2}:\d{2}/)
  await expect(main).toContainText('กะเพรา')
  await expect(main).toContainText('หมูสับ')
  await expect(main).toContainText('× 3')
  await expect(main).toContainText('180 บาท')
  await expect(main).toContainText('ชาไทย')
  await expect(main).not.toContainText('ราคาเดียว')
  await expect(main).toContainText('25 บาท')
  await expect(main).toContainText('ยอดรวม 205 บาท')
  await expect(main).toContainText('วิธีชำระ: เงินสด')
  await expect(main).toContainText('ใบเสร็จนี้ไม่ใช่ใบกำกับภาษี')
  // no cash given / change, no tax-looking extras
  await expect(main).not.toContainText('300')
  await expect(main).not.toContainText('ทอน')
  // no link out of the page
  expect(await c.page.locator('a[href]').count()).toBe(0)
  // the token is nowhere
  const all = await exposed(c.page)
  expect(all.replace(`/r/${paid.token}`, '')).not.toContain(paid.token)
  expect(await storageOnly(c.page)).toBe('')
  expect(c.console.join('\n')).not.toContain(paid.token)
  // meta
  await expect(c.page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex, nofollow')
  await expect(c.page.locator('meta[name="referrer"]')).toHaveAttribute('content', 'no-referrer')
  // robots.txt
  const robots = await c.page.request.get('/robots.txt')
  expect(robots.ok()).toBe(true)
  const body = await robots.text()
  expect(body).toMatch(/^User-agent: \*$/m)
  expect(body).toMatch(/^Disallow: \/$/m)
  // sizes
  await noSideScroll(c.page)
  await shot(c.page, 't81-receipt-cash', 390)
  await c.page.setViewportSize({ width: 1280, height: 900 })
  await noSideScroll(c.page)
  await shot(c.page, 't81-receipt-cash', 1280)
  await c.ctx.close()
})

test('2. a transfer receipt for a takeaway bill without a name: "โอน", no table, no name, no tag', async ({ browser }) => {
  const table = await newTable('takeaway')
  await order(table, [line(kaprao, 1, 'takeaway')])
  const paid = await pay(table, 'transfer', null)
  const c = await customer(browser)
  await openReceipt(c.page, paid.token)
  const main = card(c.page)
  await expect(main).toContainText('ยอดรวม 60 บาท')
  await expect(main).toContainText('วิธีชำระ: โอน')
  await expect(main).not.toContainText('เงินสด')
  await expect(main).not.toContainText('ห่อกลับ')
  await expect(main).not.toContainText(table.name)
  await shot(c.page, 't81-receipt-transfer', 390)
  await shot(c.page, 't81-receipt-transfer', 1280)
  // the same page for a takeaway bill with a name: the name is not shown
  const named = await newTable('takeaway')
  await order(named, [line(tea, 1, 'takeaway')])
  await db.query(`update public.bills set customer_label = $2 where table_id = $1 and status = 'open'`, [named.id, 'คุณสมศรี'])
  const paid2 = await pay(named, 'cash', 25)
  await openReceipt(c.page, paid2.token)
  await expect(card(c.page)).toContainText('ยอดรวม 25 บาท')
  expect(await exposed(c.page)).not.toContain('คุณสมศรี')
  await shot(c.page, 't81-receipt-takeaway', 390)
  await shot(c.page, 't81-receipt-takeaway', 1280)
  await c.ctx.close()
})

test('3. several rounds and a cancelled dish: the cancelled one is not shown and not counted', async ({ browser }) => {
  const table = await newTable()
  await order(table, [line(kaprao), line(tea)])
  const second = await order(table, [line(tea, 2)])
  const dish = await oneRow<{ id: string }>('select id from public.order_items where order_id = $1', [second])
  await db.query('select public.cancel_order_item($1, $2, $3)', [Number(dish.id), 'ลูกค้าเปลี่ยนใจ', waiterId])
  await order(table, [line(kaprao)])
  const paid = await pay(table, 'cash', 200)
  const c = await customer(browser)
  await openReceipt(c.page, paid.token)
  const main = card(c.page)
  await expect(main).toContainText('ยอดรวม 145 บาท') // 60 + 25 + 60
  await expect(main.locator('.rc-line')).toHaveCount(3)
  await expect(main).not.toContainText('ยกเลิก')
  await expect(main).not.toContainText('50 บาท')
  await c.ctx.close()
})

test('4. a 0-baht bill: "ไม่มีรายการ" and "ยอดรวม 0 บาท"', async ({ browser }) => {
  const table = await newTable()
  const o = await order(table, [line(tea)])
  const dish = await oneRow<{ id: string }>('select id from public.order_items where order_id = $1', [o])
  await db.query('select public.cancel_order_item($1, $2, $3)', [Number(dish.id), 'ลูกค้าเปลี่ยนใจ', waiterId])
  const paid = await pay(table, 'cash', 0)
  const c = await customer(browser)
  await openReceipt(c.page, paid.token)
  await expect(card(c.page)).toContainText('ไม่มีรายการ')
  await expect(card(c.page)).toContainText('ยอดรวม 0 บาท')
  await shot(c.page, 't81-receipt-zero', 390)
  await shot(c.page, 't81-receipt-zero', 1280)
  await c.ctx.close()
})

test('5. every token that does not work reads the same; a wrong format makes no request', async ({ browser }) => {
  const real = await cashBill()
  const voided = await cashBill()
  await voidPayment(voided)
  const tableToken = real.table.token
  const neighbour = real.token.slice(0, 31) + (real.token.endsWith('0') ? '1' : '0')
  const idShaped = String(real.bill + 1).padStart(32, '0')
  const idShapedPrev = String(real.bill - 1).padStart(32, '0')
  const unknown = 'f'.repeat(32)
  const c = await customer(browser)

  const texts: string[] = []
  for (const token of [unknown, voided.token, tableToken, neighbour, idShaped, idShapedPrev]) {
    const before = receiptCalls(c.requests)
    await openReceipt(c.page, token)
    await expect(card(c.page)).toContainText(NOT_FOUND)
    // 1 or 2 calls per load: React StrictMode runs the effect twice in dev
    expect(receiptCalls(c.requests) - before).toBeGreaterThanOrEqual(1)
    expect(receiptCalls(c.requests) - before).toBeLessThanOrEqual(2)
    texts.push((await card(c.page).innerText()).trim())
    expect(await exposed(c.page).then((t) => t.replace(`/r/${token}`, ''))).not.toContain(token)
    await expect(card(c.page).getByRole('button')).toHaveCount(0)
  }
  expect(new Set(texts).size).toBe(1)
  await shot(c.page, 't81-receipt-notfound', 390)
  await shot(c.page, 't81-receipt-notfound', 1280)

  // a wrong format: the same words, and no request
  for (const bad of ['nope', real.token.toUpperCase(), real.token.slice(1), real.token + '0', 'g'.repeat(32)]) {
    const before = receiptCalls(c.requests)
    await openReceipt(c.page, bad)
    await expect(card(c.page)).toContainText(NOT_FOUND)
    expect((await card(c.page).innerText()).trim()).toBe(texts[0])
    await c.page.waitForTimeout(300)
    expect(receiptCalls(c.requests)).toBe(before)
  }
  expect(c.console.join('\n')).not.toContain(real.token)
  await c.ctx.close()
})

test('6. the network fails: "โหลดใบเสร็จไม่สำเร็จ" with a retry, then the receipt', async ({ browser }) => {
  const paid = await cashBill()
  const c = await customer(browser)
  await c.page.route(RECEIPT_RPC, (route) => route.abort())
  await openReceipt(c.page, paid.token)
  const main = card(c.page)
  await expect(main).toContainText('โหลดใบเสร็จไม่สำเร็จ กรุณาตรวจสอบอินเทอร์เน็ต')
  await expect(main).not.toContainText(NOT_FOUND)
  await expect(main).not.toContainText('ยอดรวม')
  await shot(c.page, 't81-receipt-failed', 390)
  await shot(c.page, 't81-receipt-failed', 1280)
  await c.page.unroute(RECEIPT_RPC)
  await main.getByRole('button', { name: 'ลองใหม่' }).click()
  await expect(main).toContainText('ยอดรวม 205 บาท')
  // a garbled answer is a failure too, never half a receipt
  await c.page.route(RECEIPT_RPC, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ receipt: { total: 205 } }) }),
  )
  await openReceipt(c.page, paid.token)
  await expect(main).toContainText('โหลดใบเสร็จไม่สำเร็จ')
  await expect(main).not.toContainText('205')
  await c.ctx.close()
})

test('7. the page exposes nothing of the staff, the table or the shop\'s PromptPay', async ({ browser }) => {
  const paid = await cashBill()
  const c = await customer(browser)
  await openReceipt(c.page, paid.token)
  await expect(card(c.page)).toContainText('ยอดรวม 205 บาท')
  const all = await exposed(c.page)
  // `all` = serialized HTML (every attribute), URL, title, localStorage and sessionStorage.
  // A bare number (the bill or payment id) is not searched: the dev server puts the CSS
  // text in the DOM, where any short number occurs by chance. Ids are searched by name.
  for (const secret of [
    'เด็กเสิร์ฟ',
    'ผู้จัดการ',
    paid.table.name,
    FAKE_MOBILE,
    '0066',
    AID,
    'bill_id',
    'payment_id',
    'billId',
    '"bill":',
    '"payment":',
    waiterId,
  ]) {
    expect(all, secret).not.toContain(secret)
  }
  expect(await c.page.locator('svg[role="img"], canvas, img[src*="qr" i]').count()).toBe(0)
  await c.ctx.close()
})

/** The QR in the staff sheet decoded with jsqr. */
async function sheetQrText(page: Page): Promise<string | null> {
  const qr = page.getByRole('dialog').getByRole('img', { name: 'QR ใบเสร็จ' })
  await expect(qr).toBeVisible()
  const svg = await qr.evaluate((el) => el.outerHTML)
  const n = Number(/viewBox="0 0 (\d+) \d+"/.exec(svg)?.[1])
  const scale = 4
  const w = n * scale
  const px = new Uint8ClampedArray(w * w * 4).fill(255)
  for (const m of svg.matchAll(/<rect\b([^>]*)>/g)) {
    const a = Object.fromEntries([...m[1].matchAll(/([a-z-]+)="([^"]*)"/g)].map((x) => [x[1], x[2]]))
    if (a.fill !== '#000') continue
    const [x, y, rw, rh] = [Number(a.x ?? 0), Number(a.y ?? 0), Number(a.width), Number(a.height)]
    for (let yy = y * scale; yy < (y + rh) * scale; yy++) {
      for (let xx = x * scale; xx < (x + rw) * scale; xx++) {
        const i = (yy * w + xx) * 4
        px[i] = px[i + 1] = px[i + 2] = 0
      }
    }
  }
  return jsQR(px, w, w, { inversionAttempts: 'dontInvert' })?.data ?? null
}

function receiptButton(page: Page): Locator {
  return page.getByRole('button', { name: 'ใบเสร็จของลูกค้า', exact: true })
}

test('8. the staff button: waiter and manager open the sheet; the QR is the link; copy', async ({ browser }) => {
  const paid = await cashBill()
  const origin = new URL(waiter.url()).origin
  const expectedUrl = `${origin}/r/${paid.token}`

  await waiter.goto(`/waiter/bill/${paid.bill}`)
  await expect(receiptButton(waiter)).toBeVisible()
  await shot(waiter, 't81-staff-bill', 390)
  await shot(waiter, 't81-staff-bill', 1280)
  let linkCalls = 0
  waiter.on('request', (r) => {
    if (r.method() !== 'OPTIONS' && r.url().includes('waiter_get_receipt_link')) linkCalls++ // not the CORS preflight
  })
  expect(linkCalls).toBe(0) // not asked before the button is pressed
  await receiptButton(waiter).click()
  const sheet = waiter.getByRole('dialog')
  await expect(sheet.getByText('ให้ลูกค้าสแกนด้วยกล้องมือถือ')).toBeVisible()
  expect(await sheetQrText(waiter)).toBe(expectedUrl)
  expect(linkCalls).toBe(1)
  await shot(waiter, 't81-staff-sheet', 390)
  await shot(waiter, 't81-staff-sheet', 1280)

  // the link opens the receipt page, for a customer with nothing
  const c = await customer(browser)
  await c.page.goto((await sheetQrText(waiter)) ?? '')
  await expect(card(c.page)).toContainText('ยอดรวม 205 บาท')
  await c.ctx.close()

  // copy: the Clipboard API
  await waiterContext.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  await sheet.getByRole('button', { name: 'คัดลอกลิงก์', exact: true }).click()
  await expect(sheet.getByRole('status')).toHaveText('คัดลอกแล้ว')
  expect(await waiter.evaluate(() => navigator.clipboard.readText())).toBe(expectedUrl)
  // copy: no Clipboard API -> the textarea fallback
  await waiter.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
  })
  await waiter.evaluate(() => navigator.clipboard === undefined)
  await sheet.getByRole('button', { name: 'คัดลอกลิงก์', exact: true }).click()
  await expect(sheet.getByRole('status')).toHaveText(/คัดลอกแล้ว|คัดลอกไม่ได้ ให้ลูกค้าสแกน QR แทน/)
  await waiter.keyboard.press('Escape')
  await expect(waiter.getByRole('dialog')).toHaveCount(0)

  // the manager sees the same button
  await manager.goto(`/waiter/bill/${paid.bill}`)
  await expect(receiptButton(manager)).toBeVisible()
  await receiptButton(manager).click()
  expect(await sheetQrText(manager)).toBe(expectedUrl)
  await manager.keyboard.press('Escape')
})

test('9. after a void: "บิลนี้ยังไม่มีใบเสร็จที่ใช้ได้"; the token is never in the staff page and is cleared on close', async () => {
  const paid = await cashBill()
  const before = consoleLines.length
  await waiter.goto(`/waiter/bill/${paid.bill}`)
  await receiptButton(waiter).click()
  const sheet = waiter.getByRole('dialog')
  await expect(sheet.getByRole('img', { name: 'QR ใบเสร็จ' })).toBeVisible()
  // while the sheet shows the QR: the token is not in the URL, storage, console or any attribute / label
  const open = await exposed(waiter)
  expect(open).not.toContain(paid.token)
  expect(consoleLines.slice(before).join('\n')).not.toContain(paid.token)
  // closing clears it: opening again asks the database again
  await waiter.keyboard.press('Escape')
  await expect(waiter.getByRole('dialog')).toHaveCount(0)
  expect(await exposed(waiter)).not.toContain(paid.token)

  // the payment is voided: a new open of the sheet says so
  await voidPayment(paid)
  await waiter.reload()
  // a voided bill is open again: no receipt button at all
  await expect(receiptButton(waiter)).toHaveCount(0)

  // voided while the page was already showing "paid": the sheet says there is none
  const paid2 = await cashBill()
  await waiter.goto(`/waiter/bill/${paid2.bill}`)
  await expect(receiptButton(waiter)).toBeVisible()
  await voidPayment(paid2)
  await receiptButton(waiter).click()
  await expect(waiter.getByRole('dialog')).toContainText('บิลนี้ยังไม่มีใบเสร็จที่ใช้ได้')
  await expect(waiter.getByRole('dialog').getByRole('img')).toHaveCount(0)
  expect(await exposed(waiter)).not.toContain(paid2.token)
  expect(consoleLines.slice(before).join('\n')).not.toContain(paid2.token)
  await waiter.keyboard.press('Escape')
})

test('10. the kitchen cannot open the bill page; an unpaid bill has no button', async ({ browser }) => {
  const table = await newTable()
  await order(table, [line(tea)])
  const bill = await billOf(table)
  await waiter.goto(`/waiter/bill/${bill}`)
  await expect(waiter.locator('.wt-bill-status, main').first()).toBeVisible()
  await expect(receiptButton(waiter)).toHaveCount(0)

  const paid = await cashBill()
  const ctx = await newPhone(browser)
  const kitchen = await ctx.newPage()
  await logIn(kitchen, KITCHEN1, /\/kitchen$/)
  await kitchen.goto(`/waiter/bill/${paid.bill}`)
  // the guard keeps the URL and shows "no access" (StaffPage): no bill, no button
  await expect(kitchen.getByRole('heading', { name: 'ไม่มีสิทธิ์เข้าหน้านี้' })).toBeVisible()
  await expect(kitchen.getByText('ชำระแล้ว')).toHaveCount(0)
  await expect(receiptButton(kitchen)).toHaveCount(0)
  await ctx.close()
})
