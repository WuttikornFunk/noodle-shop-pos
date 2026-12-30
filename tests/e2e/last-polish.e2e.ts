// The last round on the look, in a real browser against the LOCAL stack.
// Run: npm run test:e2e (local only). Before: npm run db:reset && npm run dev:users
//
//   1. a browser in dark mode: every page stays light, and every scroll bar is
//      in the shop's colours, for the three roles, the customer, the receipt
//      and the login page, narrow and wide
//   2. the kitchen: from 60 minutes "รอ 1 ชม. 5 นาที"; nothing is cut at 360px
//   3. the login page: two parts in the frame (wide), the cartoon above the form
//      (narrow), the button on the first screen of a phone, also with the demo's
//      note, which is cream; a real error is red
//   4. no permission / the account not loaded / loading: white head, a card in the middle
//   5. dish cards: the prices of a row on one line, "+" and "− n +" beside no price

/// <reference lib="dom" />

import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'
import { DEMO_TEXT } from '../../src/demo/texts.ts'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const ROLE = '**/rest/v1/rpc/my_role'
const LINE = 'rgb(227, 216, 191)' // the thumb of every scroll bar
const WHITE = 'rgb(255, 255, 255)'
const PEACH = 'rgb(252, 235, 221)'
const CREAM_NOTE = 'rgb(255, 244, 214)'
const RED = 'rgb(142, 27, 27)'
const RED_BG = 'rgb(251, 234, 234)'
const SHOP = 'เส้นอ้วนข้าวอ้วน'
const PITCH = 'สั่งผ่าน QR ส่งเข้าครัว เก็บเงิน และดูกำไรในที่เดียว'
const DEMO_PORT = 5184
const DEMO_SITE = `http://localhost:${DEMO_PORT}`

type Table = { id: number; name: string; token: string }

let db: pg.Client
let waiterId = ''
let managerId = ''
let tea = { item_id: 0, variant_id: 0 }
let demo: ChildProcess | undefined
const madeTables: number[] = []

test.use({ actionTimeout: 10_000, navigationTimeout: 15_000 })

const isLocal = (u: string) => ['localhost', '127.0.0.1'].includes(new URL(u).hostname)
const css = (at: Locator, name: string) => at.first().evaluate((e, n) => getComputedStyle(e).getPropertyValue(n), name)
const box = async (at: Locator) => (await at.boundingBox())!

async function newTable(): Promise<Table> {
  const name = `โต๊ะ V${madeTables.length}${Date.now().toString(36).slice(-3)}`
  const made = await db.query<{ id: string }>(`insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9600) returning id`, [name])
  const id = Number(made.rows[0].id)
  madeTables.push(id)
  const { rows } = await db.query<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, name, token: rows[0].token }
}

/** One ชาไทย (25 baht) for the table, ordered `minutes` minutes ago. */
async function order(table: Table, minutes = 0): Promise<void> {
  await db.query('begin')
  try {
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [waiterId])
    await db.query('set local role authenticated')
    const placed = await db.query<{ order_id: string }>('select order_id from public.staff_place_order($1, $2::jsonb)', [
      table.id,
      JSON.stringify([{ ...tea, options: [], quantity: 1 }]),
    ])
    await db.query('reset role')
    if (minutes > 0) {
      // The time of an order can never be changed: its guard is off for this
      // one update, inside the transaction (as in look-kitchen.e2e.ts).
      await db.query('alter table public.orders disable trigger orders_guard')
      await db.query('update public.orders set created_at = now() - make_interval(mins => $2) where id = $1', [placed.rows[0].order_id, minutes])
      await db.query('alter table public.orders enable trigger orders_guard')
    }
    await db.query('commit')
  } catch (e) {
    await db.query('rollback')
    throw e
  }
}

