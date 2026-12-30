// T7.6 (part 4b): taking a transfer (PromptPay QR) on the waiter's table page,
// in real browsers against the LOCAL Supabase stack. Design:
// docs/design/waiter-ui.md 13.4-13.7. Run: npm run test:e2e (local only).
// Before: npm run db:reset && npm run dev:users
//
// The shop's recipient is the seed's FAKE mobile 0000000000 (supabase/seed.sql).
// Only fake numbers appear here.
//
//   1. "เก็บเงิน" -> the method step -> "โอน (พร้อมเพย์)" -> the amount and a QR
//      that decodes to exactly the payload of (fake mobile, 205); two steps:
//      "ได้รับเงินแล้ว" -> the confirm box (the QR hidden, the confirm button
//      elsewhere) -> "ยังไม่ได้รับ กลับไปที่ QR" -> back; then received ->
//      the bill page: no change, no "ทอน"
//   2. privacy: no recipient, payload, 0066 form or AID in the DOM (text or
//      any attribute), the URL, localStorage / sessionStorage or the console
//   3. the total changes after the QR (a round added) -> confirm ->
//      bill_total_changed: the QR hidden at once, "QR ที่แสดง 205" and
//      "ยอดตอนนี้ 230", no confirm in that box, "แสดง QR ยอดใหม่ 230 บาท"
//      -> a QR of 230 -> received 230
//   4. a 0-baht bill -> transfer_amount_zero -> "ไปเงินสด" -> the cash sheet
//   5. no shop_settings row (removed by the owner connection, put back in
//      finally) -> promptpay_not_configured, nothing drawn
//   6. a bill over 99,999 -> transfer_amount_too_large
//   7. the preview cannot load -> "สร้าง QR ไม่ได้ …" -> "ลองใหม่" -> QR
//   8. the transfer sheet's code cannot load (lazy chunk) -> the same text ->
//      "ลองใหม่" -> QR; while it loads: "กำลังสร้าง QR…" and no number
//   9. the confirm's answer is lost after it reached the database -> unsure
//      -> "ตรวจสอบ" -> the paid bill page, no change
//  10. lost before it reached the database -> unsure -> "ตรวจสอบ" ->
//      "ยังไม่ได้รับเงิน" with a new QR -> received -> one payment
//  11. the bill is cancelled while unsure -> "ตรวจสอบ" -> the cancelled text
//  12. the manager opens the same bill and receives it first -> the waiter's
//      confirm is unsure -> "ตรวจสอบ" -> the orange box with the transfer
//      text, no change; the manager's own page: the green bar
//  13. offline with the QR on screen -> "ได้รับเงินแล้ว" disabled with the
//      text; online again -> enabled
//  14. 390px: no sideways scroll; buttons at least 48px, the method buttons
//      64px; one 1280px screenshot
// Money values are literals from SPEC.md 6 (never computed here):
//   กะเพรา หมูสับ 60, ชาไทย 25; 3 กะเพรา + ชาไทย = 205; + ชาไทย = 230;
//   34 lines of 50 กะเพรา = 102000 (over 99,999).
// Screenshots for review: out/t76-*.png (out/ is not committed).

/// <reference lib="dom" />

import { mkdirSync } from 'node:fs'
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import jsQRImport from 'jsqr'
import pg from 'pg'
import { loadEnv } from 'vite'
import { promptPayPayload } from '../../src/lib/promptpay.ts'

// jsqr is CommonJS: under node16 resolution its default import is the module
// object; take the function from it (the same function either way).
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
const OUT = 'out'
const PREVIEW_RPC = '**/rest/v1/rpc/waiter_preview_transfer'
const CONFIRM_RPC = '**/rest/v1/rpc/waiter_confirm_transfer'
const FAKE_MOBILE = '0000000000'
const AID = 'A000000677010111'

