// T9.4 (part 3): the manager's CSV export screen in real browsers against the
// LOCAL Supabase stack. Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
// Fake data made here (all today unless said): a paid takeaway bill with a
// customer name, a dish cancelled after the kitchen started, a bill paid
// yesterday whose payment is voided today (that bill is open again).
//   1. the link on /manager; today's summary, the two warnings
//   2. four downloads: BOM first, then the very text the database gives
//   3. another day: the open-bill warning goes, an empty day has no download;
//      "ดูวัน X" jumps to that day
//   4. a late answer of an older day never replaces the newer day
//   5. a lost answer: "ยังดึงข้อมูลไม่ได้", "ลองอีกครั้ง"; a failed download is told
//   6. kitchen, waiter and a customer (not logged in) may not open the page
// Never a real PromptPay number; never prints a URL or a password.

/// <reference lib="dom" />

import { readFile } from 'node:fs/promises'
import { createClient } from '@supabase/supabase-js'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const MANAGER1 = 'noodle-shop+manager1@example.com'
const RPC = '**/rest/v1/rpc/manager_export_day'
const CUSTOMER_NAME = 'คุณลูกค้าสมมติ-e2e'
const SETS = ['บิล', 'รายการในออเดอร์', 'การจ่ายเงิน', 'รายการยกเลิก']
const KEYS = ['bills', 'items', 'payments', 'cancellations']

type DbFile = { key: string; filename: string; row_count: number; csv: string }
type DbAnswer = { day: string; files: DbFile[]; open_bills: { count: number }; voided_earlier: { day: string; count: number }[] }

let db: pg.Client
let context: BrowserContext
let manager: Page
let today = ''
let yesterday = ''
const madeTables: number[] = []
const tokens: string[] = []
let managerId = ''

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

/** What the database gives manager1 for a day (null = today). */
async function rpcAnswer(day: string | null): Promise<DbAnswer> {
  const client = createClient(supabaseUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
  const login = await client.auth.signInWithPassword({ email: MANAGER1, password })
  if (login.error) throw new Error('manager1 cannot log in: run npm run dev:users')
  const { data, error } = await client.rpc('manager_export_day', { p_day: day })
  await client.auth.signOut({ scope: 'local' })
  if (error) throw new Error(`rpc failed: ${error.code}`)
  return data as DbAnswer
}

/** A bill of one dish, paid `daysAgo` days ago (0 = a few seconds ago). */
async function paidBill(kind: 'dine_in' | 'takeaway', daysAgo: number, label: string | null = null, cancelledDish = false) {
  const waiter = (await oneRow<{ id: string }>(`select id from auth.users where email = 'noodle-shop+waiter1@example.com'`)).id
  const name = `โต๊ะ X${madeTables.length + 1}${Date.now().toString(36).slice(-4)}`
  const table = Number(
    (await oneRow<{ id: string }>(`insert into public.tables (name, kind, sort_order) values ($1, $2, 9600) returning id`, [name, kind])).id,
  )
  madeTables.push(table)
  // only dine-in tables have a QR token
  const qr = await db.query<{ token: string }>('select token from public.table_tokens where table_id = $1', [table])
  tokens.push(...qr.rows.map((r) => r.token))
  const at = `now() - interval '${daysAgo} days' - interval '1 second'`
  const bill = (
    await oneRow<{ id: string }>(
      `insert into public.bills (table_id, status, opened_at, customer_label)
       values ($1, 'open', ${at} - interval '1 minute', $2) returning id`,
      [table, label],
    )
  ).id
  const order = (
    await oneRow<{ id: string }>(
      `insert into public.orders (bill_id, source, created_at) values ($1, 'customer', ${at} - interval '1 minute') returning id`,
      [bill],
    )
  ).id
  const item = (
    await oneRow<{ id: string }>(
      `insert into public.order_items (order_id, item_name, variant_name, quantity, dining, note)
       values ($1, 'ก๋วยเตี๋ยวไก่ตุ๋น', 'พิเศษ', 1, $2, 'ไม่ใส่ผัก, "เผ็ด"') returning id`,
      [order, kind],
    )
  ).id
  await db.query(
    `insert into public.order_item_prices (order_item_id, quantity, unit_price, line_total, price_detail)
     values ($1, 1, 60, 60, '{"variant": {"name": "x", "price": 1}}'::jsonb)`,
    [item],
  )
  if (cancelledDish) {
    // before paying: a closed bill takes no change
    const extra = (
      await oneRow<{ id: string }>(
        `insert into public.order_items (order_id, item_name, variant_name, quantity, dining)
         values ($1, 'น้ำเปล่า', 'ขวด', 1, $2) returning id`,
        [order, kind],
      )
    ).id
    await db.query(
      `insert into public.order_item_prices (order_item_id, quantity, unit_price, line_total, price_detail)
       values ($1, 1, 10, 10, '{"variant": {"name": "x", "price": 1}}'::jsonb)`,
      [extra],
    )
    await db.query(
      `update public.order_items set status = 'cancelled', cancel_reason = '=ลูกค้าเปลี่ยนใจ', cancelled_by = $2,
              cancelled_by_name = 'เด็กเสิร์ฟ 1', cancelled_at = now(), cancelled_after_cooking = true where id = $1`,
      [extra, waiter],
    )
  }
  const payment = (
    await oneRow<{ id: string }>(
      `insert into public.payments (bill_id, method, amount_due, cash_received, change_given, received_by, received_by_name, received_at)
       values ($1, 'cash', 60, 100, 40, $2, 'เด็กเสิร์ฟ 1', ${at}) returning id`,
      [bill, waiter],
    )
  ).id
  await db.query(`update public.bills set status = 'paid', closed_at = ${at} where id = $1`, [bill])
  return { bill, order, payment, waiter }
}

async function logIn(page: Page, email: string, home: RegExp): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(email)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(home)
}