/** A paid bill of the table and the token of its receipt. */
async function paid(table: Table): Promise<{ bill: number; receipt: string }> {
  const bill = Number((await db.query<{ id: string }>(`select id from public.bills where table_id = $1 and status = 'open'`, [table.id])).rows[0].id)
  await db.query(`select public.record_payment($1, 'cash', 25, $2::uuid, 25)`, [bill, waiterId])
  const { rows } = await db.query<{ token: string }>(
    'select r.token from public.receipt_tokens r join public.payments p on p.id = r.payment_id where p.bill_id = $1',
    [bill],
  )
  return { bill, receipt: rows[0]?.token ?? '' }
}

async function logIn(page: Page, who: string): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(`noodle-shop+${who}@example.com`)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).not.toHaveURL(/\/login$/)
}

/** What is still dark, or has a scroll bar in the browser's own colours. */
const notInTheme = (page: Page) =>
  page.evaluate((line) => {
    const wrong: string[] = []
    const page = getComputedStyle(document.documentElement)
    if (page.colorScheme !== 'light') wrong.push(`the page: color-scheme ${page.colorScheme}`)
    if (!page.scrollbarColor.startsWith(line)) wrong.push(`the page: scrollbar-color ${page.scrollbarColor}`)
    for (const e of document.querySelectorAll('body, body *')) {
      const s = getComputedStyle(e)
      if (s.colorScheme !== 'light') wrong.push(`${e.tagName}.${e.className}: color-scheme ${s.colorScheme}`)
      const scrolls = [s.overflowX, s.overflowY].some((o) => o === 'auto' || o === 'scroll')
      if (scrolls && s.scrollbarWidth !== 'none' && !s.scrollbarColor.startsWith(line)) wrong.push(`${e.tagName}.${e.className}: scrollbar-color ${s.scrollbarColor}`)
    }
    return [...new Set(wrong)].slice(0, 10)
  }, LINE)

const noSideways = async (page: Page, at: string) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), at).toBeLessThanOrEqual(0)

