// Demo P3: the demo mode in a real browser against the LOCAL Supabase stack.
// Design: docs/design/demo-mode.md. Run: npm run test:e2e (local only).
// Before: npm run db:reset && npm run dev:users
//
// How the demo mode is made here: this file starts its own Vite server whose
// VITE_SUPABASE_URL names the local stack as demo.localhost. Browsers send
// every *.localhost name to this computer, so the database is the same local
// one, but the host is neither "localhost" nor the real project: demo. The
// app has no switch for it.
//
//   1. the menu page: no bar, the "i" button opens and closes its text, no
//      sideways scroll at 320 / 360 / 390 / 430; the dish page's note is read
//      out from the start and seen once the box is touched
//   1b. the first dish: the notice on the menu for 5 seconds, above the cart
//      bar and the "added" message, once per tab; the "sent" page's line
//   2. the login page's note
//   2b. the waiter's order pages have neither the button nor the notice
//   3. the transfer sheet: a warning every time it opens, without any QR;
//      then the label touches the QR, and both are on screen together without
//      scrolling, at 390x844 and 390x664 (a phone browser with its bars); the
//      confirm step's note
//   4. a recipient that is not one of the fake numbers: no QR, an error
//      without the number, "ไปเงินสด" still works
//   5. the receipt's note
//   6. nothing was asked of any other computer
// Screenshots for review: out/demo-notices-390-*.png (out/ is not committed).

/// <reference lib="dom" />

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'
import { DEMO_TEXT as T } from '../../src/demo/texts.ts'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const MANAGER1 = 'noodle-shop+manager1@example.com'
const FAKE_MOBILE = '0000000000'
// Not on the fake list, and not a number a phone can have (made here, so it
// is not written in the file).
const NOT_FAKE = '0' + '1'.repeat(9)
const PORT = 5181
const SITE = `http://localhost:${PORT}`
const OUT = 'out'

let server: ChildProcess
let db: pg.Client
let context: BrowserContext
let page: Page
let waiterId: string
let managerId: string
const madeTables: number[] = []
const hosts = new Set<string>()

test.describe.configure({ mode: 'serial' })

const isLocal = (u: string) => ['localhost', '127.0.0.1'].includes(new URL(u).hostname)

async function oneRow<R extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<R> {
  const result = await db.query<R>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

/** A new table whose open bill is one กะเพรา หมูสับ (60 baht, SPEC.md 6). */
async function tableWithBill(): Promise<{ id: number; name: string; token: string; bill: number }> {
  const name = `โต๊ะ D${Date.now().toString(36).slice(-4)}`
  const id = Number(
    (await oneRow<{ id: string }>(`insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9800) returning id`, [name])).id,
  )
  madeTables.push(id)
  const ids = await oneRow<{ item: string; variant: string }>(
    `select i.id as item, v.id as variant from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = 'กะเพรา' and v.name = 'หมูสับ'`,
    [],
  )
  await db.query('select public.place_order($1, $2::jsonb, $3::uuid)', [
    id,
    JSON.stringify([
      { item_id: Number(ids.item), variant_id: Number(ids.variant), options: [], quantity: 1, dining: 'dine_in', note: null },
    ]),
    waiterId,
  ])
  const bill = Number((await oneRow<{ id: string }>(`select id from public.bills where table_id = $1 and status = 'open'`, [id])).id)
  const { token } = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, name, token, bill }
}

const setRecipient = (value: string) =>
  db.query(
    `insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', $1)
     on conflict (id) do update set promptpay_kind = excluded.promptpay_kind, promptpay_id = excluded.promptpay_id`,
    [value],
  )

async function openTransfer(table: { id: number }): Promise<void> {
  await page.goto(`${SITE}/waiter/table/${table.id}`)
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
  await page.locator('.wt-paybar-go').click()
  await page.getByRole('button', { name: 'โอน (พร้อมเพย์)', exact: true }).click()
}

