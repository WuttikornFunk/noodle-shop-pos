// The manager's new screens in a real browser against the LOCAL stack.
// Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
//   1. 390, 1080 and 1280px: every page can be reached and used, no sideways
//      scroll, nothing pressed is lower than 44px
//      (screenshots: out/look-shots/manager/e2e)
//   2. the overview shows the figures of manager_report_month, says which days
//      are compared, and the months can be chosen with the keyboard
//   2b. a day and a year: the figures of their own functions; a day out of the
//      calendar; a bar of the year opens its month
//   3. expenses: "as last month" only fills the boxes; saved by pressing save;
//      changed elsewhere; an answer that is lost
//   4. the overview without a connection, and a month that does not come
//   5. price and cost in one sheet: the profit is the database's; the price in
//      and the cost not is said
//   6. "ของเพิ่ม" has costs too; the cards of the categories; a turned tablet
//      keeps what was typed
//   7. prefers-reduced-motion: no movement
//
// Changed here and put back: the price and cost of น้ำลำไย, the cost of one
// option, and the expenses of this month and the month before.

/// <reference lib="dom" />

import { mkdirSync } from 'node:fs'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const MANAGER1 = 'noodle-shop+manager1@example.com'
const SHOTS = 'out/look-shots/manager/e2e'
const WIDTHS = [390, 1080, 1280]
const ITEM = 'น้ำลำไย'
const rpc = (name: string) => `**/rest/v1/rpc/${name}`

type Expenses = { month: string; rent: number | null; wages: number | null; utilities: number | null; other: number | null }

let db: pg.Client
let api: SupabaseClient
let context: BrowserContext
let page: Page
let row: { itemId: number; variantId: number; price: number }
let option: { id: number; name: string; group: string }
let costsBefore: { kind: string; target_id: string; cost: number }[] = []
let expensesBefore: Expenses[] = []
let thisMonth = ''
let lastMonth = ''
let tableId = 0

test.describe.configure({ mode: 'serial' })

