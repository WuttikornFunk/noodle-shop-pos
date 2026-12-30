// T7.3 (part 2): takeaway customers by name, in real browsers against the
// LOCAL Supabase stack. Run: npm run test:e2e (local only, not in CI).
// Before: npm run db:reset && npm run dev:users
// Design: docs/design/waiter-ui.md section 10, kitchen-ui.md "ชื่อลูกค้าห่อกลับ".
//
// waiter_open_takeaway chooses among ALL active takeaway tables, so
// beforeAll switches off every active one (ห่อกลับ 1-3 included) and makes
// three slots of this file; afterAll cancels their open bills, switches them
// off and switches the others back on (rows are never deleted).
// Browser contexts: the waiter (waiter1, 390px), the kitchen (kitchen1) and a
// customer (no login). Other devices act through SQL.
//   1. "+ เปิดห่อกลับ" -> name -> menu -> dish (already "ห่อกลับ") -> cart ->
//      send: the chosen slot's table page (replace), the bar, the title with
//      the name; the card on /waiter has the name; the kitchen sees the name
//      without a reload; the dish is dining = takeaway; the draft keys are gone
//   2. "สั่งเพิ่ม" on that slot: a new round in the same bill, same name
//   3. the name: empty / spaces only / 21 characters cannot go on; 20 can;
//      Esc closes without writing
//   4. every slot taken: the button is disabled with the hint; a slot taken
//      by another device while in the cart: takeaway_full, nothing opened
//   5. the answer is lost after it reached the database: "ไม่แน่ใจ…", then
//      "ส่งอีกครั้ง" with the same request id = one bill, one order
//   6. the takeaway bill is closed while ordering more: takeaway_needs_label
//   7. the customer's QR page still starts each dish as "ทานที่ร้าน"
//   8. 1280px: the kitchen
// Screenshots: out/t73-*.png (out/ is not committed).

/// <reference lib="dom" />

import { mkdirSync } from 'node:fs'
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const KITCHEN1 = 'noodle-shop+kitchen1@example.com'
const OUT = 'out'
const OPEN_RPC = '**/rest/v1/rpc/waiter_open_takeaway'

const TEXT = {
  send: 'ส่งเข้าครัว',
  resend: 'ส่งอีกครั้ง',
  unsure: 'ไม่แน่ใจว่าส่งถึงครัวหรือยัง',
  full: 'ห่อกลับเต็มทุกช่อง ยังเปิดใหม่ไม่ได้',
  needsLabel: 'บิลห่อกลับนี้ปิดไปแล้ว ถ้าลูกค้าสั่งเพิ่ม ให้เปิดห่อกลับใหม่',
}

type Ids = { item_id: number; variant_id: number }
type Slot = { id: number; name: string }

let db: pg.Client
let waiterId: string
let wereOn: number[] = []
const slots: Slot[] = []
const madeTables: number[] = []
let waiterContext: BrowserContext
let kitchenContext: BrowserContext
let customerContext: BrowserContext
let waiter: Page
let kitchen: Page
let tea: Ids // ชาไทย ราคาเดียว 25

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

function labelKey(): string {
  return `noodle-shop.staff.v1.user.${waiterId}.takeaway-label`
}
function draftCartKey(): string {
  return `noodle-shop.staff.v1.user.${waiterId}.cart.table.0`
}
function draftRequestKey(): string {
  return `noodle-shop.staff.v1.user.${waiterId}.order-request.table.0`
}

async function getStorage(page: Page, key: string): Promise<string | null> {
  return page.evaluate((k) => localStorage.getItem(k), key)
}

/** A draft in the browser: the name and a cart under table id 0 (the formats of takeaway.ts / cart-storage.ts). */
async function setDraft(page: Page, label: string, quantity = 1): Promise<void> {
  await page.evaluate(
    ([lk, ck, name, ids, q]) => {
      const now = Date.now()
      localStorage.setItem(lk, JSON.stringify({ v: 1, savedAt: now, label: name }))
      const t = JSON.parse(ids) as { item_id: number; variant_id: number }
      localStorage.setItem(
        ck,
        JSON.stringify({
          v: 1,
          updatedAt: now,
          lines: [
            {
              key: 'd-1',
              item_id: t.item_id,
              variant_id: t.variant_id,
              options: [],
              quantity: Number(q),
              dining: 'takeaway',
              note: null,
              display: { itemName: 'ชาไทย', variantName: null, options: [] },
            },
          ],
        }),
      )
    },
    [labelKey(), draftCartKey(), label, JSON.stringify(tea), String(quantity)],
  )
}