test.beforeAll(async () => {
  if (!dbUrl || !supabaseUrl || !password) throw new Error('Missing values in .env (see .env.example)')
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  const staff = async (who: string) => (await db.query<{ id: string }>('select id from auth.users where email = $1', [`noodle-shop+${who}@example.com`])).rows[0].id
  waiterId = await staff('waiter1')
  managerId = await staff('manager1')
  const { rows } = await db.query<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name = 'ชาไทย'`,
  )
  tea = { item_id: Number(rows[0].item_id), variant_id: Number(rows[0].variant_id) }
})

test.afterAll(async () => {
  demo?.kill()
  if (!db) return
  if (madeTables.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by last-polish', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
      [madeTables, managerId],
    )
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

// 1 -------------------------------------------------------------------------

async function darkPages(browser: Browser, who: string | null, pages: [path: string, ready: string][], press?: string): Promise<void> {
  const context = await browser.newContext({ colorScheme: 'dark', locale: 'th-TH' })
  const page = await context.newPage()
  if (who !== null) await logIn(page, who)
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 })
    for (const [path, ready] of pages) {
      await page.goto(path)
      if (press && path === '/kitchen') await page.getByRole('button', { name: press }).click()
      await expect(page.locator(ready).first(), `${who} ${path.split('/')[1]} ${width}`).toBeVisible({ timeout: 30_000 })
      expect(await notInTheme(page), `${who} ${path.replace(/^\/(t|r)\/[^/]+/, '/$1/…')} at ${width}px`).toEqual([])
    }
  }
  await context.close()
}

test('1a. dark mode: login, the customer, the receipt', async ({ browser }) => {
  const [open, closed] = [await newTable(), await newTable()]
  await order(open)
  await order(closed)
  const { receipt } = await paid(closed)
  expect(receipt).not.toBe('')
  await darkPages(browser, null, [
    ['/login', '.lg-form'],
    [`/t/${open.token}`, '.cm-card'],
    [`/t/${open.token}/item/${tea.item_id}`, '.cd-add'],
    [`/t/${open.token}/cart`, 'main'],
    [`/t/${open.token}/bill`, '.cb-total-value'],
    [`/r/${receipt}`, '.rc-card'],
  ])
})

test('1b. dark mode: the kitchen, and what it may not open', async ({ browser }) => {
  await order(await newTable())
  await darkPages(browser, 'kitchen1', [['/kitchen', '#kb-panel-board article'], ['/manager', 'h1']], 'เริ่มรับออเดอร์')
})

test('1c. dark mode: the waiter', async ({ browser }) => {
  const [open, closed] = [await newTable(), await newTable()]
  await order(open)
  await order(closed)
  const { bill } = await paid(closed)
  await darkPages(browser, 'waiter1', [
    ['/waiter', '.wt-cards'],
    [`/waiter/table/${open.id}`, '.wt-total'],
    [`/waiter/table/${open.id}/order`, '.cm-card'],
    [`/waiter/bill/${bill}`, '.wt-tag--bill-paid'],
  ])
})

test('1d. dark mode: the manager, with the kitchen in the frame', async ({ browser }) => {
  await order(await newTable())
  await darkPages(
    browser,
    'manager1',
    [
      ['/manager', '[data-part="kpis"]'],
      ['/manager/menu', '.mg-card'],
      ['/manager/export', '.mx-card'],
      ['/kitchen', '#kb-panel-board article'],
      ['/waiter', '.wt-cards'],
    ],
    'เริ่มรับออเดอร์',
  )
})

// 2 -------------------------------------------------------------------------

test('2. the kitchen: hours and minutes from 60 minutes, inside the card at 360px', async ({ page }) => {
  const waits: [number, string][] = [
    [58, 'รอ 58 นาที'],
    [65, 'รอ 1 ชม. 5 นาที'],
    [120, 'รอ 2 ชม.'],
    [754, 'รอ 12 ชม. 34 นาที'],
  ]
  const tables: Table[] = []
  for (const [minutes] of waits) {
    const table = await newTable()
    await order(table, minutes)
    tables.push(table)
  }
  await page.setViewportSize({ width: 360, height: 800 })
  await logIn(page, 'kitchen1')
  await page.getByRole('button', { name: 'เริ่มรับออเดอร์' }).click()
  for (const [i, [, text]] of waits.entries()) {
    const card = page.locator(`#kb-panel-board article[aria-label="${tables[i].name}"]`)
    const wait = card.locator('.kb-wait')
    await expect(wait).toHaveText(text, { timeout: 30_000 })
    await expect(wait).toHaveClass(/kb-wait--long/)
    const [w, c, clock] = [await box(wait), await box(card), await box(card.locator('.kb-time > span'))]
    expect(w.height, `${text}: one line`).toBeLessThan(40)
    expect(w.x + w.width).toBeLessThanOrEqual(c.x + c.width)
    expect(Math.abs(w.y + w.height - (clock.y + clock.height)), `${text}: beside the time of the order`).toBeLessThan(12)
  }
  await noSideways(page, '360px')
})

// 3 -------------------------------------------------------------------------

test('3a. login, wide: a white frame, the peach part on the left, the form on the right', async ({ page }) => {
  for (const width of [1280, 1536]) {
    await page.setViewportSize({ width, height: 844 })
    await page.goto('/login')
    const [frame, shop, form] = [page.locator('.lg-frame'), page.locator('.lg-shop'), page.locator('.lg-form')]
    await expect(form).toBeVisible()
    expect([await css(frame, 'background-color'), await css(frame, 'border-top-left-radius')]).toEqual([WHITE, '34px'])
    expect(await css(shop, 'background-color')).toBe(PEACH)
    await expect(shop).toContainText(SHOP)
    await expect(shop.getByText(PITCH)).toBeVisible()
    const [f, s, m] = [await box(frame), await box(shop), await box(form)]
    expect(s.x + s.width).toBeLessThanOrEqual(m.x)
    expect(m.x + m.width).toBeLessThanOrEqual(f.x + f.width)
    expect((await box(shop.locator('img'))).width).toBeGreaterThanOrEqual(200)
    // the frame stands on the light green ground with its two circles
    expect(await css(page.locator('.lg'), 'background-image')).toContain('radial-gradient')
    expect(await css(page.locator('.lg'), 'background-color')).toBe('rgb(223, 233, 220)')
    expect(f.y + f.height).toBeLessThanOrEqual(844)
    await noSideways(page, `${width}px`)
  }
})