const isLocal = (u: string) => ['localhost', '127.0.0.1'].includes(new URL(u).hostname)
const baht = (n: number) => `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-US')} บาท`
const monthName = (month: string) =>
  new Intl.DateTimeFormat('th-TH', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(new Date(`${month}T00:00:00Z`))

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

/** A paid bill of one dish, received at `at` (SQL). */
async function paidBill(at: string): Promise<void> {
  const waiter = (await oneRow<{ id: string }>(`select id from auth.users where email = 'noodle-shop+waiter1@example.com'`)).id
  const bill = (await oneRow<{ id: string }>(`insert into public.bills (table_id, status, opened_at) values ($1, 'open', ${at}) returning id`, [tableId])).id
  const order = (await oneRow<{ id: string }>(`insert into public.orders (bill_id, source, created_at) values ($1, 'customer', ${at}) returning id`, [bill])).id
  const item = (
    await oneRow<{ id: string }>(
      `insert into public.order_items (order_id, menu_item_id, item_name, variant_name, quantity, dining)
       values ($1, $2, $3, 'ราคาเดียว', 2, 'dine_in') returning id`,
      [order, row.itemId, ITEM],
    )
  ).id
  await db.query(
    `insert into public.order_item_prices (order_item_id, quantity, unit_price, line_total, price_detail)
     values ($1, 2, 25, 50, '{"variant": {"name": "x", "price": 25}}'::jsonb)`,
    [item],
  )
  await db.query(
    `insert into public.payments (bill_id, method, amount_due, cash_received, change_given, received_by, received_by_name, received_at)
     values ($1, 'cash', 50, 50, 0, $2, 'เด็กเสิร์ฟ 1', ${at})`,
    [bill, waiter],
  )
  await db.query(`update public.bills set status = 'paid', closed_at = ${at} where id = $1`, [bill])
}

async function report(month: string | null = null) {
  const { data, error } = await api.rpc('manager_report_month', { p_month: month })
  if (error) throw new Error(`rpc failed: ${error.code}`)
  return data
}

async function setExpenses(month: string, e: Omit<Expenses, 'month'> | null): Promise<void> {
  await db.query('delete from public.monthly_expenses where month = $1', [month])
  if (e) {
    await db.query('insert into public.monthly_expenses (month, rent, wages, utilities, other) values ($1, $2, $3, $4, $5)', [month, e.rent, e.wages, e.utilities, e.other])
  }
}

const expensesOf = async (month: string) =>
  (await db.query('select rent, wages, utilities, other from public.monthly_expenses where month = $1', [month])).rows[0] ?? null

const costOf = async (kind: string, id: number) =>
  (await db.query<{ cost: number }>('select cost from public.menu_costs where kind = $1 and target_id = $2', [kind, id])).rows[0]?.cost ?? null

async function putBackMenu(): Promise<void> {
  await db.query('update public.menu_variants set price = $2 where id = $1', [row.variantId, row.price])
  await db.query(`delete from public.menu_costs where (kind = 'variant' and target_id = $1) or (kind = 'option' and target_id = $2)`, [row.variantId, option.id])
  for (const c of costsBefore) await db.query('insert into public.menu_costs (kind, target_id, cost) values ($1, $2, $3)', [c.kind, c.target_id, c.cost])
}

const kpi = (name: string) => page.locator('[data-part="kpis"] > *', { hasText: name })
const net = () => page.locator('[data-part="net"]')
const field = (name: string) => page.getByLabel(name, { exact: true })
const saveExpenses = () => page.locator('[data-action="save-expenses"]')
const notice = () => page.locator('.mg-notice')
const dialog = () => page.getByRole('dialog')
const edit = (name: string) => page.getByRole('button', { name: `ราคา / ทุน ${name}`, exact: true })

async function open(path: string, width = 390): Promise<void> {
  await page.setViewportSize({ width, height: 844 })
  await page.goto(path)
}

async function openMenu(width = 390): Promise<void> {
  await open('/manager/menu', width)
  await page.getByRole('searchbox').fill(ITEM)
  await expect(edit(`${ITEM} ราคาเดียว`)).toBeVisible()
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !publishableKey || !password) throw new Error('Missing values in .env (see .env.example)')
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  mkdirSync(SHOTS, { recursive: true })
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  api = createClient(supabaseUrl, publishableKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } })
  if ((await api.auth.signInWithPassword({ email: MANAGER1, password })).error) throw new Error('manager1 cannot log in: run npm run dev:users')

  ;({ this_month: thisMonth, last_month: lastMonth } = await oneRow<{ this_month: string; last_month: string }>(
    `select to_char(m, 'YYYY-MM-DD') as this_month, to_char(m - interval '1 month', 'YYYY-MM-DD') as last_month
       from (select date_trunc('month', now() at time zone 'Asia/Bangkok') as m) as x`,
  ))
  const found = await oneRow<{ item_id: string; variant_id: string; price: number }>(
    `select i.id as item_id, v.id as variant_id, v.price
       from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name = $1 and v.name = 'ราคาเดียว'`,
    [ITEM],
  )
  row = { itemId: Number(found.item_id), variantId: Number(found.variant_id), price: found.price }
  const extra = await oneRow<{ id: string; name: string; group_name: string }>(
    `select o.id, o.name, g.name as group_name from public.options o join public.option_groups g on g.id = o.group_id
      where o.price_delta > 0 and not o.needs_confirm and not g.needs_confirm order by o.id limit 1`,
  )
  option = { id: Number(extra.id), name: extra.name, group: extra.group_name }
  costsBefore = (
    await db.query(`select kind, target_id, cost from public.menu_costs where (kind = 'variant' and target_id = $1) or (kind = 'option' and target_id = $2)`, [
      row.variantId,
      option.id,
    ])
  ).rows
  expensesBefore = (
    await db.query<Expenses>(`select to_char(month, 'YYYY-MM-DD') as month, rent, wages, utilities, other from public.monthly_expenses where month in ($1, $2)`, [
      thisMonth,
      lastMonth,
    ])
  ).rows

  await db.query(`delete from public.menu_costs where (kind = 'variant' and target_id = $1) or (kind = 'option' and target_id = $2)`, [row.variantId, option.id])
  tableId = Number((await oneRow<{ id: string }>(`insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9500) returning id`, [`โต๊ะ L${Date.now().toString(36).slice(-4)}`])).id)
  await paidBill(`now() - interval '1 second'`)
  // noon of the first day of the month before: on both sides of any comparison
  await paidBill(`((date '${lastMonth}' + time '12:00') at time zone 'Asia/Bangkok')`)

  context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
  page = await context.newPage()
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(MANAGER1)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(/\/manager$/)
})