/** Cancels the open bills of this file's slots (another device paid / cancelled). */
async function freeSlots(): Promise<void> {
  await db.query(
    `update public.bills set status = 'cancelled', closed_at = now()
      where table_id = any($1::bigint[]) and status = 'open'`,
    [slots.map((s) => s.id)],
  )
}

/** Another device opens a named takeaway bill on this slot (as the owner, through place_order). */
async function takeSlot(slot: Slot, label: string): Promise<void> {
  await db.query('select public.place_order($1, $2::jsonb, $3::uuid)', [
    slot.id,
    JSON.stringify([{ ...tea, options: [], quantity: 1, dining: 'takeaway', note: null }]),
    waiterId,
  ])
  await db.query(`update public.bills set customer_label = $2 where table_id = $1 and status = 'open'`, [slot.id, label])
}

async function openBills() {
  const r = await db.query<{ table_id: string; customer_label: string | null; orders: string }>(
    `select b.table_id, b.customer_label, (select count(*) from public.orders o where o.bill_id = b.id) as orders
       from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open' order by b.table_id`,
    [slots.map((s) => s.id)],
  )
  return r.rows.map((x) => ({ tableId: Number(x.table_id), label: x.customer_label, orders: Number(x.orders) }))
}

/**
 * The heading of the "ห่อกลับ" section as the database answers it: m = the
 * active takeaway slots (this file's three) + any switched-off takeaway table
 * that still has an open bill (waiter_get_tables lists those; earlier e2e
 * files leave some), n = this file's free slots.
 */
async function takeawayHeading(): Promise<string> {
  const r = await oneRow<{ total: string; free: string }>(
    `select count(*) filter (where t.is_active or b.id is not null) as total,
            count(*) filter (where t.is_active and b.id is null) as free
       from public.tables t
       left join public.bills b on b.table_id = t.id and b.status = 'open'
      where t.kind = 'takeaway'`,
    [],
  )
  return `ห่อกลับ · ว่าง ${Number(r.free)} จาก ${Number(r.total)}`
}

function sendButton(page: Page): Locator {
  return page.locator('.cc-send')
}

function openButton(page: Page): Locator {
  return page.getByRole('button', { name: 'เปิดห่อกลับ', exact: true })
}

async function shotView(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(250)
  await page.screenshot({ path: `${OUT}/${name}` })
}

async function logIn(page: Page, email: string, home: RegExp): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(email)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(home)
}

async function gotoTables(page: Page): Promise<void> {
  await page.goto('/waiter')
  await expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
}

test.beforeAll(async ({ browser }) => {
  if (!dbUrl || !supabaseUrl || !password) {
    throw new Error('Missing in .env: SUPABASE_DB_URL / VITE_SUPABASE_URL / DEV_USER_PASSWORD (see .env.example)')
  }
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  waiterId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [WAITER1])).id
  const t = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
    [],
  )
  tea = { item_id: Number(t.item_id), variant_id: Number(t.variant_id) }
  mkdirSync(OUT, { recursive: true })

  const on = await db.query<{ id: string }>(
    `update public.tables set is_active = false where kind = 'takeaway' and is_active returning id`,
  )
  wereOn = on.rows.map((r) => Number(r.id))
  const stamp = Date.now().toString(36).slice(-3)
  for (const i of [1, 2, 3]) {
    const name = `ห่อกลับ T${i}${stamp}`
    const row = await oneRow<{ id: string }>(
      `insert into public.tables (name, kind, sort_order) values ($1, 'takeaway', $2) returning id`,
      [name, 9400 + i],
    )
    slots.push({ id: Number(row.id), name })
  }

  waiterContext = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
  kitchenContext = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
  customerContext = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'th-TH' })
  waiter = await waiterContext.newPage()
  kitchen = await kitchenContext.newPage()
  await logIn(waiter, WAITER1, /\/waiter$/)
  await logIn(kitchen, KITCHEN1, /\/kitchen$/)
  await kitchen.getByRole('button', { name: 'เริ่มรับออเดอร์' }).click()
  await expect(kitchen.locator('.kb-live--on')).toBeVisible({ timeout: 30_000 })
})

test.afterAll(async () => {
  await waiterContext?.close()
  await kitchenContext?.close()
  await customerContext?.close()
  if (!db) return
  if (slots.length > 0) {
    await freeSlots()
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [slots.map((s) => s.id)])
  }
  if (madeTables.length > 0) {
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  if (wereOn.length > 0) {
    await db.query('update public.tables set is_active = true where id = any($1::bigint[])', [wereOn])
  }
  await db.end()
})

