// The kitchen's new look in a real browser against the LOCAL stack.
// Run: npm run test:e2e (local only, not in CI).
//
//   1. white header with the cartoon, two tabs with one sliding highlight
//   2. 390 to 1920px: cards of one width, one height and one button line in
//      each row; a long order makes its own row higher only; nothing cut,
//      oldest first, no sideways scroll (screenshots: out/look-shots/kitchen)
//   3. late orders: red, shaking twice on entry and on coming back to the
//      tab, never on an update or a press; the cards do not move
//   4. an order that becomes late while watched turns red without shaking
//   5. prefers-reduced-motion: red, no movement
//
// Orders are placed as waiter1 and made older in SQL (local database only).

/// <reference lib="dom" />

import { mkdirSync } from 'node:fs'
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const SHOTS = 'out/look-shots/kitchen'
const START = 'เริ่มรับออเดอร์'
const WIDTHS = [390, 768, 1024, 1280, 1920]

type Ids = { item_id: number; variant_id: number }
type Order = { name: string; id: number }

let db: pg.Client
let waiterId: string
let context: BrowserContext
let page: Page
let noodle: Ids
let tea: Ids
let old: Order[] = []
const madeTables: number[] = []

test.describe.configure({ mode: 'serial' })

const isLocal = (u: string) => ['localhost', '127.0.0.1'].includes(new URL(u).hostname)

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

async function option(group: string, name: string) {
  const row = await oneRow<{ id: string }>(
    'select o.id from public.options o join public.option_groups g on g.id = o.group_id where g.name = $1 and o.name = $2',
    [group, name],
  )
  return { option_id: Number(row.id), quantity: 1 }
}

let count = 0

/** An order of a new table, placed `secondsAgo` seconds ago. */
async function newOrder(lines: unknown[], secondsAgo: number): Promise<Order> {
  const name = `โต๊ะ K${++count}${Date.now().toString(36).slice(-2)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  madeTables.push(Number(table.id))
  await db.query('begin')
  try {
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [waiterId])
    await db.query('set local role authenticated')
    const placed = await oneRow<{ order_id: string }>('select order_id from public.staff_place_order($1, $2::jsonb)', [
      Number(table.id),
      JSON.stringify(lines),
    ])
    await db.query('reset role')
    // The time of an order can never be changed: its guard is off for this one
    // update, inside the transaction.
    await db.query('alter table public.orders disable trigger orders_guard')
    await db.query('update public.orders set created_at = now() - make_interval(secs => $2) where id = $1', [
      placed.order_id,
      secondsAgo,
    ])
    await db.query('alter table public.orders enable trigger orders_guard')
    await db.query('commit')
    return { name, id: Number(placed.order_id) }
  } catch (e) {
    await db.query('rollback')
    throw e
  }
}

const card = (name: string): Locator => page.locator(`#kb-panel-board article[aria-label="${name}"]`)
const tab = (name: RegExp): Locator => page.getByRole('tab', { name })

/** Counts every shake that starts, by order id. */
async function countShakes(): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { shakes: Record<string, number> }
    w.shakes = {}
    document.addEventListener('animationstart', (e) => {
      const id = (e.target as HTMLElement).dataset?.orderId
      if (e.animationName === 'kb-shake' && id) w.shakes[id] = (w.shakes[id] ?? 0) + 1
    })
  })
}
const shakes = () => page.evaluate(() => (window as unknown as { shakes: Record<string, number> }).shakes)

async function enter(): Promise<void> {
  await page.goto('/kitchen')
  const start = page.getByRole('button', { name: START })
  await expect(start).toBeVisible()
  await countShakes()
  await start.click()
  await expect(page.locator('.kb-live--on')).toBeVisible({ timeout: 30_000 })
}

/** Place and size inside the layout: transforms (the shake) do not count. */
const layout = (c: Locator) =>
  c.evaluate((e: HTMLElement) => [e.offsetLeft, e.offsetTop, e.offsetWidth, e.offsetHeight])

const ring = (c: Locator) => c.evaluate((e) => getComputedStyle(e).boxShadow)