test.afterEach(async () => {
  await context?.setOffline(false)
  await page?.unrouteAll({ behavior: 'ignoreErrors' })
})

test.afterAll(async () => {
  await context?.close()
  await api?.auth.signOut({ scope: 'local' })
  if (!db) return
  if (option) await putBackMenu()
  if (thisMonth) {
    for (const month of [thisMonth, lastMonth]) await setExpenses(month, expensesBefore.find((e) => e.month === month) ?? null)
  }
  if (tableId) await db.query('update public.tables set is_active = false where id = $1', [tableId])
  await db.end()
})

test('1. three pages at 390, 1080 and 1280px', async () => {
  test.setTimeout(90_000)
  await setExpenses(thisMonth, null)
  await setExpenses(lastMonth, { rent: 12000, wages: 25000, utilities: 5600, other: 0 })
  for (const width of WIDTHS) {
    for (const [name, path, title, ready] of [
      ['overview', '/manager', 'ภาพรวม', '[data-part="kpis"]'],
      ['menu', '/manager/menu', 'จัดการเมนู', '.mg-card'],
      ['export', '/manager/export', 'ส่งออก (CSV)', '.mx-card'],
    ] as const) {
      await open(path, width)
      await expect(page.locator(ready).first()).toBeVisible()
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(title)
      const at = `${name} ${width}px`

      const rail = page.getByRole('navigation', { name: 'หน้าผู้จัดการ' }).locator('.wv-links')
      if (width >= 1080) {
        await expect(rail.getByRole('link')).toHaveText(['ภาพรวม', 'จัดการเมนู', 'ส่งออก (CSV)', 'หน้าครัว', 'หน้าเด็กเสิร์ฟ'])
        await expect(rail.locator('[aria-current="page"]')).toHaveCount(1)
        const frame = (await page.locator('#root > [data-wide]').boundingBox())!
        expect([frame.x, frame.y, width - frame.x - frame.width], at).toEqual([18, 18, 18])
      } else {
        await expect(rail).toHaveCount(0)
      }

      const small = await page.evaluate(() => {
        const pressed = 'button, a, input:not([type="checkbox"]), summary, label:has(input[type="checkbox"])'
        return [...document.querySelectorAll<HTMLElement>(pressed)]
          .filter((el) => el.offsetParent !== null && el.getBoundingClientRect().height < 43.9)
          .map((el) => `${el.tagName} ${el.textContent?.trim() || el.getAttribute('aria-label')}`)
      })
      expect(small, at).toEqual([])
      const wide = await page.evaluate(() => {
        const boxes = [document.documentElement, ...document.querySelectorAll('.mw-page')]
        return boxes.some((b) => b.scrollWidth > b.clientWidth + 1 && getComputedStyle(b).display !== 'contents')
      })
      expect(wide, `${at}: sideways scroll`).toBe(false)
      await page.screenshot({ path: `${SHOTS}/${name}-${width}.png` })
    }
  }
})