test('1. open a takeaway by name: menu, dish ("ห่อกลับ" already), cart, send -> the slot\'s table page; /waiter and the kitchen show the name', async () => {
  const slot = slots[0]
  await gotoTables(waiter)
  await expect(waiter.locator('.wt-takeaway-heading')).toHaveText(await takeawayHeading())
  expect(await takeawayHeading()).toMatch(/^ห่อกลับ · ว่าง 3 จาก \d+$/)
  // The T7.2 heading is still the only .wt-subheading text.
  await openButton(waiter).click()

  const dialog = waiter.getByRole('dialog', { name: 'เปิดห่อกลับ' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('ชื่อหรือเลขคิว')).toBeFocused()
  await dialog.getByLabel('ชื่อหรือเลขคิว').fill('  คุณเอ  ')
  await expect(dialog.locator('.wt-label-count')).toHaveText('5/20')
  await shotView(waiter, 't73-390-name-dialog.png')
  await dialog.getByRole('button', { name: 'เลือกอาหาร ›' }).click()

  await expect(waiter).toHaveURL(/\/waiter\/takeaway\/order$/)
  await expect(waiter.locator('.wo-title')).toHaveText('ห่อกลับใหม่ · คุณเอ')
  expect(JSON.parse((await getStorage(waiter, labelKey())) ?? '{}').label).toBe('คุณเอ')
  // Nothing written yet: no bill on any slot.
  expect(await openBills()).toEqual([])

  await waiter.locator('a.cm-card-link', { hasText: 'ชาไทย' }).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/takeaway/order/item/${tea.item_id}$`))
  // Q9ข: a new dish starts as "ห่อกลับ".
  await expect(waiter.getByRole('radio', { name: 'ห่อกลับ' })).toBeChecked()
  await expect(waiter.getByRole('radio', { name: 'ทานที่ร้าน' })).not.toBeChecked()
  await waiter.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await expect(waiter).toHaveURL(/\/waiter\/takeaway\/order$/)
  expect(await getStorage(waiter, draftCartKey())).not.toBeNull()

  await waiter.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(waiter.locator('.cc-total')).toHaveText('25 บาท')
  await expect(sendButton(waiter)).toHaveText(TEXT.send)
  await shotView(waiter, 't73-390-cart.png')
  await sendButton(waiter).click()

  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${slot.id}$`))
  await expect(waiter.locator('.wt-toast')).toHaveText(`เปิด ${slot.name} · คุณเอ แล้ว ส่งเข้าครัว (1 ชิ้น)`)
  await expect(waiter.locator('.wt-title--table')).toHaveText(`${slot.name} · คุณเอ`)
  await expect(waiter.locator('.wt-alert')).toHaveCount(0)
  await shotView(waiter, 't73-390-table.png')
  // replace: "back" does not show the sent cart.
  await waiter.goBack()
  await expect(waiter).not.toHaveURL(/\/cart$/)

  expect(await openBills()).toEqual([{ tableId: slot.id, label: 'คุณเอ', orders: 1 }])
  const dining = await db.query<{ dining: string }>(
    `select oi.dining from public.order_items oi join public.orders o on o.id = oi.order_id
       join public.bills b on b.id = o.bill_id where b.table_id = $1 and b.status = 'open'`,
    [slot.id],
  )
  expect(dining.rows.map((r) => r.dining)).toEqual(['takeaway'])
  for (const key of [labelKey(), draftCartKey(), draftRequestKey()]) expect(await getStorage(waiter, key)).toBeNull()

  // The kitchen: the name on the card, without a reload.
  const card = kitchen.locator(`article[aria-label="${slot.name}"]`)
  await expect(card).toBeVisible({ timeout: 15_000 })
  await expect(card.locator('.kb-label')).toHaveText('คุณเอ')
  await expect(card.locator('.kb-card-head .kb-tag--takeaway')).toHaveText('ห่อกลับ')
  await card.scrollIntoViewIfNeeded()
  await shotView(kitchen, 't73-390-kitchen.png')

  // /waiter: the card of the slot has the name; 2 of 3 free.
  await gotoTables(waiter)
  const wcard = waiter.locator(`a[aria-label="${slot.name}"]`)
  await expect(wcard.locator('.wt-card-label')).toHaveText('คุณเอ')
  await expect(waiter.locator('.wt-takeaway-heading')).toHaveText(await takeawayHeading())
  expect(await takeawayHeading()).toMatch(/^ห่อกลับ · ว่าง 2 จาก \d+$/)
  await expect(waiter.locator('.wt-subheading')).toHaveText(/^โต๊ะว่าง \(\d+\)$/)
  await shotView(waiter, 't73-390-tables.png')
})