async function signIn(browser: Browser, reducedMotion?: 'reduce'): Promise<BrowserContext> {
  const made = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'th-TH', reducedMotion })
  page = await made.newPage()
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill('noodle-shop+kitchen1@example.com')
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(/\/kitchen$/)
  return made
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !password) throw new Error('Missing in .env (see .env.example)')
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  waiterId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', ['noodle-shop+waiter1@example.com'])).id
  noodle = await variant('ก๋วยเตี๋ยวไก่ตุ๋น', 'พิเศษ')
  tea = await variant('ชาไทย', 'ราคาเดียว')
  await db.query(
    `update public.orders o set kitchen_status = 'done'
       from public.bills b
      where b.id = o.bill_id and b.status <> 'cancelled' and o.kitchen_status in ('pending', 'cooking')`,
  )
  mkdirSync(SHOTS, { recursive: true })

  const noodles = {
    ...noodle,
    quantity: 2,
    options: [await option('เส้น', 'เส้นเล็ก'), await option('ผักก๋วยเตี๋ยว', 'ถั่วงอก'), await option('ผักก๋วยเตี๋ยว', 'คะน้า')],
    note: 'ไม่ใส่ผงชูรส',
  }
  const drink = { ...tea, quantity: 12, options: [] }
  const long = Array.from({ length: 7 }, (_, i) => ({ ...tea, quantity: 1, options: [], note: `แก้วที่ ${i + 1}` }))
  old = [
    await newOrder([noodles, drink], 22 * 60),
    await newOrder([noodles], 17 * 60),
    await newOrder([drink], 9 * 60),
    await newOrder([...long, noodles], 7 * 60),
    await newOrder([drink], 4 * 60),
  ]
  context = await signIn(browser)
})

test.afterAll(async () => {
  await context?.close()
  if (!db) return
  await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  await db.query(
    `update public.orders o set kitchen_status = 'done' from public.bills b
      where b.id = o.bill_id and b.table_id = any($1::bigint[]) and o.kitchen_status in ('pending', 'cooking')`,
    [madeTables],
  )
  await db.end()
})

test('1. white header with the cartoon; one highlight slides between the two tabs', async () => {
  await enter()
  await expect(card(old[0].name)).toBeVisible()
  const header = page.locator('.kb-header')
  expect(await header.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe('rgb(255, 255, 255)')
  const mascot = header.locator('img')
  await expect(mascot).toBeVisible()
  expect(await mascot.evaluate((e: HTMLImageElement) => e.complete && e.naturalWidth > 0)).toBe(true)

  await expect(page.getByRole('tab')).toHaveCount(2)
  await expect(header.getByText('รอนาน 2 ออเดอร์')).toBeVisible()
  const slider = page.locator('.kb-slider')
  const x = async (l: Locator) => Math.round((await l.boundingBox())!.x)
  for (const name of [/^เสร็จแล้ววันนี้$/, /^กำลังทำอยู่/]) {
    await tab(name).click()
    await expect(tab(name)).toHaveAttribute('aria-selected', 'true')
    await expect.poll(async () => Math.abs((await x(slider)) - (await x(tab(name))))).toBeLessThanOrEqual(1)
  }
  await expect(header.getByText('รอนาน 2 ออเดอร์')).toBeVisible()
})

test('2. one height and one button line in each row, nothing cut, at every width', async () => {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 })
    await page.waitForTimeout(300)
    // A card that shakes is tilted: measure when it stands still.
    await expect(page.locator('.kb-card--shake')).toHaveCount(0, { timeout: 5_000 })
    const seen = await page.locator('#kb-panel-board article').evaluateAll((cards) =>
      cards.map((c) => {
        const box = c.getBoundingClientRect()
        const buttons = [...c.querySelectorAll('.kb-actions button')].map((b) => b.getBoundingClientRect())
        return {
          name: c.getAttribute('aria-label'),
          top: Math.round(box.top),
          width: Math.round(box.width),
          height: Math.round(box.height),
          buttons: Math.round(buttons[0].bottom),
          low: Math.min(...buttons.map((b) => b.height)),
          cut: [...c.querySelectorAll('.kb-item, .kb-items')].some(
            (e) => e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1 || e.getBoundingClientRect().bottom > box.bottom,
          ),
          dish: Math.min(...[...c.querySelectorAll('.kb-dish-name')].map((e) => parseFloat(getComputedStyle(e).fontSize))),
          qty: getComputedStyle(c.querySelector('.kb-qty')!).backgroundColor,
        }
      }),
    )
    expect(seen.map((c) => c.name), 'oldest first').toEqual(old.map((o) => o.name))
    expect(new Set(seen.map((c) => c.width)).size, `one width at ${width}`).toBe(1)
    for (const c of seen) {
      expect(c.cut, `${c.name} at ${width}`).toBe(false)
      expect(c.low).toBeGreaterThanOrEqual(56)
      expect(c.dish).toBeGreaterThanOrEqual(20)
      expect(c.qty).toBe('rgb(1, 58, 25)')
      expect(c.height).toBeGreaterThanOrEqual(340)
    }
    const rows = [...new Set(seen.map((c) => c.top))].map((top) => seen.filter((c) => c.top === top))
    for (const row of rows) {
      expect(new Set(row.map((c) => c.height)).size, `one height in a row at ${width}`).toBe(1)
      expect(new Set(row.map((c) => c.buttons)).size, `one button line in a row at ${width}`).toBe(1)
    }
    // The order of eight dishes (the fourth) is in the second row or lower,
    // but for 1920px: the rows before it are as high as without it.
    const long = seen[3]
    if (width === 1920) expect(rows).toHaveLength(1)
    else {
      const first = rows[0].map((c) => c.name)
      expect(first).not.toContain(long.name)
      expect(rows[0][0].height, `the first row at ${width}`).toBeLessThan(long.height)
      const without = await page.locator('#kb-panel-board').evaluate((panel, name) => {
        const hidden = panel.querySelector<HTMLElement>(`article[aria-label="${name}"]`)!
        hidden.style.display = 'none'
        const height = Math.round(panel.querySelector('article')!.getBoundingClientRect().height)
        hidden.style.display = ''
        return height
      }, long.name!)
      expect(rows[0][0].height, `the first row at ${width}, with and without the long order`).toBe(without)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
    await page.screenshot({ path: `${SHOTS}/${width}-board.png`, fullPage: true })
    await tab(/^เสร็จแล้ววันนี้$/).click()
    await expect(page.locator('#kb-panel-done article').first()).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
    await page.waitForTimeout(450)
    await page.screenshot({ path: `${SHOTS}/${width}-done.png` })
    await tab(/^กำลังทำอยู่/).click()
  }
  await page.setViewportSize({ width: 1280, height: 900 })
})

