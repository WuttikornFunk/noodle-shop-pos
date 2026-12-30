// T5.4b: the customer's "ส่งออเดอร์" in a real browser (390px) against the
// LOCAL Supabase stack. Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
// Each test makes its own dine-in table through a direct Postgres
// connection (SUPABASE_DB_URL, local only, as in the integration tests), so
// the 10-second limit of one test never meets another; its token comes
// from the T5.1 trigger. Orders are counted with SQL on that connection;
// the page itself only has the publishable key. Tables are switched off in
// afterAll (rows are never deleted). Ids are read by name; money values are
// SPEC.md 6.5 literals or read from the database, never computed here.
// Screenshots (390px): out/t54b-390-*.png (out/ is not committed).

// The callbacks of page.evaluate run in the browser.
/// <reference lib="dom" />

import { expect, test, type Locator, type Page } from '@playwright/test'
import pg from 'pg'

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const RPC = '**/rest/v1/rpc/customer_place_order'
const OUT = 'out'

const TEXT = {
  sending: 'กำลังส่ง…',
  unsure: 'ยังไม่แน่ใจว่าส่งถึงครัวหรือยัง กดส่งอีกครั้งได้ ระบบจะไม่สั่งซ้ำ',
  refusedSoldOut: 'ส่งไม่สำเร็จ มีรายการที่หมดแล้ว',
  tableBlocked: 'โต๊ะนี้สั่งผ่านลิงก์นี้ไม่ได้ กรุณาสแกน QR ที่โต๊ะอีกครั้ง หรือเรียกพนักงาน',
  sentBody: 'ครัวได้รับแล้ว ชำระเงินกับพนักงานเมื่อทานเสร็จ',
}

type Ids = { item_id: number; variant_id: number }
type Table = { id: number; token: string }

let db: pg.Client
const madeTables: number[] = []
let tea: Ids // ชาไทย ราคาเดียว 25 (one price: no variant name in the cart)
let rice: Ids // ข้าวไก่ตุ๋น พิเศษ 65
let soup: Ids // เกาเหลาไก่ตุ๋น ธรรมดา 55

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