async function boxOf(selector: string) {
  const box = await page.locator(selector).boundingBox()
  if (!box) throw new Error(`not on screen: ${selector}`)
  return box
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !password) {
    throw new Error('Missing in .env: SUPABASE_DB_URL / VITE_SUPABASE_URL / DEV_USER_PASSWORD (see .env.example)')
  }
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  const demoUrl = new URL(supabaseUrl)
  demoUrl.hostname = 'demo.localhost'

  server = spawn(process.execPath, [join('node_modules', 'vite', 'bin', 'vite.js'), '--port', String(PORT), '--strictPort'], {
    env: { ...process.env, VITE_SUPABASE_URL: demoUrl.origin },
    stdio: 'ignore',
  })
  await expect
    .poll(() => fetch(SITE).then((r) => r.ok, () => false), { timeout: 30_000 })
    .toBe(true)

  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  await setRecipient(FAKE_MOBILE)
  waiterId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [WAITER1])).id
  managerId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [MANAGER1])).id
  mkdirSync(OUT, { recursive: true })
  context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
  page = await context.newPage()
  page.on('request', (r) => {
    const url = new URL(r.url())
    if (url.protocol.startsWith('http')) hosts.add(url.hostname)
  })
  page.on('websocket', (ws) => hosts.add(new URL(ws.url()).hostname))
})

test.afterAll(async () => {
  await context?.close()
  server?.kill()
  if (!db) return
  await setRecipient(FAKE_MOBILE)
  if (madeTables.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by demo-mode', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
      [madeTables, managerId],
    )
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

const ABOUT = 'เกี่ยวกับร้านตัวอย่าง'
const aboutButton = () => page.getByRole('button', { name: ABOUT, exact: true })
const notice = () => page.locator('.demo-notice')

/** Chooses กะเพรา หมูสับ on the dish page and puts it in the cart. */
async function addKaprao(): Promise<void> {
  await page.getByRole('link', { name: /^กะเพรา/ }).first().click()
  await page.locator('.cd-row', { hasText: 'หมูสับ' }).first().click()
  await page.locator('.cd-add:not([aria-disabled])').click()
}

test('1. the menu page has the "i" button and no bar, the dish page the note', async () => {
  const table = await tableWithBill()
  await page.goto(`${SITE}/t/${table.token}`)
  await expect(page.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
  await page.waitForLoadState('networkidle')
  await expect(page.locator('.demo-bar')).toHaveCount(0)
  expect((await boxOf('.cm-header')).y).toBe(0)
  await expect(page.getByText(T.about)).toHaveCount(0)
  const button = await aboutButton().boundingBox()
  expect(Math.min(button!.width, button!.height)).toBeGreaterThanOrEqual(44)
  await page.screenshot({ path: `${OUT}/demo-notices-390-menu.png` })
  await aboutButton().click()
  await expect(aboutButton()).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('.cm-header').getByText(T.about)).toBeVisible()
  await page.screenshot({ path: `${OUT}/demo-notices-390-about.png` })
  for (const width of [320, 360, 430, 390]) {
    await page.setViewportSize({ width, height: 844 })
    const w = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth])
    expect(w[0], `sideways scroll at ${width}`).toBeLessThanOrEqual(w[1])
  }
  await aboutButton().click()
  await expect(page.getByText(T.about)).toHaveCount(0)
  // The page itself does not scroll: the category row stays where it is.
  const tabsTop = (await boxOf('.cm-tabs')).y
  await page.evaluate(() => window.scrollTo(0, 900))
  expect(await page.evaluate(() => window.scrollY)).toBe(0)
  expect((await boxOf('.cm-tabs')).y).toBe(tabsTop)

  const { id } = await oneRow<{ id: string }>(`select id from public.menu_items where name = 'กะเพรา'`, [])
  await page.goto(`${SITE}/t/${table.token}/item/${id}`)
  const note = page.getByText(T.note)
  await expect(page.locator('.cd-note')).toHaveAccessibleDescription(new RegExp(T.note))
  await expect(note).toHaveClass('cm-visually-hidden')
  await page.locator('.cd-note').click()
  await expect(note).toHaveClass('demo-note')
  await expect(note).toBeVisible()
  await page.locator('.cd-note').fill('ไม่เผ็ด')
  await page.locator('.cd-note').blur()
  await expect(note).toHaveClass('demo-note')
  await expect(page.locator('.cd-note')).toHaveAccessibleDescription(new RegExp(T.note))
})