test('3b. login, narrow: the cartoon and the name, then the form; a real error is red', async ({ page }) => {
  for (const width of [320, 360, 390, 768]) {
    await page.setViewportSize({ width, height: 844 })
    await page.goto('/login')
    const [shop, form] = [page.locator('.lg-shop'), page.locator('.lg-form')]
    await expect(shop.locator('img')).toBeVisible()
    await expect(shop).toContainText(SHOP)
    expect((await box(shop)).y + (await box(shop)).height).toBeLessThanOrEqual((await box(form)).y)
    await expect(page.getByRole('button', { name: 'เข้าสู่ระบบ' })).toBeInViewport({ ratio: 1 })
    await noSideways(page, `${width}px`)
  }
  await page.getByLabel('อีเมล').fill('nobody@example.com')
  await page.getByLabel('รหัสผ่าน').fill('not-the-password')
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  const alert = page.getByRole('alert')
  await expect(alert).toBeVisible()
  expect([await css(alert, 'color'), await css(alert, 'background-color')]).toEqual([RED, RED_BG])
})

test('3c. login of the demo: the cream note, the button still on the first screen', async ({ page }) => {
  // the demo mode is made as in demo-mode.e2e.ts
  const demoUrl = new URL(supabaseUrl)
  demoUrl.hostname = 'demo.localhost'
  demo = spawn(process.execPath, [join('node_modules', 'vite', 'bin', 'vite.js'), '--port', String(DEMO_PORT), '--strictPort'], {
    env: { ...process.env, VITE_SUPABASE_URL: demoUrl.origin },
    stdio: 'ignore',
  })
  await expect.poll(() => fetch(DEMO_SITE).then((r) => r.ok, () => false), { timeout: 30_000 }).toBe(true)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${DEMO_SITE}/login`)
  const note = page.getByText(DEMO_TEXT.login)
  await expect(note).toBeVisible()
  expect(await css(note, 'background-color')).toBe(CREAM_NOTE)
  expect(await css(note, 'color')).toBe('rgb(26, 36, 25)')
  await expect(note).not.toHaveRole('alert')
  await expect(page.getByRole('button', { name: 'เข้าสู่ระบบ' })).toBeInViewport({ ratio: 1 })
})

// 4 -------------------------------------------------------------------------

async function centredCard(page: Page): Promise<void> {
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 844 })
    const head = page.locator('.wt-header')
    expect(await css(head, 'background-color')).toBe(WHITE)
    await expect(head.locator('img')).toBeVisible()
    await expect(head).toContainText(SHOP)
    const card = page.locator('main .sp-card')
    expect([await css(card, 'background-color'), await css(card, 'border-top-left-radius')]).toEqual([WHITE, '26px'])
    const c = await box(card)
    expect(Math.abs(c.x + c.width / 2 - width / 2), `${width}px`).toBeLessThanOrEqual(1)
    await noSideways(page, `${width}px`)
  }
}

test('4. no permission, the account not loaded, loading: one look', async ({ page }) => {
  await logIn(page, 'kitchen1')
  await page.goto('/manager')
  await expect(page.locator('.sp-card').getByRole('heading', { name: 'ไม่มีสิทธิ์เข้าหน้านี้' })).toBeVisible()
  await centredCard(page)

  await page.route(ROLE, (route) => route.abort())
  await page.goto('/manager')
  await expect(page.locator('.sp-card').getByRole('alert')).toHaveText('โหลดข้อมูลบัญชีไม่สำเร็จ', { timeout: 20_000 })
  await centredCard(page)
  await page.unroute(ROLE)

  let answer = () => {}
  const wait = new Promise<void>((resolve) => (answer = resolve))
  await page.route(ROLE, async (route) => {
    await wait
    await route.continue().catch(() => {})
  })
  await page.goto('/manager')
  await expect(page.locator('.sp-card').getByText('กำลังโหลด…')).toBeVisible()
  await centredCard(page)
  answer()
})

// 5 -------------------------------------------------------------------------

/** Rows of cards whose prices are not on one line, and "+" / "− n +" over a price. */
const crooked = (page: Page) =>
  page.evaluate(() => {
    const wrong: string[] = []
    const rows = new Map<string, { name: string; bottom: number }[]>()
    for (const [s, section] of [...document.querySelectorAll('.cm-section')].entries()) {
      for (const card of section.querySelectorAll('.cm-card')) {
        const name = card.querySelector('.cm-card-name')!.textContent!
        const price = card.querySelector('.cm-price')
        if (!price) continue
        const p = price.getBoundingClientRect()
        const key = `${s}:${Math.round(card.getBoundingClientRect().top)}`
        rows.set(key, [...(rows.get(key) ?? []), { name, bottom: p.bottom }])
        for (const other of card.querySelectorAll('.cm-add, .cm-stepper, .cm-badge')) {
          const o = other.getBoundingClientRect()
          if (o.left < p.right && p.left < o.right && o.top < p.bottom && p.top < o.bottom) wrong.push(`${name}: ${other.className} over the price`)
        }
        const [badge, add] = [card.querySelector('.cm-badge')?.getBoundingClientRect(), card.querySelector('.cm-add')?.getBoundingClientRect()]
        if (badge && add && badge.right > add.left && badge.bottom > add.top) wrong.push(`${name}: the badge under the "+"`)
        const value = card.querySelector('.cm-step-value')?.getBoundingClientRect()
        for (const step of value ? card.querySelectorAll('.cm-step') : []) {
          const b = step.getBoundingClientRect()
          if (b.left < value!.right - 0.5 && value!.left < b.right - 0.5) wrong.push(`${name}: a button over the number`)
        }
      }
    }
    for (const row of rows.values()) {
      const at = row.map((c) => c.bottom)
      if (Math.max(...at) - Math.min(...at) > 1) wrong.push(row.map((c) => `${c.name} ${c.bottom.toFixed(0)}`).join(' | '))
    }
    return wrong
  })

async function straightPrices(page: Page, widths: number[]): Promise<void> {
  const water = page.locator('.cm-section .cm-card').filter({ hasText: 'น้ำเปล่าขวด' })
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 })
    await expect(water).toBeAttached()
    await page.locator('.cm-tab', { hasText: 'เครื่องดื่ม' }).click()
    await expect(water).toBeInViewport()
    expect(await crooked(page), `${width}px`).toEqual([])
    await page.getByRole('button', { name: 'เพิ่มน้ำเปล่าขวด' }).click()
    await expect(water.locator('.cm-step-value')).toHaveText('1')
    expect(await crooked(page), `${width}px, one in the cart`).toEqual([])
    await water.locator('.cm-step').first().click()
    await expect(water.locator('.cm-step-value')).toHaveCount(0)
  }
}

test('5a. the customer: the prices of a row on one line', async ({ page }) => {
  const table = await newTable()
  await page.goto(`/t/${table.token}`)
  await straightPrices(page, [320, 360, 390, 1280])
})

test('5b. the waiter: the same cards, narrow and wide', async ({ page }) => {
  const table = await newTable()
  await logIn(page, 'waiter1')
  await page.goto(`/waiter/table/${table.id}/order`)
  await straightPrices(page, [360, 390, 1280, 1536])
})