test('2. the figures are the database’s; which days are compared; months by keyboard', async () => {
  const now = await report()
  await open('/manager', 1280)
  await expect(kpi('ยอดขาย')).toContainText(baht(now.sales))
  await expect(kpi('จำนวนบิล')).toContainText(`${now.bills.toLocaleString('en-US')} บิล`)
  await expect(kpi('เฉลี่ยต่อบิล')).toContainText(baht(now.average_bill))
  await expect(page.locator('main')).toContainText('เดือนนี้ยังไม่จบ')
  await expect(page.locator('[data-part="compare"]')).toContainText(`เทียบกับ 1${now.compare.to.endsWith('-01') ? ' ' : '–'}`)

  // One stop for Tab; the arrows go from month to month; Enter chooses.
  const months = page.locator('[data-month]')
  await expect(months).toHaveCount(6)
  await months.nth(5).focus()
  await page.keyboard.press('ArrowLeft')
  await expect(months.nth(4)).toBeFocused()
  await expect(page.locator('[data-part="month-text"]')).toContainText(monthName(lastMonth))
  await page.keyboard.press('Enter')
  const before = await report(lastMonth)
  await expect(page.locator('[data-part="month"]')).toHaveText(monthName(lastMonth))
  await expect(kpi('ยอดขาย')).toContainText(baht(before.sales))
  await expect(months.nth(4)).toHaveAttribute('aria-pressed', 'true')
  await expect(months.nth(4)).toBeFocused()
  await expect(page.locator('main')).not.toContainText('เดือนนี้ยังไม่จบ')

  await page.getByRole('button', { name: 'เดือนถัดไป' }).click()
  await expect(page.locator('[data-part="month"]')).toHaveText(monthName(thisMonth))
  await expect(page.getByRole('button', { name: 'เดือนถัดไป' })).toBeDisabled()
  await expect(page.locator('details')).toHaveCount(3)
})