/** A fresh dine-in table (short name: it shows in the "คุณนั่ง" box of the screenshots). */
async function newTable(): Promise<Table> {
  const name = `E2E ${++tableCount}-${Date.now().toString(36).slice(-4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token }
}

async function orderCount(tableId: number): Promise<number> {
  const row = await oneRow<{ n: string }>(
    `select count(*) as n from public.orders o join public.bills b on b.id = o.bill_id where b.table_id = $1`,
    [tableId],
  )
  return Number(row.n)
}

/** The saved copies of the table's orders, as the database has them. */
async function savedLines(tableId: number) {
  const result = await db.query<{ item_name: string; variant_name: string; quantity: number; line_total: number }>(
    `select oi.item_name, oi.variant_name, oi.quantity, p.line_total
       from public.order_items oi
       join public.order_item_prices p on p.order_item_id = oi.id
       join public.orders o on o.id = oi.order_id
       join public.bills b on b.id = o.bill_id
      where b.table_id = $1
      order by oi.id`,
    [tableId],
  )
  return result.rows
}

async function savedTotal(tableId: number): Promise<number> {
  const row = await oneRow<{ total: string }>(
    `select coalesce(sum(p.line_total), 0) as total
       from public.order_item_prices p
       join public.order_items oi on oi.id = p.order_item_id
       join public.orders o on o.id = oi.order_id
       join public.bills b on b.id = o.bill_id
      where b.table_id = $1`,
    [tableId],
  )
  return Number(row.total)
}

/** A cart line in the format of cart-storage.ts (v1). */
function line(key: string, ids: Ids, quantity: number, itemName: string, variantName: string | null) {
  return {
    key,
    item_id: ids.item_id,
    variant_id: ids.variant_id,
    options: [],
    quantity,
    dining: 'dine_in',
    note: null,
    display: { itemName, variantName, options: [] },
  }
}

function cartKey(tableId: number): string {
  return `noodle-shop.cart.v1.table.${tableId}`
}

function sendButton(page: Page): Locator {
  return page.locator('.cc-send')
}

/** Menu (with the cart saved on the phone), then "ดูตะกร้า": history is [menu, cart]. */
async function openCart(page: Page, table: Table, lines: unknown[]): Promise<void> {
  await page.goto(`/t/${table.token}`)
  await expect(page.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
  await page.evaluate(
    ([key, cart]) => localStorage.setItem(key, JSON.stringify({ v: 1, updatedAt: Date.now(), lines: JSON.parse(cart) })),
    [cartKey(table.id), JSON.stringify(lines)] as const,
  )
  await page.reload()
  await page.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(page.getByRole('heading', { name: 'ตะกร้า' })).toBeVisible()
  await expect(page.locator('.cc-total')).toBeVisible()
  await expect(sendButton(page)).toBeEnabled()
}

/** Full-page shot with the fixed bar at the bottom of the image. */
async function shot(page: Page, name: string): Promise<void> {
  const h = await page.evaluate(() => document.documentElement.scrollHeight)
  await page.setViewportSize({ width: 390, height: Math.max(844, h) })
  await page.waitForTimeout(150)
  await page.screenshot({ path: `${OUT}/${name}` })
  await page.setViewportSize({ width: 390, height: 844 })
}

async function noHorizontalScroll(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
}

function requestIds(bodies: (string | null)[]): string[] {
  return bodies.map((b) => (JSON.parse(b ?? '{}') as { p_request_id?: string }).p_request_id ?? '')
}

test.beforeAll(async () => {
  if (!dbUrl) throw new Error('Missing in .env: SUPABASE_DB_URL (see .env.example)')
  if (!isLocal(dbUrl)) throw new Error('Refusing to run: SUPABASE_DB_URL is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  tea = await variant('ชาไทย', 'ราคาเดียว')
  rice = await variant('ข้าวไก่ตุ๋น', 'พิเศษ')
  soup = await variant('เกาเหลาไก่ตุ๋น', 'ธรรมดา')
})

test.afterAll(async () => {
  if (!db) return
  if (madeTables.length > 0) {
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. a normal order: "ส่งออเดอร์แล้ว", the cart is empty, one order with the database prices', async ({ page }) => {
  const table = await newTable()
  await openCart(page, table, [
    line('a', rice, 1, 'ข้าวไก่ตุ๋น', 'พิเศษ'),
    line('b', tea, 2, 'ชาไทย', null),
    line('c', soup, 1, 'เกาเหลาไก่ตุ๋น', 'ธรรมดา'),
  ])
  await expect(sendButton(page)).toHaveText('ส่งออเดอร์')
  expect(await noHorizontalScroll(page)).toBe(true)
  await shot(page, 't54b-390-cart-ready.png')

  // Hold the request to see "กำลังส่ง…".
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  const bodies: (string | null)[] = []
  await page.route(RPC, async (route) => {
    bodies.push(route.request().postData())
    await held
    await route.continue()
  })
  await sendButton(page).click()
  await expect(sendButton(page)).toHaveText(TEXT.sending)
  await expect(sendButton(page)).toHaveAttribute('aria-busy', 'true')
  await expect(sendButton(page)).toBeDisabled()
  await shot(page, 't54b-390-sending.png')
  release()

  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
  await expect(page).toHaveURL(/\/sent$/)
  await expect(page.getByText(TEXT.sentBody)).toBeVisible()
  await page.unroute(RPC)

  // Only the six fields per line went out: no price.
  expect(bodies).toHaveLength(1)
  expect(bodies[0]).not.toMatch(/price|total/)

  expect(await orderCount(table.id)).toBe(1)
  const saved = await savedLines(table.id)
  // SPEC 6.5: ข้าวไก่ตุ๋น พิเศษ 65, ชาไทย 25 × 2 = 50, เกาเหลาไก่ตุ๋น ธรรมดา 55
  expect(saved).toEqual([
    { item_name: 'ข้าวไก่ตุ๋น', variant_name: 'พิเศษ', quantity: 1, line_total: 65 },
    { item_name: 'ชาไทย', variant_name: 'ราคาเดียว', quantity: 2, line_total: 50 },
    { item_name: 'เกาเหลาไก่ตุ๋น', variant_name: 'ธรรมดา', quantity: 1, line_total: 55 },
  ])
  // The page shows exactly the database's figures.
  const rows = page.locator('.cs-row')
  await expect(rows).toHaveCount(3)
  await expect(rows.nth(0)).toHaveText(/ข้าวไก่ตุ๋น พิเศษ\s*× 1\s*65 บาท/)
  await expect(rows.nth(1)).toHaveText(/^ชาไทย\s*× 2\s*50 บาท$/) // one price: no "ราคาเดียว"
  await expect(rows.nth(2)).toHaveText(/เกาเหลาไก่ตุ๋น ธรรมดา\s*× 1\s*55 บาท/)
  await expect(page.locator('.cs-total-value')).toHaveText(`${await savedTotal(table.id)} บาท`)
  await expect(page.locator('.cs-notice')).toHaveCount(0)
  expect(await noHorizontalScroll(page)).toBe(true)
  await shot(page, 't54b-390-sent.png')

  // The cart and the pending request are forgotten on the phone.
  const stored = await page.evaluate(
    (id) => [localStorage.getItem(`noodle-shop.cart.v1.table.${id}`), localStorage.getItem(`noodle-shop.order-request.v1.table.${id}`)],
    table.id,
  )
  expect(stored).toEqual([null, null])
  // Nothing in storage holds the token.
  const all = await page.evaluate(() => Object.keys(localStorage).map((k) => k + localStorage.getItem(k)).join())
  expect(all).not.toContain(table.token)

  // Browser back: the menu, with no cart.
  await page.goBack()
  await expect(page.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
  await expect(page.locator('.cm-cartbar')).toHaveCount(0)

  // "สั่งเพิ่ม" goes back to the menu; a reload of /sent goes to the menu too.
  await page.goForward()
  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
  await page.getByRole('button', { name: 'สั่งเพิ่ม' }).click()
  await expect(page.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
  await page.goto(`/t/${table.token}/sent`)
  await expect(page.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/t/${table.token}$`))
  expect(await orderCount(table.id)).toBe(1)
})