test('2. "สั่งเพิ่ม" on the takeaway slot: a new round in the same bill, the same name', async () => {
  const slot = slots[0]
  await waiter.goto(`/waiter/table/${slot.id}`)
  await expect(waiter.locator('.wt-total')).toBeVisible({ timeout: 15_000 })
  await waiter.getByRole('link', { name: 'สั่งเพิ่ม' }).click()
  await expect(waiter.locator('.wo-title')).toHaveText(`สั่งอาหาร · ${slot.name} · คุณเอ`)
  await waiter.locator('a.cm-card-link', { hasText: 'ชาไทย' }).click()
  await expect(waiter.getByRole('radio', { name: 'ห่อกลับ' })).toBeChecked()
  await waiter.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await waiter.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await sendButton(waiter).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${slot.id}$`))
  await expect(waiter.locator('.wt-round-title')).toHaveCount(2, { timeout: 15_000 })
  expect(await openBills()).toEqual([{ tableId: slot.id, label: 'คุณเอ', orders: 2 }])
})

test('3. the name: empty / spaces only / 21 characters cannot go on, 20 can; Esc closes without writing', async () => {
  await gotoTables(waiter)
  await openButton(waiter).click()
  const dialog = waiter.getByRole('dialog', { name: 'เปิดห่อกลับ' })
  const field = dialog.getByLabel('ชื่อหรือเลขคิว')
  const go = dialog.getByRole('button', { name: 'เลือกอาหาร ›' })
  await expect(go).toBeDisabled()
  await expect(dialog).toContainText('พิมพ์ชื่อหรือเลขคิวก่อน')
  await field.fill('     ')
  await expect(go).toBeDisabled()
  await field.fill('ก'.repeat(21))
  await expect(go).toBeDisabled()
  await expect(dialog).toContainText('ชื่อหรือเลขคิวไม่ถูกต้อง')
  await expect(dialog.locator('.wt-label-count')).toHaveText('21/20')
  await field.fill('ก'.repeat(20))
  await expect(go).toBeEnabled()
  await field.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(openButton(waiter)).toBeFocused()
  expect(await getStorage(waiter, labelKey())).toBeNull()
  await expect(waiter).toHaveURL(/\/waiter$/)
})

test('4. every slot taken: the button is disabled; a slot taken by another device while in the cart -> takeaway_full', async () => {
  await takeSlot(slots[1], 'คุณบี')
  await takeSlot(slots[2], 'คุณซี')
  await gotoTables(waiter)
  const heading = await takeawayHeading()
  expect(heading).toMatch(/^ห่อกลับ · ว่าง 0 จาก \d+$/)
  await expect(waiter.locator('.wt-takeaway-heading')).toHaveText(heading)
  await expect(openButton(waiter)).toBeDisabled()
  const total = heading.replace(/^.* จาก /, '')
  await expect(waiter.locator('.wt-takeaway-full')).toHaveText(`ห่อกลับเต็มทั้ง ${total} ช่อง เก็บเงินบิลห่อกลับที่รับของแล้วก่อน`)
  await waiter.locator('.wt-takeaway').scrollIntoViewIfNeeded()
  await shotView(waiter, 't73-390-full.png')

  // One slot is paid / cancelled; the waiter starts a new takeaway...
  await db.query(`update public.bills set status = 'cancelled', closed_at = now() where table_id = $1 and status = 'open'`, [
    slots[2].id,
  ])
  await setDraft(waiter, 'คุณดี')
  await waiter.goto('/waiter/takeaway/order/cart')
  await expect(sendButton(waiter)).toBeEnabled({ timeout: 15_000 })
  // ...and another device takes that slot before the send.
  await takeSlot(slots[2], 'คุณอี')
  const before = await openBills()
  await sendButton(waiter).click()
  const msg = waiter.locator('.wo-send-msg')
  await expect(msg).toContainText(TEXT.full)
  await expect(msg.getByRole('link', { name: 'กลับไปหน้าทุกโต๊ะ' })).toBeVisible()
  await expect(waiter).toHaveURL(/\/waiter\/takeaway\/order\/cart$/)
  expect(await openBills()).toEqual(before)
  // The cart stays, the request id is dropped.
  expect(await getStorage(waiter, draftCartKey())).not.toBeNull()
  expect(await getStorage(waiter, draftRequestKey())).toBeNull()
})

test('5. the answer is lost after it reached the database: unsure, then "ส่งอีกครั้ง" = one bill, one order', async () => {
  await freeSlots()
  await waiter.goto('/waiter')
  await setDraft(waiter, 'คุณเอฟ', 2)
  await waiter.goto('/waiter/takeaway/order/cart')
  await expect(sendButton(waiter)).toBeEnabled({ timeout: 15_000 })
  const bodies: string[] = []
  await waiter.route(OPEN_RPC, async (route) => {
    bodies.push(route.request().postData() ?? '')
    await route.fetch() // reaches the database
    await route.abort() // the answer never comes back
  })
  await sendButton(waiter).click()
  const msg = waiter.locator('.wo-send-msg--unsure')
  await expect(msg).toContainText(TEXT.unsure)
  await expect(sendButton(waiter)).toHaveText(TEXT.resend)
  await expect(waiter).toHaveURL(/\/order\/cart$/)
  await expect(waiter.getByText('ส่งเข้าครัว (')).toHaveCount(0)
  expect(await openBills()).toEqual([{ tableId: slots[0].id, label: 'คุณเอฟ', orders: 1 }])

  await waiter.unroute(OPEN_RPC)
  await waiter.route(OPEN_RPC, async (route) => {
    bodies.push(route.request().postData() ?? '')
    await route.continue()
  })
  await sendButton(waiter).click()
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${slots[0].id}$`))
  await waiter.unroute(OPEN_RPC)
  expect(await openBills()).toEqual([{ tableId: slots[0].id, label: 'คุณเอฟ', orders: 1 }])
  const sent = bodies.map((b) => JSON.parse(b) as Record<string, unknown>)
  expect(sent).toHaveLength(2)
  expect(sent[1].p_request_id).toBe(sent[0].p_request_id)
  // Never a table id in the request (the draft's 0 lives in the storage keys only).
  for (const s of sent) expect(Object.keys(s).sort()).toEqual(['p_customer_label', 'p_lines', 'p_request_id'])
})