test('2b. a day and a year, each the database’s; a bar of the year opens its month', async () => {
  const ask = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await api.rpc(fn, args)
    if (error) throw new Error(`rpc failed: ${error.code}`)
    return data
  }
  const period = (name: string) => page.getByRole('group', { name: 'ช่วงของรายงาน' }).getByRole('button', { name, exact: true })
  for (const width of WIDTHS) {
    await open('/manager', width)
    for (const [name, fn] of [['วัน', 'manager_report_day'], ['ปี', 'manager_report_year']] as const) {
      await period(name).click()
      await expect(period(name)).toHaveAttribute('aria-pressed', 'true')
      const now = await ask(fn, {})
      await expect(kpi('ยอดขาย')).toContainText(baht(now.sales))
      await expect(kpi('จำนวนบิล')).toContainText(`${now.bills.toLocaleString('en-US')} บิล`)
      const at = `${name} ${width}px`
      const small = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('main :is(button, a, input, summary)')].filter((el) => el.offsetParent !== null && el.getBoundingClientRect().height < 43.9).length,
      )
      expect(small, at).toBe(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${at}: sideways scroll`).toBe(true)
    }
  }

  // The day of the bill put in the month before, out of the calendar.
  await period('วัน').click()
  await expect(page.getByRole('button', { name: 'วันถัดไป' })).toBeDisabled()
  await page.getByLabel('เลือกวัน').fill(lastMonth)
  const day = await ask('manager_report_day', { p_day: lastMonth })
  expect(day.bills).toBeGreaterThan(0)
  await expect(page.locator('[data-part="compare"]')).toContainText('ทั้งวันก่อน')
  await expect(page.locator('main')).not.toContainText('วันนี้ยังไม่จบ')
  await expect(kpi('ยอดขาย')).toContainText(baht(day.sales))

  await period('ปี').click()
  const months = page.locator('[data-month]')
  await expect(months).toHaveCount(12)
  await page.locator(`[data-month="${thisMonth.slice(0, 7)}"]`).click()
  await expect(period('เดือน')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('[data-part="month"]')).toHaveText(monthName(thisMonth))
  await expect(kpi('ยอดขาย')).toContainText(baht((await report()).sales))
})

test('3. expenses: filled in is not saved; saved; changed elsewhere; the answer lost', async () => {
  await setExpenses(thisMonth, null)
  await setExpenses(lastMonth, { rent: 12000, wages: 25000, utilities: 5600, other: 0 })
  await open('/manager')
  await expect(net()).toContainText('ยังไม่ใส่ค่าใช้จ่าย')
  await expect(saveExpenses()).toBeDisabled()

  await page.getByRole('button', { name: 'ใช้ตามเดือนก่อน' }).click()
  await expect(field('ค่าเช่า')).toHaveValue('12000')
  await expect(field('อื่นๆ')).toHaveValue('0')
  await expect(page.locator('[data-part="filled"]')).toContainText('ยังไม่ได้บันทึก')
  await expect(net()).toContainText('ยังไม่ใส่ค่าใช้จ่าย')
  expect(await expensesOf(thisMonth)).toBeNull()

  await field('อื่นๆ').fill('700')
  await saveExpenses().click()
  await expect(notice()).toContainText('บันทึกแล้ว')
  expect(await expensesOf(thisMonth)).toEqual({ rent: 12000, wages: 25000, utilities: 5600, other: 700 })
  const r = await report()
  if (r.sales > 0 && r.sales_unknown_cost < r.sales) {
    await expect(net()).toContainText('กำไรสุทธิถึงวันนี้ หักค่าใช้จ่ายทั้งเดือนแล้ว')
    await expect(net()).toContainText(baht(r.net_profit))
    await expect(net()).not.toContainText('ขาดทุน')
  } else {
    await expect(net()).toContainText('ยังไม่ใส่ต้นทุน')
  }

  // Somebody else first: refused, what was typed stays, what is saved is shown.
  await field('ค่าเช่า').fill('13000')
  await setExpenses(thisMonth, { rent: 12500, wages: 25000, utilities: 5600, other: 700 })
  await saveExpenses().click()
  await expect(notice()).toContainText('มีการแก้ก่อนหน้านี้')
  await expect(field('ค่าเช่า')).toHaveValue('13000')
  await expect(page.locator('main')).toContainText('บันทึกไว้ 12,500 บาท')
  expect((await expensesOf(thisMonth)).rent).toBe(12500)

  // Saved, but the answer never came: not called saved; sent again as it was.
  await page.route(rpc('manager_set_expenses'), async (route) => {
    await route.fetch()
    await route.abort()
  })
  await saveExpenses().click()
  await expect(notice()).toContainText('ยังไม่ทราบว่าบันทึกหรือไม่')
  await expect(notice()).not.toContainText('บันทึกแล้ว')
  await page.unroute(rpc('manager_set_expenses'))
  await notice().getByRole('button', { name: 'ลองอีกครั้ง' }).click()
  await expect(notice()).toContainText('บันทึกแล้ว')
  expect((await expensesOf(thisMonth)).rent).toBe(13000)
})

test('4. no connection; a month that does not come; no permission', async () => {
  await open('/manager')
  await expect(kpi('ยอดขาย')).toBeVisible()
  await context.setOffline(true)
  await expect(page.locator('.wt-banner')).toContainText('การเชื่อมต่อหลุด')
  await expect(kpi('ยอดขาย')).toBeVisible()
  await expect(saveExpenses()).toBeDisabled()
  await context.setOffline(false)
  await expect(page.locator('.wt-banner')).toHaveCount(0)

  await page.route(rpc('manager_report_month'), (route) => route.abort())
  await page.getByRole('button', { name: 'เดือนก่อน', exact: true }).click()
  await expect(page.locator('main')).toContainText('ยังดึงข้อมูลไม่ได้')
  await expect(page.locator('[data-part="kpis"]')).toHaveCount(0)
  await page.unroute(rpc('manager_report_month'))
  await page.getByRole('button', { name: 'ลองอีกครั้ง' }).click()
  await expect(page.locator('[data-part="month"]')).toHaveText(monthName(lastMonth))
  await expect(kpi('ยอดขาย')).toBeVisible()

  await page.route(rpc('manager_report_month'), (route) =>
    route.fulfill({ status: 400, json: { code: 'P0001', message: 'staff_not_allowed', details: null, hint: null } }),
  )
  await page.reload()
  await expect(page.locator('main')).toContainText('บัญชีนี้ไม่มีสิทธิ์แล้ว')
  await expect(page.locator('[data-part="kpis"]')).toHaveCount(0)
})

test('5. price and cost in one sheet; one of them in is said', async () => {
  await openMenu()
  const card = page.getByRole('region', { name: ITEM, exact: true })
  await expect(card).toContainText('ยังไม่ใส่ต้นทุน')
  await edit(`${ITEM} ราคาเดียว`).click()
  await expect(dialog().getByLabel('ราคาใหม่')).toHaveValue(String(row.price))
  await expect(dialog().getByRole('button', { name: 'ถัดไป' })).toBeDisabled()
  await dialog().getByLabel('ต้นทุนวัตถุดิบต่อชิ้น').fill('9')
  await page.screenshot({ path: `${SHOTS}/sheet-390.png` })
  await dialog().getByRole('button', { name: 'ถัดไป' }).click()
  await expect(dialog()).toContainText('ต้นทุน: ยังไม่ใส่ → 9 บาท')
  await dialog().getByRole('button', { name: 'ยืนยัน' }).click()
  await expect(notice()).toContainText('บันทึกแล้ว')
  const { data } = await api.rpc('manager_get_costs')
  const saved = data.variants.find((v: { variant_id: number }) => v.variant_id === row.variantId)
  expect(saved.cost).toBe(9)
  await expect(card).toContainText(`ทุน 9 · กำไรต่อชิ้น ${saved.profit} บาท`)
  await expect(card).toContainText('แก้ต้นทุนล่าสุด: ผู้จัดการ 1')

  // The price goes in, the cost does not.
  await page.route(rpc('manager_set_cost'), (route) => route.abort())
  await edit(`${ITEM} ราคาเดียว`).click()
  await dialog().getByLabel('ราคาใหม่').fill(String(row.price + 5))
  await dialog().getByLabel('ต้นทุนวัตถุดิบต่อชิ้น').fill('11')
  await dialog().getByRole('button', { name: 'ถัดไป' }).click()
  await dialog().getByRole('button', { name: 'ยืนยัน' }).click()
  await expect(notice()).toContainText('บันทึกราคาแล้ว แต่ยังไม่ทราบว่าต้นทุนบันทึกหรือไม่')
  await expect(card).toContainText(`${row.price + 5} บาท`)
  expect(await costOf('variant', row.variantId)).toBe(9)
  await page.unroute(rpc('manager_set_cost'))
  await notice().getByRole('button', { name: 'ลองอีกครั้ง' }).click()
  await expect(notice()).toContainText('บันทึกแล้ว')
  expect(await costOf('variant', row.variantId)).toBe(11)
})

test('6. "ของเพิ่ม" with its costs; category cards; a turned tablet keeps the sheet', async () => {
  await open('/manager/menu', 1280)
  const cards = page.getByRole('group', { name: 'หมวด', exact: true }).getByRole('button')
  await expect(cards.first()).toHaveAttribute('aria-pressed', 'true')
  await expect(cards.first().locator('img')).toHaveCount(1)
  await expect(page.locator('.mg-card img').first()).toBeVisible()
  await cards.filter({ hasText: 'ของเพิ่ม' }).click()
  await expect(cards.filter({ hasText: 'ของเพิ่ม' })).toHaveAttribute('aria-pressed', 'true')
  const name = `${option.group} ${option.name}`
  await edit(name).click()
  await dialog().getByLabel('ต้นทุนวัตถุดิบต่อชิ้น').fill('4')
  await page.setViewportSize({ width: 844, height: 1180 })
  await expect(page.locator('.wv')).toHaveCount(0)
  await expect(dialog().getByLabel('ต้นทุนวัตถุดิบต่อชิ้น')).toHaveValue('4')
  await dialog().getByRole('button', { name: 'ถัดไป' }).click()
  await dialog().getByRole('button', { name: 'ยืนยัน' }).click()
  await expect(notice()).toContainText('บันทึกแล้ว')
  expect(await costOf('option', option.id)).toBe(4)
})

test('7. prefers-reduced-motion: nothing moves', async () => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  for (const path of ['/manager', '/manager/menu', '/manager/export']) {
    await open(path, 1280)
    await expect(page.locator('[data-part="kpis"], .mg-card, .mx-card').first()).toBeVisible()
    const moving = await page.evaluate(() =>
      [...document.querySelectorAll('#root *')].filter((el) => {
        const s = getComputedStyle(el)
        return s.animationName !== 'none' || s.transitionDuration.split(',').some((d) => parseFloat(d) > 0)
      }).map((el) => el.className),
    )
    expect(moving, path).toEqual([])
  }
  await page.emulateMedia({ reducedMotion: null })
})