type Ids = { item_id: number; variant_id: number }
type Table = { id: number; name: string }
type Payment = { method: string; amount_due: number; cash_received: number | null; change_given: number | null; received_by_name: string }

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

async function newTable(): Promise<Table> {
  const name = `โต๊ะ T${Date.now().toString(36).slice(-4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9600) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  return { id, name }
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

async function billOf(table: Table): Promise<number> {
  return Number((await oneRow<{ id: string }>(`select id from public.bills where table_id = $1 and status = 'open'`, [table.id])).id)
}

/** A table with 3 กะเพรา หมูสับ + ชาไทย = 205. */
async function table205(): Promise<{ table: Table; bill: number }> {
  const table = await newTable()
  await staffOrder(table, [line(kaprao, 3), line(tea)])
  return { table, bill: await billOf(table) }
}

async function payments(bill: number): Promise<Payment[]> {
  const r = await db.query<Payment>(
    `select method, amount_due, cash_received, change_given, received_by_name
       from public.payments where bill_id = $1 and voided_at is null order by id`,
    [bill],
  )
  return r.rows
}

async function billStatus(bill: number): Promise<string> {
  return (await oneRow<{ status: string }>('select status from public.bills where id = $1', [bill])).status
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

async function openTable(page: Page, table: Table): Promise<void> {
  await page.goto(`/waiter/table/${table.id}`)
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('.wt-total')).toBeVisible()
}

function payButton(page: Page): Locator {
  return page.locator('.wt-paybar-go')
}
function dialog(page: Page): Locator {
  return page.getByRole('dialog')
}
function transfer(page: Page): Locator {
  return page.locator('.wt-transfer')
}
function qr(page: Page): Locator {
  return page.locator('.wt-transfer .wt-qr')
}
function receivedButton(page: Page): Locator {
  return transfer(page).getByRole('button', { name: 'ได้รับเงินแล้ว', exact: true })
}

/** "เก็บเงิน" -> the method step -> "โอน (พร้อมเพย์)". */
async function openTransfer(page: Page, table: Table, total: number): Promise<void> {
  await expect(payButton(page)).toHaveText(`เก็บเงิน ${total} บาท`)
  await expect(payButton(page)).toBeEnabled()
  await payButton(page).click()
  await expect(dialog(page).getByRole('heading')).toHaveText(`เลือกวิธีรับเงิน · ${table.name}`)
  await dialog(page).getByRole('button', { name: 'โอน (พร้อมเพย์)', exact: true }).click()
  await expect(transfer(page).getByRole('heading')).toHaveText(`รับโอน (พร้อมเพย์) · ${table.name}`)
}

/** Waits for the QR of `amount` and returns the text it decodes to. */
async function qrText(page: Page, amount: number): Promise<string | null> {
  await expect(qr(page)).toBeVisible()
  await expect(qr(page)).toHaveAttribute('aria-label', `QR พร้อมเพย์ ${amount} บาท`)
  const svg = await qr(page).evaluate((el) => el.outerHTML)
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

function payloadFor(amount: number): string {
  const r = promptPayPayload({ kind: 'mobile', value: FAKE_MOBILE }, amount)
  if (!r.ok) throw new Error('test data')
  return r.payload
}

/** Everything a page shows or keeps that could carry the number: DOM (text and attributes), URL, storage. */
async function exposed(page: Page): Promise<string> {
  return page.evaluate(() => {
    const parts: string[] = [document.documentElement.outerHTML, location.href]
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

function expectNoNumber(text: string, amount: number): void {
  expect(text).not.toContain(FAKE_MOBILE)
  expect(text).not.toContain('0066000000000')
  expect(text).not.toContain(AID)
  expect(text).not.toContain(payloadFor(amount))
}

async function shot(page: Page, name: string, width = 390): Promise<void> {
  if (width !== 390) await page.setViewportSize({ width, height: 900 })
  await page.waitForTimeout(250)
  await page.screenshot({ path: `${OUT}/${name}` })
  if (width !== 390) await page.setViewportSize({ width: 390, height: 844 })
}

async function noSideScroll(page: Page): Promise<void> {
  const w = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
  expect(w.scroll).toBeLessThanOrEqual(w.client)
}

async function heightOf(l: Locator): Promise<number> {
  const box = await l.boundingBox()
  if (!box) throw new Error('not on screen')
  return box.height
}

async function removeShopSettings(): Promise<{ kind: string; id: string } | null> {
  const r = await db.query<{ kind: string; id: string }>(
    'select promptpay_kind as kind, promptpay_id as id from public.shop_settings',
  )
  await db.query('delete from public.shop_settings')
  return r.rows[0] ?? null
}

async function putShopSettings(row: { kind: string; id: string } | null): Promise<void> {
  const v = row ?? { kind: 'mobile', id: FAKE_MOBILE }
  await db.query(
    `insert into public.shop_settings (promptpay_kind, promptpay_id) values ($1, $2)
     on conflict (id) do update set promptpay_kind = excluded.promptpay_kind, promptpay_id = excluded.promptpay_id`,
    [v.kind, v.id],
  )
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !password) {
    throw new Error('Missing in .env: SUPABASE_DB_URL / VITE_SUPABASE_URL / DEV_USER_PASSWORD (see .env.example)')
  }
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  // The local seed's fake recipient (a previous run may have stopped half way).
  await putShopSettings({ kind: 'mobile', id: FAKE_MOBILE })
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
  await putShopSettings({ kind: 'mobile', id: FAKE_MOBILE })
  if (madeTables.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by waiter-transfer', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
      [madeTables, managerId],
    )
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. the method step, a QR that decodes to the payload, two steps, received: no change on the bill page', async () => {
  const { table, bill } = await table205()
  await openTable(waiter, table)
  await payButton(waiter).click()
  const method = dialog(waiter)
  await expect(method).toHaveAttribute('aria-modal', 'true')
  await expect(method.getByRole('heading')).toHaveText(`เลือกวิธีรับเงิน · ${table.name}`)
  await expect(method.getByRole('button', { name: 'เงินสด', exact: true })).toBeVisible()
  await expect(method.getByRole('button', { name: 'โอน (พร้อมเพย์)', exact: true })).toBeVisible()
  await shot(waiter, 't76-390-method.png')
  // Esc closes it and gives the focus back to the pay button
  await waiter.keyboard.press('Escape')
  await expect(dialog(waiter)).toHaveCount(0)
  await expect(payButton(waiter)).toBeFocused()

  await openTransfer(waiter, table, 205)
  await expect(transfer(waiter).locator('.wt-transfer-amount')).toHaveText('205 บาท')
  expect(await qrText(waiter, 205)).toBe(payloadFor(205))
  await expect(transfer(waiter).locator('.wt-transfer-hint')).toHaveText('ให้ลูกค้าสแกนด้วยแอปธนาคาร')
  await expect(transfer(waiter).locator('.wt-transfer-warn')).toHaveText(
    'ก่อนกด ดูแจ้งเตือนเงินเข้าในแอปธนาคารของร้าน ยอดต้องตรง 205 บาท อย่าดูจากสลิปของลูกค้า',
  )
  await expect(receivedButton(waiter)).toBeEnabled()
  await shot(waiter, 't76-390-qr.png')
  const firstButton = await receivedButton(waiter).boundingBox()

  // step 2: the confirm box replaces the QR; its confirm button is not where the first one was
  await receivedButton(waiter).click()
  const box = transfer(waiter).locator('.wt-transfer-confirm')
  await expect(box.locator('.wt-transfer-confirm-title')).toHaveText('ยืนยันว่าได้รับเงินโอนแล้ว')
  await expect(box.locator('.wt-transfer-confirm-note')).toHaveText(
    'เห็นแจ้งเตือนเงินเข้า 205 บาท ในแอปธนาคารของร้านแล้ว กดผิดต้องให้ผู้จัดการแก้',
  )
  await expect(qr(waiter)).toHaveCount(0)
  const confirm = box.getByRole('button', { name: 'ยืนยันได้รับ 205 บาท', exact: true })
  const notYet = box.getByRole('button', { name: 'ยังไม่ได้รับ กลับไปที่ QR', exact: true })
  await expect(confirm).toBeEnabled()
  const confirmBox = await confirm.boundingBox()
  expect(firstButton && confirmBox).toBeTruthy()
  // a double press on the first button's place cannot hit the confirm button
  const overlaps =
    confirmBox!.x < firstButton!.x + firstButton!.width &&
    firstButton!.x < confirmBox!.x + confirmBox!.width &&
    confirmBox!.y < firstButton!.y + firstButton!.height &&
    firstButton!.y < confirmBox!.y + confirmBox!.height
  expect(overlaps).toBe(false)
  await shot(waiter, 't76-390-confirm.png')

  await notYet.click()
  expect(await qrText(waiter, 205)).toBe(payloadFor(205))
  expect(await payments(bill)).toEqual([])

  await receivedButton(waiter).click()
  await transfer(waiter).getByRole('button', { name: 'ยืนยันได้รับ 205 บาท', exact: true }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(waiter.locator('.wt-paid-bar')).toHaveText('รับเงินแล้ว')
  await expect(waiter.locator('.wt-tag--bill-paid')).toHaveText('ชำระแล้ว')
  await expect(waiter.locator('.wt-bill-amount')).toHaveText('โอน 205 บาท')
  await expect(waiter.locator('.wt-change')).toHaveCount(0)
  expect(await waiter.locator('main').innerText()).not.toContain('ทอน')
  await shot(waiter, 't76-390-bill-paid-transfer.png')
  expect(await payments(bill)).toEqual([
    { method: 'transfer', amount_due: 205, cash_received: null, change_given: null, received_by_name: 'เด็กเสิร์ฟ 1' },
  ])
  expect(await billStatus(bill)).toBe('paid')
})

test('2. privacy: no recipient, payload, 0066 form or AID in the DOM, URL, storage or console', async () => {
  const { table } = await table205()
  await openTable(waiter, table)
  await openTransfer(waiter, table, 205)
  expect(await qrText(waiter, 205)).toBe(payloadFor(205))
  expectNoNumber(await exposed(waiter), 205)
  await receivedButton(waiter).click()
  await expect(transfer(waiter).locator('.wt-transfer-confirm')).toBeVisible()
  expectNoNumber(await exposed(waiter), 205)
  await transfer(waiter).getByRole('button', { name: 'ยังไม่ได้รับ กลับไปที่ QR', exact: true }).click()
  await expect(qr(waiter)).toBeVisible()
  // closing the sheet removes the QR
  await waiter.keyboard.press('Escape')
  await expect(transfer(waiter)).toHaveCount(0)
  await expect(waiter.locator('.wt-qr')).toHaveCount(0)
  expectNoNumber(await exposed(waiter), 205)
  for (const l of consoleLines) expectNoNumber(l, 205)
})

test('3. the total changes after the QR: bill_total_changed hides the QR, shows both amounts, no confirm there, then a new QR', async () => {
  const { table, bill } = await table205()
  await openTable(waiter, table)
  await openTransfer(waiter, table, 205)
  expect(await qrText(waiter, 205)).toBe(payloadFor(205))
  await staffOrder(table, [line(tea)]) // 205 + 25 = 230 in the database
  await receivedButton(waiter).click()
  await transfer(waiter).getByRole('button', { name: 'ยืนยันได้รับ 205 บาท', exact: true }).click()

  const changed = transfer(waiter).locator('.wt-transfer-changed')
  await expect(changed).toHaveAttribute('role', 'alert')
  await expect(changed.locator('.wt-transfer-changed-title')).toHaveText('ยอดบิลเปลี่ยน ห้ามปิดบิลด้วยยอดเดิม')
  await expect(changed.locator('.wt-transfer-shown')).toHaveText('QR ที่แสดง 205 บาท')
  await expect(changed.locator('.wt-transfer-now')).toHaveText('ยอดตอนนี้ 230 บาท (มีรายการเพิ่มหรือยกเลิก)')
  await expect(changed.locator('.wt-transfer-changed-hint')).toHaveText(
    'ถ้าลูกค้าโอนยอดเดิมไปแล้ว ให้รับส่วนที่ยังขาด แล้วตรวจว่าได้ครบยอดตอนนี้ก่อนกดยืนยัน',
  )
  await expect(waiter.locator('.wt-qr')).toHaveCount(0)
  await expect(transfer(waiter).getByRole('button', { name: /ยืนยัน|ได้รับเงินแล้ว/ })).toHaveCount(0)
  expect(await changed.innerText()).not.toMatch(/\b25 บาท/) // no difference shown
  expect(await payments(bill)).toEqual([])
  expect(await billStatus(bill)).toBe('open')
  await shot(waiter, 't76-390-total-changed.png')

  await changed.getByRole('button', { name: 'แสดง QR ยอดใหม่ 230 บาท', exact: true }).click()
  await expect(transfer(waiter).locator('.wt-transfer-amount')).toHaveText('230 บาท')
  expect(await qrText(waiter, 230)).toBe(payloadFor(230))
  await receivedButton(waiter).click()
  await transfer(waiter).getByRole('button', { name: 'ยืนยันได้รับ 230 บาท', exact: true }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  expect(await payments(bill)).toMatchObject([{ method: 'transfer', amount_due: 230 }])
})

test('4. a 0-baht bill: transfer_amount_zero -> "ไปเงินสด" opens the cash sheet', async () => {
  const table = await newTable()
  const order = await staffOrder(table, [line(tea)])
  await asStaff(waiterId, `select public.staff_cancel_order($1, 'e2e: ลูกค้าไม่เอา')`, [order])
  await openTable(waiter, table)
  await openTransfer(waiter, table, 0)
  const blocked = transfer(waiter).locator('.wt-transfer-blocked')
  await expect(blocked).toHaveText('ยอดบิลเป็น 0 บาท รับเป็นเงินสด')
  await expect(waiter.locator('.wt-qr')).toHaveCount(0)
  await transfer(waiter).getByRole('button', { name: 'ไปเงินสด', exact: true }).click()
  await expect(dialog(waiter).getByRole('heading')).toHaveText(`เก็บเงินสด · ${table.name}`)
  await expect(transfer(waiter)).toHaveCount(0)
})

test('5. no shop_settings row: promptpay_not_configured, nothing drawn (the row is put back)', async () => {
  const { table, bill } = await table205()
  const saved = await removeShopSettings()
  try {
    await openTable(waiter, table)
    await openTransfer(waiter, table, 205)
    await expect(transfer(waiter).locator('.wt-transfer-blocked')).toHaveText(
      'ยังไม่ได้ตั้งเลขพร้อมเพย์ของร้าน รับเป็นเงินสด หรือแจ้งผู้จัดการ',
    )
    await expect(waiter.locator('.wt-qr')).toHaveCount(0)
    await expect(transfer(waiter).getByRole('button', { name: 'ไปเงินสด', exact: true })).toBeVisible()
    await expect(transfer(waiter).getByRole('button', { name: 'ได้รับเงินแล้ว', exact: true })).toHaveCount(0)
    await shot(waiter, 't76-390-not-configured.png')
  } finally {
    await putShopSettings(saved)
  }
  expect(await payments(bill)).toEqual([])
})

test('6. a bill over 99,999 baht: transfer_amount_too_large, nothing drawn', async () => {
  const table = await newTable()
  await staffOrder(table, Array.from({ length: 34 }, () => line(kaprao, 50))) // 34 x 50 x 60 = 102000
  await openTable(waiter, table)
  await openTransfer(waiter, table, 102000)
  await expect(transfer(waiter).locator('.wt-transfer-blocked')).toHaveText('ยอดเกิน 99,999 บาท สร้าง QR ไม่ได้ รับเป็นเงินสด')
  await expect(waiter.locator('.wt-qr')).toHaveCount(0)
  await expect(transfer(waiter).getByRole('button', { name: 'ไปเงินสด', exact: true })).toBeVisible()
})

test('7. the preview cannot load -> "สร้าง QR ไม่ได้ …" -> "ลองใหม่" -> the QR', async () => {
  const { table } = await table205()
  await openTable(waiter, table)
  await waiter.route(PREVIEW_RPC, (route) => route.abort())
  await openTransfer(waiter, table, 205)
  await expect(transfer(waiter).locator('.wt-transfer-failed')).toContainText('สร้าง QR ไม่ได้ ตรวจสอบอินเทอร์เน็ตแล้วกดลองใหม่')
  await expect(waiter.locator('.wt-qr')).toHaveCount(0)
  await waiter.unroute(PREVIEW_RPC)
  await transfer(waiter).getByRole('button', { name: 'ลองใหม่', exact: true }).click()
  expect(await qrText(waiter, 205)).toBe(payloadFor(205))
})

test('8. the transfer code cannot load (lazy chunk) -> the same text -> "ลองใหม่" -> the QR; while loading, no number', async ({ browser }) => {
  const { table } = await table205()
  const ctx = await newPhone(browser)
  try {
    const page = await ctx.newPage()
    await logIn(page, WAITER1, /\/waiter$/)
    await openTable(page, table)
    // the sheet's own module (dev server); held, then refused
    let release: () => void = () => {}
    const held = new Promise<void>((r) => (release = r))
    await page.route('**/src/waiter/TransferSheet.tsx*', async (route) => {
      await held
      await route.abort()
    })
    await openTransfer(page, table, 205)
    await expect(transfer(page).locator('.wt-transfer-loading')).toHaveText('กำลังสร้าง QR…')
    expectNoNumber(await exposed(page), 205)
    release()
    await expect(transfer(page).locator('.wt-transfer-failed')).toContainText('สร้าง QR ไม่ได้ ตรวจสอบอินเทอร์เน็ตแล้วกดลองใหม่')
    await page.unroute('**/src/waiter/TransferSheet.tsx*')
    await transfer(page).getByRole('button', { name: 'ลองใหม่', exact: true }).click()
    expect(await qrText(page, 205)).toBe(payloadFor(205))
  } finally {
    await ctx.close()
  }
})

test('9. the answer is lost after it reached the database -> unsure -> "ตรวจสอบ" -> the paid bill page, no change', async () => {
  const { table, bill } = await table205()
  await openTable(waiter, table)
  await openTransfer(waiter, table, 205)
  await expect(qr(waiter)).toBeVisible()
  await waiter.route(CONFIRM_RPC, async (route) => {
    await route.fetch()
    await route.abort()
  })
  await receivedButton(waiter).click()
  await transfer(waiter).getByRole('button', { name: 'ยืนยันได้รับ 205 บาท', exact: true }).click()
  const unsure = transfer(waiter).locator('.wt-unsure')
  await expect(unsure).toContainText('ไม่แน่ใจว่าบันทึกรับเงินสำเร็จหรือไม่')
  await expect(unsure).toContainText('กด "ตรวจสอบ" ก่อน อย่ากดรับซ้ำ')
  await expect(waiter.locator('.wt-qr')).toHaveCount(0)
  await expect(transfer(waiter).getByRole('button', { name: /ยืนยัน|ได้รับเงินแล้ว/ })).toHaveCount(0)
  await waiter.unroute(CONFIRM_RPC)
  expect(await payments(bill)).toHaveLength(1)

  await transfer(waiter).getByRole('button', { name: 'ตรวจสอบ', exact: true }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(waiter.locator('.wt-paid-bar')).toHaveText('รับเงินแล้ว (คำตอบหายระหว่างส่ง แต่บันทึกสำเร็จ)')
  await expect(waiter.locator('.wt-change')).toHaveCount(0)
  expect(await payments(bill)).toHaveLength(1)
})

test('10. lost before it reached the database -> unsure -> "ตรวจสอบ" -> not received, a new QR -> received once', async () => {
  const { table, bill } = await table205()
  await openTable(waiter, table)
  await openTransfer(waiter, table, 205)
  await expect(qr(waiter)).toBeVisible()
  await waiter.route(CONFIRM_RPC, (route) => route.abort())
  await receivedButton(waiter).click()
  await transfer(waiter).getByRole('button', { name: 'ยืนยันได้รับ 205 บาท', exact: true }).click()
  await expect(transfer(waiter).locator('.wt-unsure')).toContainText('ไม่แน่ใจว่าบันทึกรับเงินสำเร็จหรือไม่')
  await waiter.unroute(CONFIRM_RPC)
  expect(await payments(bill)).toEqual([])

  await transfer(waiter).getByRole('button', { name: 'ตรวจสอบ', exact: true }).click()
  await expect(transfer(waiter).locator('.wt-transfer-notice')).toHaveText('ยังไม่ได้รับเงิน กดยืนยันได้อีกครั้ง')
  expect(await qrText(waiter, 205)).toBe(payloadFor(205))
  await receivedButton(waiter).click()
  await transfer(waiter).getByRole('button', { name: 'ยืนยันได้รับ 205 บาท', exact: true }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(waiter.locator('.wt-paid-bar')).toHaveText('รับเงินแล้ว')
  expect(await payments(bill)).toMatchObject([{ method: 'transfer', amount_due: 205 }])
})

test('11. the bill is cancelled while unsure -> "ตรวจสอบ" -> "บิลนี้ถูกยกเลิกแล้ว …"', async () => {
  const { table, bill } = await table205()
  await openTable(waiter, table)
  await openTransfer(waiter, table, 205)
  await expect(qr(waiter)).toBeVisible()
  await waiter.route(CONFIRM_RPC, (route) => route.abort())
  await receivedButton(waiter).click()
  await transfer(waiter).getByRole('button', { name: 'ยืนยันได้รับ 205 บาท', exact: true }).click()
  await expect(transfer(waiter).locator('.wt-unsure')).toBeVisible()
  await waiter.unroute(CONFIRM_RPC)
  await db.query(`select public.cancel_bill($1, 'e2e: ลูกค้าไม่มา', $2::uuid)`, [bill, managerId])

  await transfer(waiter).getByRole('button', { name: 'ตรวจสอบ', exact: true }).click()
  await expect(transfer(waiter).locator('.wt-transfer-blocked')).toHaveText(
    'บิลนี้ถูกยกเลิกแล้ว ไม่ต้องรับเงิน ถ้าลูกค้าโอนมาแล้ว แจ้งผู้จัดการ',
  )
  await expect(waiter.locator('.wt-qr')).toHaveCount(0)
  expect(await payments(bill)).toEqual([])
})

test('12. the manager opens the same bill and receives first -> the waiter is unsure -> the orange box, transfer text, no change', async () => {
  const { table, bill } = await table205()
  await openTable(waiter, table)
  await openTable(manager, table)
  await openTransfer(waiter, table, 205)
  await openTransfer(manager, table, 205)
  expect(await qrText(manager, 205)).toBe(payloadFor(205))
  expect(await qrText(waiter, 205)).toBe(payloadFor(205))

  await receivedButton(manager).click()
  await transfer(manager).getByRole('button', { name: 'ยืนยันได้รับ 205 บาท', exact: true }).click()
  await expect(manager).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  await expect(manager.locator('.wt-paid-bar')).toHaveText('รับเงินแล้ว')
  await expect(manager.locator('.wt-change')).toHaveCount(0)

  await receivedButton(waiter).click()
  await transfer(waiter).getByRole('button', { name: 'ยืนยันได้รับ 205 บาท', exact: true }).click()
  await expect(transfer(waiter).locator('.wt-unsure')).toBeVisible()
  await transfer(waiter).getByRole('button', { name: 'ตรวจสอบ', exact: true }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/bill/${bill}$`))
  const other = waiter.locator('.wt-paid-other')
  await expect(other).toHaveText(/^ผู้จัดการ 1 รับเงินโต๊ะนี้ไปแล้ว · \d\d:\d\d ไม่ต้องรับเงินซ้ำ ถ้าลูกค้าโอนซ้ำ แจ้งผู้จัดการ$/)
  await expect(waiter.locator('.wt-paid-bar')).toHaveCount(0)
  await expect(waiter.locator('.wt-change')).toHaveCount(0)
  expect(await waiter.locator('main').innerText()).not.toContain('ทอน')
  await shot(waiter, 't76-390-paid-by-other-transfer.png')
  expect(await payments(bill)).toMatchObject([{ method: 'transfer', received_by_name: 'ผู้จัดการ 1' }])
})