test('2. the answer is lost after the server made the order: "unsure", then a retry gets the same order', async ({
  page,
}) => {
  const table = await newTable()
  await openCart(page, table, [line('a', tea, 1, 'ชาไทย', null)])

  const bodies: (string | null)[] = []
  let calls = 0
  await page.route(RPC, async (route) => {
    bodies.push(route.request().postData())
    if (++calls === 1) {
      await route.fetch() // the request reaches the real Supabase ...
      await route.abort('failed') // ... and the answer never reaches the page
    } else {
      await route.continue()
    }
  })

  await sendButton(page).click()
  await expect(page.getByRole('alert').filter({ hasText: TEXT.unsure })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toHaveCount(0)
  await expect(page.locator('.cc-line')).toHaveCount(1)
  await expect(sendButton(page)).toBeEnabled()
  expect(await orderCount(table.id)).toBe(1) // it did reach the kitchen
  await shot(page, 't54b-390-unsure.png')

  await sendButton(page).click()
  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
  expect(await orderCount(table.id)).toBe(1)
  const [first, second] = requestIds(bodies)
  expect(first).toMatch(/^[0-9a-f-]{36}$/)
  expect(second).toBe(first)
  // The same figures as the database (the replayed answer).
  await expect(page.locator('.cs-total-value')).toHaveText(`${await savedTotal(table.id)} บาท`)
})

test('3. the network is down before the request leaves: "unsure", then a retry orders once', async ({
  page,
  context,
}) => {
  const table = await newTable()
  await openCart(page, table, [line('a', soup, 1, 'เกาเหลาไก่ตุ๋น', 'ธรรมดา')])

  await context.setOffline(true)
  await sendButton(page).click()
  await expect(page.getByRole('alert').filter({ hasText: TEXT.unsure })).toBeVisible()
  await expect(page.locator('.cc-line')).toHaveCount(1)
  expect(await orderCount(table.id)).toBe(0)

  await context.setOffline(false)
  await sendButton(page).click()
  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
  expect(await orderCount(table.id)).toBe(1)
})

test('4. two presses in one go: one request, one order', async ({ page }) => {
  const table = await newTable()
  await openCart(page, table, [line('a', tea, 1, 'ชาไทย', null)])

  let calls = 0
  page.on('request', (r) => {
    if (r.url().includes('/rpc/customer_place_order')) calls++
  })
  // Two clicks in the same frame: React has not re-rendered in between.
  await sendButton(page).evaluate((b: HTMLButtonElement) => {
    b.click()
    b.click()
  })
  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
  expect(calls).toBe(1)
  expect(await orderCount(table.id)).toBe(1)

  // And a real double click on another table.
  const other = await newTable()
  await openCart(page, other, [line('a', tea, 1, 'ชาไทย', null)])
  await sendButton(page).dblclick()
  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
  expect(await orderCount(other.id)).toBe(1)
})

test('5. a second order from the same table within 10 s (another tab): countdown, cart kept, then it sends', async ({
  page,
  context,
}) => {
  const table = await newTable()
  await openCart(page, table, [line('a', tea, 1, 'ชาไทย', null)])
  const other = await context.newPage()
  await openCart(other, table, [line('a', rice, 1, 'ข้าวไก่ตุ๋น', 'พิเศษ')])

  await sendButton(page).click()
  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()

  const bodies: (string | null)[] = []
  other.on('request', (r) => {
    if (r.url().includes('/rpc/customer_place_order')) bodies.push(r.postData())
  })
  await sendButton(other).click()
  const wait = other.getByRole('status').filter({ hasText: /รออีก \d+ วินาทีแล้วกดส่งได้/ })
  await expect(wait).toBeVisible()
  await expect(sendButton(other)).toBeDisabled()
  await expect(other.locator('.cc-line')).toHaveCount(1)
  const first = Number((await other.locator('.cc-wait [aria-hidden]').textContent())?.match(/\d+/)?.[0])
  expect(first).toBeGreaterThanOrEqual(1)
  expect(first).toBeLessThanOrEqual(10)
  await shot(other, 't54b-390-too-soon.png')
  // It counts down on screen.
  await expect
    .poll(async () => Number((await other.locator('.cc-wait [aria-hidden]').textContent())?.match(/\d+/)?.[0]), {
      timeout: 5000,
    })
    .toBeLessThan(first)
  expect(await orderCount(table.id)).toBe(1)

  // At 0 the button works again, the message is gone, and the order goes out.
  await expect(sendButton(other)).toBeEnabled({ timeout: 15_000 })
  await expect(other.locator('.cc-wait')).toHaveCount(0)
  await sendButton(other).click()
  await expect(other.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
  expect(await orderCount(table.id)).toBe(2)
  // The same request id after the wait.
  const ids = requestIds(bodies)
  expect(ids).toHaveLength(2)
  expect(ids[1]).toBe(ids[0])
})

test('6. a dish is switched off while the customer is on the cart: refused, the line is marked "หมดแล้ว"', async ({
  page,
}) => {
  const table = await newTable()
  await openCart(page, table, [line('a', rice, 1, 'ข้าวไก่ตุ๋น', 'พิเศษ'), line('b', tea, 1, 'ชาไทย', null)])
  try {
    await db.query('update public.menu_items set is_available = false where id = $1', [tea.item_id])
    await sendButton(page).click()
    await expect(page.getByRole('alert').filter({ hasText: TEXT.refusedSoldOut })).toBeVisible()
    const teaLine = page.locator('.cc-line').filter({ hasText: 'ชาไทย' })
    await expect(teaLine).toHaveAttribute('data-refused', 'true')
    await expect(teaLine.locator('.cc-reason')).toHaveText('หมดแล้ว')
    await expect(page.locator('.cc-line[data-refused="true"]')).toHaveCount(1)
    await expect(page.getByRole('alert').filter({ hasText: 'มี 1 รายการที่สั่งไม่ได้' })).toBeVisible()
    await expect(sendButton(page)).toBeDisabled()
    expect(await orderCount(table.id)).toBe(0)
    await shot(page, 't54b-390-refused-sold-out.png')
  } finally {
    await db.query('update public.menu_items set is_available = true where id = $1', [tea.item_id])
  }
})

test('7. the table was switched off: "สั่งผ่านลิงก์นี้ไม่ได้", no countdown', async ({ page }) => {
  const table = await newTable()
  await openCart(page, table, [line('a', tea, 1, 'ชาไทย', null)])
  await db.query('update public.tables set is_active = false where id = $1', [table.id])
  await sendButton(page).click()
  await expect(page.getByRole('alert').filter({ hasText: TEXT.tableBlocked })).toBeVisible()
  await expect(page.locator('.cc-wait')).toHaveCount(0)
  await expect(page.locator('.cc-line')).toHaveCount(1)
  expect(await orderCount(table.id)).toBe(0)
  await shot(page, 't54b-390-table-blocked.png')
})

test('8. the price changed between the cart and the send: the sent total is the database\'s, with a notice', async ({
  page,
}) => {
  const table = await newTable()
  await openCart(page, table, [line('a', tea, 2, 'ชาไทย', null)])
  await expect(page.locator('.cc-total')).toHaveText('50 บาท')
  try {
    await db.query('update public.menu_variants set price = 30 where id = $1', [tea.variant_id])
    await sendButton(page).click()
    await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
    const total = await savedTotal(table.id)
    expect(total).toBe(60) // 30 × 2, the database's figure
    await expect(page.locator('.cs-total-value')).toHaveText('60 บาท')
    await expect(page.getByText('ราคาปรับตามเมนูล่าสุด ยอดที่ส่งคือ 60 บาท')).toBeVisible()
  } finally {
    await db.query('update public.menu_variants set price = 25 where id = $1', [tea.variant_id])
  }
})