test('1b. the first dish: one notice per tab, 5 seconds, clear of the cart bar; then the sent page', async () => {
  const table = await tableWithBill()
  await page.goto(`${SITE}/t/${table.token}`)
  await addKaprao()
  await expect(notice()).toHaveText(new RegExp(T.about))
  const shownAt = Date.now()
  await expect(page.getByRole('status').filter({ hasText: T.about })).toBeVisible()
  await expect(page.locator('.cm-toast')).toBeVisible()
  const [box, toast, bar] = [await boxOf('.demo-notice'), await boxOf('.cm-toast'), await boxOf('.cm-cartbar')]
  expect(box.y + box.height, 'above the "added" message').toBeLessThanOrEqual(toast.y)
  expect(box.y + box.height, 'above the cart bar').toBeLessThan(bar.y)
  await page.screenshot({ path: `${OUT}/demo-notices-390-first-dish.png` })
  await expect(notice()).toHaveCount(0)
  const stayed = Date.now() - shownAt
  expect(stayed).toBeGreaterThan(4_000)
  expect(stayed).toBeLessThan(6_500)

  // Once per tab: not for the next dish, not after a reload with an empty cart.
  await addKaprao()
  await expect(page.locator('.cm-toast')).toBeVisible()
  await expect(notice()).toHaveCount(0)
  await page.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await page.locator('.cc-send').click()
  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
  await expect(page.getByText(T.sent)).toBeVisible()
  await page.screenshot({ path: `${OUT}/demo-notices-390-sent.png` })
  await page.goto(`${SITE}/t/${table.token}`)
  await addKaprao()
  await expect(page.locator('.cm-toast')).toBeVisible()
  await expect(notice()).toHaveCount(0)

  // A new tab shows it again, and its button closes it.
  const first = page
  page = await context.newPage()
  try {
    await page.goto(`${SITE}/t/${(await tableWithBill()).token}`)
    await addKaprao()
    await notice().getByRole('button', { name: 'ปิด' }).click()
    await expect(notice()).toHaveCount(0)
  } finally {
    await page.close()
    page = first
  }
})

test('2. the login page says where an account comes from', async () => {
  await page.goto(`${SITE}/login`)
  await expect(page.getByText(T.login)).toBeVisible()
  await expect(page.locator('.demo-bar')).toHaveCount(0)
  await page.screenshot({ path: `${OUT}/demo-notices-390-login.png` })
  await page.getByLabel('อีเมล').fill(WAITER1)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(/\/waiter$/)
  await expect(page.locator('.demo-bar')).toHaveCount(0)
})

test('2b. the waiter orders with the same menu, without the button and the notice', async () => {
  const table = await tableWithBill()
  await page.evaluate(() => sessionStorage.clear())
  await page.goto(`${SITE}/waiter/table/${table.id}/order`)
  await expect(page.getByRole('heading', { name: 'สั่งอาหาร' })).toBeVisible()
  await expect(aboutButton()).toHaveCount(0)
  await addKaprao()
  await expect(page.locator('.cm-toast')).toBeVisible()
  await expect(page.getByText(T.about)).toHaveCount(0)
})