async function newPhone(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH', acceptDownloads: true })
}

const picker = (page: Page) => page.getByLabel('เลือกวัน')
const downloadButton = (page: Page, set: string) => page.getByRole('button', { name: `ดาวน์โหลด ${set}`, exact: true })
const thaiDate = (day: string) =>
  new Intl.DateTimeFormat('th-TH', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`))

async function openExport(page: Page): Promise<void> {
  await page.goto('/manager/export')
  await expect(downloadButton(page, 'บิล')).toBeVisible()
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !publishableKey || !password) throw new Error('Missing values in .env (see .env.example)')
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  managerId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [MANAGER1])).id
  ;({ today, yesterday } = await oneRow<{ today: string; yesterday: string }>(
    `select to_char(now() at time zone 'Asia/Bangkok', 'YYYY-MM-DD') as today,
            to_char((now() at time zone 'Asia/Bangkok') - interval '1 day', 'YYYY-MM-DD') as yesterday`,
  ))

  // Today: a takeaway bill with a customer name, paid.
  await paidBill('takeaway', 0, CUSTOMER_NAME)
  // Today: a paid bill with a dish cancelled after the kitchen started.
  await paidBill('dine_in', 0, null, true)
  // Yesterday: paid; voided today, so that bill is open again.
  const v = await paidBill('dine_in', 1)
  await db.query(
    `update public.payments set voided_at = now(), voided_by = $2, voided_by_name = 'ผู้จัดการ 1', void_reason = 'กดผิดบิล' where id = $1`,
    [v.payment, managerId],
  )
  await db.query(`update public.bills set status = 'open', closed_at = null where id = $1`, [v.bill])

  context = await newPhone(browser)
  manager = await context.newPage()
  await logIn(manager, MANAGER1, /\/manager$/)
})

test.afterEach(async () => {
  await manager.unroute(RPC)
})

test.afterAll(async () => {
  await context?.close()
  if (!db) return
  if (madeTables.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by manager-export', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
      [madeTables, managerId],
    )
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. from /manager: today, the four sets, the warnings', async () => {
  const answer = await rpcAnswer(null)
  await manager.goto('/manager')
  await manager.getByRole('button', { name: 'เพิ่มเติม' }).click()
  await manager.getByRole('dialog').getByRole('link', { name: 'ส่งออก (CSV)' }).click()
  await expect(manager).toHaveURL(/\/manager\/export$/)
  await expect(manager.getByRole('heading', { level: 1 })).toHaveText('ส่งออก (CSV)')
  await expect(picker(manager)).toHaveValue(today)
  await expect(picker(manager)).toHaveAttribute('max', today)
  await expect(picker(manager)).toHaveAttribute('min', '2020-01-01')
  for (const [i, set] of SETS.entries()) {
    const row = manager.getByRole('region', { name: set, exact: true })
    await expect(row).toContainText(`${answer.files[i].row_count} แถว`)
    await expect(downloadButton(manager, set)).toBeEnabled()
    expect((await downloadButton(manager, set).boundingBox())!.height).toBeGreaterThanOrEqual(44)
  }
  await expect(manager.locator('main')).toContainText(`ยังมีบิลเปิดอยู่ ${answer.open_bills.count} บิล (เก่าสุดเปิดเมื่อ `)
  const voided = answer.voided_earlier.find((v) => v.day === yesterday)!
  await expect(manager.locator('main')).toContainText(
    `มีการยกเลิกการรับเงินของวัน ${thaiDate(yesterday)} (${voided.count} รายการ) ไฟล์ของวัน ${thaiDate(yesterday)} ที่ส่งออกไปแล้วล้าสมัย`,
  )
  const overflow = await manager.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})

test('2. four downloads: BOM first, then the text of the database; nothing private', async () => {
  await openExport(manager)
  const answer = await rpcAnswer(today)
  const shop = (await db.query<{ promptpay_id: string }>('select promptpay_id from public.shop_settings')).rows
  const forbidden = [CUSTOMER_NAME, ...tokens, ...shop.map((s) => s.promptpay_id)]

  for (const [i, set] of SETS.entries()) {
    const [download] = await Promise.all([manager.waitForEvent('download'), downloadButton(manager, set).click()])
    expect(download.suggestedFilename()).toBe(`noodle-shop-${today}-${KEYS[i]}.csv`)
    const bytes = await readFile(await download.path())
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(bytes.subarray(3).equals(Buffer.from(answer.files[i].csv, 'utf8'))).toBe(true)
    for (const secret of forbidden) expect(bytes.toString('utf8')).not.toContain(secret)
  }
  const html = await manager.content()
  for (const secret of forbidden) expect(html).not.toContain(secret)
  // no line of a csv is in the page, and nothing is stored or put in the address
  expect(html).not.toContain('รหัสบิล')
  expect(manager.url()).toMatch(/\/manager\/export$/)
  const stored = await manager.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
  expect(stored).not.toContain('รหัสบิล')
})

test('3. another day: no open-bill warning; an empty day; "ดูวัน X"', async () => {
  await openExport(manager)
  await manager.getByRole('button', { name: `ดูวัน ${thaiDate(yesterday)}` }).click()
  await expect(picker(manager)).toHaveValue(yesterday)
  await expect(downloadButton(manager, 'บิล')).toBeVisible()
  await expect(manager.locator('main')).not.toContainText('ยังมีบิลเปิดอยู่')

  await picker(manager).fill('2020-01-02')
  await expect(manager.locator('main')).toContainText('ไม่มีข้อมูลของวันที่เลือก')
  for (const set of SETS) await expect(downloadButton(manager, set)).toBeDisabled()
  await expect(manager.locator('main')).toContainText('ไม่มีรายการ')

  await picker(manager).fill('2019-12-31')
  await expect(manager.locator('main')).toContainText('วันที่นี้เลือกไม่ได้')
  await expect(downloadButton(manager, 'บิล')).toHaveCount(0)

  await picker(manager).fill(today)
  await expect(manager.locator('main')).toContainText('ยังมีบิลเปิดอยู่')
})

test('4. a late answer of an older day does not replace the newer day', async () => {
  await openExport(manager)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  await manager.route(RPC, async (route) => {
    if (route.request().postDataJSON().p_day === '2020-01-02') await held
    await route.continue().catch(() => {})
  })
  await picker(manager).fill('2020-01-02')
  await picker(manager).fill(yesterday)
  await expect(downloadButton(manager, 'บิล')).toBeVisible()
  release()
  await manager.waitForTimeout(500)
  await expect(picker(manager)).toHaveValue(yesterday)
  await expect(manager.locator('main')).not.toContainText('ไม่มีข้อมูลของวันที่เลือก')
})

test('5. a lost answer and "ลองอีกครั้ง"; a failed download is told', async () => {
  await manager.route(RPC, (route) => route.abort())
  await manager.goto('/manager/export')
  await expect(manager.locator('main')).toContainText('ยังดึงข้อมูลไม่ได้')
  await expect(downloadButton(manager, 'บิล')).toHaveCount(0)
  await manager.unroute(RPC)
  await manager.getByRole('button', { name: 'ลองอีกครั้ง' }).click()
  await expect(downloadButton(manager, 'บิล')).toBeEnabled()

  await manager.evaluate(() => {
    URL.createObjectURL = () => {
      throw new Error('blocked')
    }
  })
  await downloadButton(manager, 'บิล').click()
  await expect(manager.locator('main')).toContainText('ดาวน์โหลดไม่สำเร็จ')
  await manager.getByRole('button', { name: 'โหลดใหม่' }).click()
  await expect(manager.locator('main')).not.toContainText('ดาวน์โหลดไม่สำเร็จ')
})

test('6. kitchen, waiter and a customer may not open the page', async ({ browser }) => {
  for (const [email, home] of [
    ['noodle-shop+kitchen1@example.com', /\/kitchen$/],
    ['noodle-shop+waiter1@example.com', /\/waiter$/],
  ] as const) {
    const other = await newPhone(browser)
    const page = await other.newPage()
    await logIn(page, email, home)
    await page.goto('/manager/export')
    await expect(page.getByRole('heading', { name: 'ไม่มีสิทธิ์เข้าหน้านี้' })).toBeVisible()
    await expect(picker(page)).toHaveCount(0)
    await other.close()
  }
  const phone = await newPhone(browser)
  const customer = await phone.newPage()
  await customer.goto('/manager/export')
  await expect(customer).toHaveURL(/\/login$/)
  await phone.close()
})
