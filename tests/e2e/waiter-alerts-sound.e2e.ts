// T6.3 (part 3b): the waiter's alert sound, vibration and screen lock in a real
// browser against the LOCAL Supabase stack. Whether a sound is HEARD and the
// screen stays on is tested by hand on a phone; here the plays
// are counted (data-chimes), and navigator.vibrate / wakeLock are fakes that
// count their calls.
// Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
//
// One waiter phone (waiter1); other devices order through SQL. Tests run in
// order and share the page.
//   1. not turned on: the bar says so; the order alert works; no sound,
//      vibration or lock
//   2. turning it on: the sample plays, the lock is asked
//   3. a new order: one ring and one vibration; the same order never again
//   4. back to the tab: once more while unacknowledged, quiet otherwise
//   5. offline, two orders, back online: one ring
//   6. muted: orange, no ring or vibration, alerts still shown; remembered
//   7. after a page load: "แตะเพื่อเปิดเสียงอีกครั้ง", no lock until tapped
//   8. the lock refused: the bar says to lengthen the screen timeout
//   9. the other pages keep it on; the total box is not covered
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

type Table = { id: number; token: string; name: string }
type Fakes = { __vibrations: number; __locks: number }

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
  const name = `โต๊ะ N${++tableCount}${Date.now().toString(36).slice(-3)}`
  const row = await db.query<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9600) returning id`,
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

const sound = (page: Page) => page.locator('.wn')
const soundText = (page: Page) => page.locator('.wn-text')
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const barText = (page: Page) => page.locator('.wa-text')
const chimes = async (page: Page) => Number(await sound(page).getAttribute('data-chimes'))
const vibrations = (page: Page) => page.evaluate(() => (window as unknown as Fakes).__vibrations)
const locks = (page: Page) => page.evaluate(() => (window as unknown as Fakes).__locks)

/** Every order id the watcher has received. */
const delivered = new Set<number>()

async function received(orderId: number): Promise<void> {
  await expect.poll(() => delivered.has(orderId), { timeout: 20_000 }).toBe(true)
  await waiter.waitForTimeout(300)
}

async function loadAgain(): Promise<void> {
  const answered = waiter.waitForResponse('**/rest/v1/rpc/waiter_get_new_orders')
  await waiter.evaluate(() => window.dispatchEvent(new Event('online')))
  await answered
  await waiter.waitForTimeout(300)
}

async function setVisibility(state: 'visible' | 'hidden'): Promise<void> {
  await waiter.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

async function toCards(): Promise<void> {
  await waiter.goto('/waiter')
  await expect(waiter.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
}

async function acknowledge(): Promise<void> {
  await button(waiter, 'รับทราบ').click()
  await expect(waiter.locator('.wa-bar')).toHaveCount(0)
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
  // sessionStorage 'refuse-lock' makes the fake wake lock refuse.
  await context.addInitScript(() => {
    const w = window as unknown as Fakes
    w.__vibrations = 0
    w.__locks = 0
    Object.defineProperty(navigator, 'vibrate', {
      configurable: true,
      value: () => {
        w.__vibrations++
        return true
      },
    })
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: {
        request: async () => {
          w.__locks++
          if (sessionStorage.getItem('refuse-lock')) throw new Error('NotAllowedError')
          return { released: false, release: async () => {}, addEventListener: () => {} }
        },
      },
    })
  })
  waiter = await context.newPage()
  waiter.on('response', (r) => {
    if (!r.url().includes('/rpc/waiter_get_new_orders') || !r.ok()) return
    void r.json().then(
      (body: { orders: { order_id: number }[] }) => body.orders.forEach((o) => delivered.add(o.order_id)),
      () => {},
    )
  })
  await waiter.goto('/login')
  await waiter.getByLabel('อีเมล').fill(WAITER1)
  await waiter.getByLabel('รหัสผ่าน').fill(password)
  await waiter.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(waiter).toHaveURL(/\/waiter$/)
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

test('1. not turned on: the order alert works; no sound, vibration or lock', async () => {
  await toCards()
  await expect(soundText(waiter)).toHaveText('ยังไม่ได้เปิดเสียงแจ้งออเดอร์')
  const table = await newTable()
  await customerOrder(table)
  await expect(barText(waiter)).toHaveText(`ออเดอร์ใหม่: ${table.name}`, { timeout: 15_000 })
  await expect(waiter).toHaveTitle('(1) ออเดอร์ใหม่')
  expect(await chimes(waiter)).toBe(0)
  expect(await vibrations(waiter)).toBe(0)
  expect(await locks(waiter)).toBe(0)
  await acknowledge()
})

test('2. "เปิดการแจ้งเตือน": the sample plays at once and the lock is asked', async () => {
  await button(waiter, 'เปิดการแจ้งเตือน').click()
  await expect(soundText(waiter)).toHaveText('แจ้งเตือนเปิดอยู่')
  await expect(sound(waiter)).toHaveAttribute('data-chimes', '1')
  await expect.poll(() => locks(waiter)).toBe(1)
  await expect(button(waiter, 'ปิดเสียง')).toBeVisible()
  await button(waiter, 'ลองเสียง').click()
  await expect(sound(waiter)).toHaveAttribute('data-chimes', '2')
  expect(await vibrations(waiter)).toBe(0)
})

test('3. a new order: one ring and one vibration; never again for the same order', async () => {
  const table = await newTable()
  const before = await chimes(waiter)
  await received(await customerOrder(table))
  expect(await chimes(waiter)).toBe(before + 1)
  expect(await vibrations(waiter)).toBe(1)
  await loadAgain()
  await loadAgain()
  expect(await chimes(waiter)).toBe(before + 1)
  expect(await vibrations(waiter)).toBe(1)
})

test('4. back to the tab: once more while unacknowledged; quiet when nothing waits', async () => {
  const before = await chimes(waiter)
  await setVisibility('hidden')
  await setVisibility('visible')
  await expect(sound(waiter)).toHaveAttribute('data-chimes', String(before + 1), { timeout: 15_000 })
  await waiter.waitForTimeout(700)
  expect(await chimes(waiter)).toBe(before + 1)

  await acknowledge()
  await setVisibility('hidden')
  const answered = waiter.waitForResponse('**/rest/v1/rpc/waiter_get_new_orders')
  await setVisibility('visible')
  await answered
  await waiter.waitForTimeout(500)
  expect(await chimes(waiter)).toBe(before + 1)
})

test('5. offline, two orders, back online: one ring for both', async () => {
  const one = await newTable()
  const two = await newTable()
  const before = await chimes(waiter)
  const buzzed = await vibrations(waiter)
  await context.setOffline(true)
  await expect(waiter.locator('.wt-banner')).toBeVisible({ timeout: 15_000 })
  await customerOrder(one)
  await customerOrder(two)
  await context.setOffline(false)
  await expect(barText(waiter)).toHaveText(`ออเดอร์ใหม่: ${one.name} · ${two.name}`, { timeout: 30_000 })
  await waiter.waitForTimeout(1_000)
  expect(await chimes(waiter)).toBe(before + 1)
  expect(await vibrations(waiter)).toBe(buzzed + 1)
  await acknowledge()
})

test('6. muted: no ring or vibration, the alert still shows; remembered on the phone', async () => {
  await button(waiter, 'ปิดเสียง').click()
  await expect(soundText(waiter)).toHaveText('ปิดเสียงอยู่')
  await expect(sound(waiter)).toHaveClass(/wn--muted/)
  const table = await newTable()
  const before = await chimes(waiter)
  const buzzed = await vibrations(waiter)
  await received(await customerOrder(table))
  await expect(barText(waiter)).toHaveText(`ออเดอร์ใหม่: ${table.name}`)
  expect(await chimes(waiter)).toBe(before)
  expect(await vibrations(waiter)).toBe(buzzed)

  await toCards()
  await expect(soundText(waiter)).toHaveText('ปิดเสียงอยู่')
  expect(await locks(waiter)).toBe(0)
  await button(waiter, 'เปิดจอค้าง').click()
  await expect.poll(() => locks(waiter)).toBe(1)
  await expect(soundText(waiter)).toHaveText('ปิดเสียงอยู่')
  await button(waiter, 'เปิดเสียง').click()
  await expect(soundText(waiter)).toHaveText('แจ้งเตือนเปิดอยู่')
  await acknowledge()
})

test('7. after a page load: "แตะเพื่อเปิดเสียงอีกครั้ง", no lock until tapped', async () => {
  await toCards()
  await expect(button(waiter, 'แตะเพื่อเปิดเสียงอีกครั้ง')).toBeVisible()
  expect(await locks(waiter)).toBe(0)
  await button(waiter, 'แตะเพื่อเปิดเสียงอีกครั้ง').click()
  await expect(soundText(waiter)).toHaveText('แจ้งเตือนเปิดอยู่')
  await expect.poll(() => locks(waiter)).toBe(1)
})

test('8. the lock refused: says to lengthen the screen timeout', async () => {
  await toCards()
  await waiter.evaluate(() => sessionStorage.setItem('refuse-lock', '1'))
  await button(waiter, 'แตะเพื่อเปิดเสียงอีกครั้ง').click()
  await expect(waiter.locator('.wn-warn')).toHaveText('เปิดจอค้างไม่ได้ ตั้งเวลาล็อกจอของเครื่องให้นานขึ้น')
  await waiter.evaluate(() => sessionStorage.removeItem('refuse-lock'))
  await waiter.locator('.wn-text').click() // any tap asks again
  await expect(waiter.locator('.wn-warn')).toHaveCount(0)
})

test('9. the other pages keep it on; the total box is not covered', async () => {
  const table = await newTable()
  const other = await newTable()
  await received(await customerOrder(table))
  await waiter.locator(`a.wt-card[data-table-id="${table.id}"]`).click()
  await expect(waiter.locator('.wt-total')).toBeVisible()
  await expect(soundText(waiter)).toHaveText('แจ้งเตือนเปิดอยู่')
  const before = await chimes(waiter)
  await received(await customerOrder(other))
  expect(await chimes(waiter)).toBe(before + 1)

  const box = async (selector: string) => (await waiter.locator(selector).boundingBox())!
  const total = await box('.wt-totalbox')
  for (const selector of ['.wn', '.wa-bar']) {
    const above = await box(selector)
    expect(above.y + above.height).toBeLessThanOrEqual(total.y)
  }
  await waiter.locator('.wt-orderbar-go--secondary').click()
  await expect(waiter.locator('a.cm-card-link').first()).toBeVisible()
  await expect(soundText(waiter)).toHaveText('แจ้งเตือนเปิดอยู่')
  await acknowledge()
})