test('13. offline with the QR on screen: "ได้รับเงินแล้ว" is disabled with the text; online again: enabled', async () => {
  const { table, bill } = await table205()
  await openTable(waiter, table)
  await openTransfer(waiter, table, 205)
  await expect(qr(waiter)).toBeVisible()
  await expect(receivedButton(waiter)).toBeEnabled()
  await waiterContext.setOffline(true)
  try {
    await expect(receivedButton(waiter)).toBeDisabled({ timeout: 30_000 })
    await expect(transfer(waiter).locator('.wt-transfer-dropped')).toHaveText('เชื่อมต่อหลุด บันทึกรับเงินไม่ได้ตอนนี้')
    await expect(qr(waiter)).toBeVisible() // the customer can still pay
  } finally {
    await waiterContext.setOffline(false)
  }
  await expect(receivedButton(waiter)).toBeEnabled({ timeout: 30_000 })
  await expect(transfer(waiter).locator('.wt-transfer-dropped')).toHaveCount(0)
  expect(await payments(bill)).toEqual([])
})

test('14. 390px: no sideways scroll, buttons at least 48px (method 64px); 1280px screenshot', async () => {
  const { table } = await table205()
  await openTable(waiter, table)
  await payButton(waiter).click()
  for (const name of ['เงินสด', 'โอน (พร้อมเพย์)']) {
    expect(await heightOf(dialog(waiter).getByRole('button', { name, exact: true }))).toBeGreaterThanOrEqual(64)
  }
  await noSideScroll(waiter)
  await dialog(waiter).getByRole('button', { name: 'โอน (พร้อมเพย์)', exact: true }).click()
  await expect(qr(waiter)).toBeVisible()
  const qrBox = await qr(waiter).boundingBox()
  expect(qrBox!.width).toBeLessThanOrEqual(240)
  expect(Math.abs(qrBox!.width - qrBox!.height)).toBeLessThan(1)
  await noSideScroll(waiter)
  for (const b of await transfer(waiter).getByRole('button').all()) expect(await heightOf(b)).toBeGreaterThanOrEqual(48)
  await receivedButton(waiter).click()
  await noSideScroll(waiter)
  for (const b of await transfer(waiter).getByRole('button').all()) expect(await heightOf(b)).toBeGreaterThanOrEqual(48)
  await transfer(waiter).getByRole('button', { name: 'ยังไม่ได้รับ กลับไปที่ QR', exact: true }).click()
  await expect(qr(waiter)).toBeVisible()
  await shot(waiter, 't76-1280-qr.png', 1280)
})