test('6. the takeaway bill is closed while ordering more: takeaway_needs_label, nothing opened', async () => {
  const slot = slots[0]
  await waiter.goto(`/waiter/table/${slot.id}`)
  await expect(waiter.locator('.wt-total')).toBeVisible({ timeout: 15_000 })
  await waiter.getByRole('link', { name: 'สั่งเพิ่ม' }).click()
  await waiter.locator('a.cm-card-link', { hasText: 'ชาไทย' }).click()
  await waiter.locator('.cd-add').filter({ hasText: 'บาท' }).click()
  await waiter.getByRole('link', { name: 'ดูตะกร้า' }).click()
  await expect(sendButton(waiter)).toBeEnabled()
  await freeSlots()
  await sendButton(waiter).click()
  const msg = waiter.locator('.wo-send-msg')
  await expect(msg).toContainText(TEXT.needsLabel)
  await expect(waiter).toHaveURL(new RegExp(`/waiter/table/${slot.id}/order/cart$`))
  expect(await openBills()).toEqual([])
  // The free slot's table page: "ช่องห่อกลับนี้ว่าง", no order button.
  await waiter.goto(`/waiter/table/${slot.id}`)
  await expect(waiter.getByText('ช่องห่อกลับนี้ว่าง')).toBeVisible({ timeout: 15_000 })
  await expect(waiter.getByRole('link', { name: 'สั่งอาหาร' })).toHaveCount(0)
})

test('7. the customer\'s QR page still starts each dish as "ทานที่ร้าน"', async () => {
  const row = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9400) returning id`,
    [`โต๊ะ T7${Date.now().toString(36).slice(-3)}`],
  )
  madeTables.push(Number(row.id))
  const token = (await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [row.id])).token
  const customer = await customerContext.newPage()
  await customer.goto(`/t/${token}/item/${tea.item_id}`)
  await expect(customer.getByRole('radio', { name: 'ทานที่ร้าน' })).toBeChecked({ timeout: 15_000 })
  await expect(customer.getByRole('radio', { name: 'ห่อกลับ' })).not.toBeChecked()
  await customer.close()
})

test('8. 1280px: the kitchen with a named takeaway card', async () => {
  await freeSlots()
  await takeSlot(slots[1], 'คุณจี')
  await kitchen.setViewportSize({ width: 1280, height: 900 })
  const card = kitchen.locator(`article[aria-label="${slots[1].name}"]`)
  await expect(card.locator('.kb-label')).toHaveText('คุณจี', { timeout: 40_000 })
  await card.scrollIntoViewIfNeeded()
  await shotView(kitchen, 't73-1280-kitchen.png')
  await kitchen.setViewportSize({ width: 390, height: 844 })
})