test('3. late orders: red, two shakes on entry and on coming back, none on a press or an update', async () => {
  await enter()
  const [late, late2, fresh] = old.map((o) => card(o.name))
  await expect(late).toHaveClass(/kb-card--shake/)
  expect(await late.evaluate((e) => getComputedStyle(e).animationIterationCount)).toBe('2')
  const before = await layout(late)
  for (const c of [late, late2]) {
    expect(await ring(c)).toContain('rgb(142, 27, 27)')
    await expect(c.locator('.kb-wait')).toHaveCSS('color', 'rgb(142, 27, 27)')
  }
  expect(await ring(fresh)).not.toContain('rgb(142, 27, 27)')
  await expect(late).not.toHaveClass(/kb-card--shake/, { timeout: 5_000 })
  const once = { [old[0].id]: 1, [old[1].id]: 1 }
  expect(await shakes()).toEqual(once)
  expect(await layout(late)).toEqual(before)
  expect(await ring(late), 'red stays').toContain('rgb(142, 27, 27)')

  // A press, and a new order arriving.
  await late.getByRole('button', { name: 'เริ่มทำ', exact: true }).click()
  await expect(late.locator('.kb-status')).toHaveText('กำลังทำ', { timeout: 20_000 })
  const another = await newOrder([{ ...tea, quantity: 1, options: [] }], 1)
  await expect(card(another.name)).toBeVisible({ timeout: 35_000 })
  await page.waitForTimeout(800)
  expect(await shakes()).toEqual(once)
  expect(await layout(late)).toEqual(before)

  await tab(/^เสร็จแล้ววันนี้$/).click()
  await tab(/^กำลังทำอยู่/).click()
  await expect.poll(shakes).toEqual({ [old[0].id]: 2, [old[1].id]: 2 })
  // Finished and taken back: on the board again, still no new shake.
  await expect(late2).not.toHaveClass(/kb-card--shake/, { timeout: 5_000 })
  await late2.getByRole('button', { name: 'เสร็จ', exact: true }).click()
  await expect(late2).toHaveCount(0, { timeout: 20_000 })
  await page.getByRole('button', { name: 'เลิกทำ' }).click()
  await expect(late2).toBeVisible({ timeout: 20_000 })
  await page.waitForTimeout(800)
  expect(await shakes()).toEqual({ [old[0].id]: 2, [old[1].id]: 2 })
})

test('4. becoming late while watched: red without a shake', async () => {
  const soon = await newOrder([{ ...tea, quantity: 1, options: [] }], 15 * 60 - 12)
  await enter()
  await expect(card(soon.name).locator('.kb-wait')).toHaveText('รอ 14 นาที')
  await expect(card(soon.name).locator('.kb-wait')).toHaveText('รอ 15 นาที', { timeout: 50_000 })
  expect(await ring(card(soon.name))).toContain('rgb(142, 27, 27)')
  await expect(page.locator('.kb-late')).toHaveText('รอนาน 3 ออเดอร์')
  await page.waitForTimeout(800)
  expect((await shakes())[soon.id]).toBeUndefined()
})

test('5. prefers-reduced-motion: red, nothing moves', async ({ browser }) => {
  const calm = await signIn(browser, 'reduce')
  try {
    await enter()
    await expect(card(old[0].name)).toBeVisible()
    await page.waitForTimeout(800)
    expect(await shakes()).toEqual({})
    expect(await ring(card(old[0].name))).toContain('rgb(142, 27, 27)')
    const moving = await page.locator('.kb').evaluate((kb) =>
      kb.getAnimations({ subtree: true }).filter((a) => a.playState === 'running').length,
    )
    expect(moving).toBe(0)
    expect(await page.locator('.kb-slider').evaluate((e) => getComputedStyle(e).transitionProperty)).toBe('none')
  } finally {
    await calm.close()
  }
})