test('3. the transfer sheet: the label touches the QR and is seen with it, without scrolling', async () => {
  const table = await tableWithBill()
  for (const height of [664, 844]) {
    await page.setViewportSize({ width: 390, height })
    await openTransfer(table)
    await expect(page.getByRole('heading', { name: T.warnTitle })).toBeVisible()
    await expect(page.getByText(T.warnText)).toBeVisible()
    await expect(page.locator('.wt-qr')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'ได้รับเงินแล้ว' })).toHaveCount(0)
    if (height === 664) {
      // Cancel closes the sheet; the next opening warns again.
      await page.screenshot({ path: `${OUT}/demo-notices-390-warning.png` })
      await page.locator('.wt-transfer').getByRole('button', { name: T.warnCancel, exact: true }).click()
      await expect(page.locator('.wt-transfer')).toHaveCount(0)
      await openTransfer(table)
      await expect(page.locator('.wt-qr')).toHaveCount(0)
    }
    await page.getByRole('button', { name: T.warnAccept, exact: true }).click()
    await expect(page.locator('.wt-qr')).toBeVisible()
    await page.waitForTimeout(250)
    const label = await boxOf('.demo-qr-label')
    const qr = await boxOf('.wt-qr')
    const sheet = await boxOf('.wt-transfer')
    expect(await page.locator('.demo-qr-label').textContent()).toBe(T.qr)
    expect(Math.abs(label.y + label.height - qr.y), `gap at height ${height}`).toBeLessThanOrEqual(1)
    expect(label.y, `label top at height ${height}`).toBeGreaterThanOrEqual(Math.max(0, sheet.y))
    expect(qr.y + qr.height, `QR bottom at height ${height}`).toBeLessThanOrEqual(height)
    expect(qr.width).toBeCloseTo(240, 0)
    // really painted there: not under another layer
    for (const [selector, b] of [['.demo-qr-label', label], ['.wt-qr', qr]] as const) {
      const onTop = await page.evaluate(
        ([s, x, y]) => document.elementFromPoint(x as number, y as number)?.closest(s as string) !== null,
        [selector, b.x + b.width / 2, b.y + b.height / 2],
      )
      expect(onTop, `${selector} on top at height ${height}`).toBe(true)
    }
  }
  await page.screenshot({ path: `${OUT}/demo-notices-390-transfer.png` })
  await page.getByRole('button', { name: 'ได้รับเงินแล้ว', exact: true }).click()
  await expect(page.locator('.wt-transfer-confirm')).toContainText(T.confirm)
})

test('4. a recipient that is not a fake number: no QR, and the number is nowhere', async () => {
  const table = await tableWithBill()
  await setRecipient(NOT_FAKE)
  try {
    await openTransfer(table)
    await expect(page.locator('.wt-transfer-blocked')).toHaveText(T.noFakeNumber)
    await expect(page.getByText(T.warnTitle)).toHaveCount(0)
    await expect(page.locator('.wt-qr')).toHaveCount(0)
    const html = await page.content()
    expect(html).not.toContain(NOT_FAKE)
    expect(html).not.toContain(NOT_FAKE.slice(1))
    await page.getByRole('button', { name: 'ไปเงินสด' }).click()
    await expect(page.locator('.wt-cash')).toBeVisible()
  } finally {
    await setRecipient(FAKE_MOBILE)
  }
})

test('5. the receipt says it is a sample', async () => {
  const table = await tableWithBill()
  const paid = await oneRow<{ payment_id: string }>(`select payment_id from public.record_payment($1, 'cash', 100, $2::uuid, 60)`, [
    table.bill,
    waiterId,
  ])
  const { token } = await oneRow<{ token: string }>('select token from public.receipt_tokens where payment_id = $1', [paid.payment_id])
  await page.goto(`${SITE}/r/${token}`)
  await expect(page.locator('.rc-total')).toHaveText('ยอดรวม 60 บาท')
  await expect(page.locator('.rc-card')).toContainText(T.receipt)
  await page.screenshot({ path: `${OUT}/demo-notices-390-receipt.png` })
})

test('6. only this computer was asked for anything', () => {
  expect([...hosts].sort()).toEqual(['demo.localhost', 'localhost'])
})
