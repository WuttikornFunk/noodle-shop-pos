// The whole shop on the BUILT site under the enforced CSP (public/_headers), in
// real browsers against the LOCAL Supabase stack. Run: npm run test:csp
// Before: npm run db:reset && npm run dev:users
//
// At 390 and at 1280px: login; the customer's menu, dish, cart, order and bill;
// the kitchen (Realtime and the sound); the waiter's order, cash, transfer QR and
// receipt QR; the customer's receipt; the manager's overview, price sheet and
// CSV downloads (they need the rows made by the test before). Not one securitypolicyviolation event and no console message
// about the CSP may come. The last test puts in an inline script and expects it
// to be blocked, so a run without violations means something.
//
// If this fails: fix the code that is blocked, never loosen the CSP.
// Money (SPEC.md 6): กะเพรา หมูสับ 60, ชาไทย 25. Only the fake PromptPay number.

/// <reference lib="dom" />

import { readFile } from 'node:fs/promises'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import pg from 'pg'
import { headersForPath, parseHeadersFile } from '../../scripts/headers-file.ts'

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const MANAGER1 = 'noodle-shop+manager1@example.com'
const FAKE_MOBILE = '0000000000'
const PRICED = 'น้ำลำไย'
const CSV_SETS = ['บิล', 'รายการในออเดอร์', 'การจ่ายเงิน', 'รายการยกเลิก']

type Table = { id: number; name: string; token: string }
type TestWindow = Window & { __tones?: number; __ran?: boolean }

let db: pg.Client
let managerId = ''
let shopBefore: { kind: string; id: string } | null = null
let priced: { id: number; price: number }
const madeTables: number[] = []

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

/** No table or receipt token in a failure message. */
const hideTokens = (s: string) => s.replace(/\/(t|r)\/[^/\s"')]+/g, '/$1/…')

/** A browser of one person that writes down everything the CSP blocks. */
async function newPerson(browser: Browser, width: number, seen: string[]): Promise<BrowserContext> {
  const context = await browser.newContext({
    viewport: { width, height: 844 },
    locale: 'th-TH',
    acceptDownloads: true,
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  await context.exposeBinding('__cspBlocked', (_source, what: string) => void seen.push(hideTokens(what)))
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const tell = (window as unknown as { __cspBlocked: (what: string) => void }).__cspBlocked
      tell(`event: ${e.effectiveDirective} blocked ${e.blockedURI} (${e.sourceFile}:${e.lineNumber})`)
    })
    // The kitchen's sound: count the notes that are started.
    const start = OscillatorNode.prototype.start
    OscillatorNode.prototype.start = function (when?: number) {
      const w = window as TestWindow
      w.__tones = (w.__tones ?? 0) + 1
      start.call(this, when)
    }
  })
  context.on('console', (m) => {
    if (/content.security.policy|\bCSP\b/i.test(m.text())) seen.push(hideTokens(`console: ${m.text()}`))
  })
  return context
}

async function newTable(): Promise<Table> {
  const name = `โต๊ะ P${madeTables.length}${Date.now().toString(36).slice(-4)}`
  const { id } = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9900) returning id`,
    [name],
  )
  madeTables.push(Number(id))
  const { token } = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id: Number(id), name, token }
}

async function logIn(page: Page, who: string, home: RegExp): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(`noodle-shop+${who}@example.com`)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).toHaveURL(home)
}

/** Menu -> dish -> cart; on a wide waiter screen the cart is already beside the menu. */
async function fillCart(page: Page, dishes: [string, string | null][], total: number): Promise<void> {
  for (const [name, variant] of dishes) {
    await page
      .locator('a.cm-card-link')
      .filter({ has: page.locator('.cm-card-name', { hasText: new RegExp(`^${name}$`) }) })
      .click()
    await expect(page).toHaveURL(/\/item\/\d+$/)
    if (variant !== null) await page.locator('#cd-variants .cd-row').filter({ hasText: variant }).click()
    await page.locator('.cd-add').filter({ hasText: 'บาท' }).click()
    await expect(page).not.toHaveURL(/\/item\/\d+$/)
  }
  const toCart = page.getByRole('link', { name: 'ดูตะกร้า' })
  await expect(toCart.or(page.locator('.cc-total')).first()).toBeVisible()
  if (await toCart.isVisible()) await toCart.click()
  await expect(page.locator('.cc-total')).toHaveText(`${total} บาท`)
}

async function customerOrder(page: Page, table: Table, dishes: [string, string | null][], total: number): Promise<number> {
  await page.goto(`/t/${table.token}`)
  await fillCart(page, dishes, total)
  await page.locator('.cc-send').click()
  await expect(page.getByRole('heading', { name: 'ส่งออเดอร์แล้ว' })).toBeVisible()
  const { id } = await oneRow<{ id: string }>(
    'select max(o.id) as id from public.orders o join public.bills b on b.id = o.bill_id where b.table_id = $1',
    [table.id],
  )
  return Number(id)
}

async function openPay(page: Page, table: Table, total: number, method: string): Promise<void> {
  await page.goto(`/waiter/table/${table.id}`)
  await expect(page.locator('.wt-live--on').first()).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('.wt-paybar-go')).toHaveText(`เก็บเงิน ${total} บาท`)
  await page.locator('.wt-paybar-go').click()
  await page.getByRole('dialog').getByRole('button', { name: method, exact: true }).click()
}

test.beforeAll(async () => {
  if (!dbUrl || !supabaseUrl || !password) throw new Error('Missing values in .env (see .env.example)')
  if (!isLocal(dbUrl) || !isLocal(supabaseUrl)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  managerId = (await oneRow<{ id: string }>('select id from auth.users where email = $1', [MANAGER1])).id
  const found = await oneRow<{ id: string; price: number }>(
    `select v.id, v.price from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = $1 and v.name = 'ราคาเดียว'`,
    [PRICED],
  )
  priced = { id: Number(found.id), price: found.price }
  shopBefore =
    (await db.query<{ kind: string; id: string }>('select promptpay_kind as kind, promptpay_id as id from public.shop_settings')).rows[0] ?? null
  await db.query(
    `insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', $1)
     on conflict (id) do update set promptpay_kind = excluded.promptpay_kind, promptpay_id = excluded.promptpay_id`,
    [FAKE_MOBILE],
  )
})

test.afterAll(async () => {
  if (!db) return
  if (priced) await db.query('update public.menu_variants set price = $2 where id = $1', [priced.id, priced.price])
  if (shopBefore) await db.query('update public.shop_settings set promptpay_kind = $1, promptpay_id = $2', [shopBefore.kind, shopBefore.id])
  if (madeTables.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by csp', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
      [madeTables, managerId],
    )
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('the page gets the CSP of public/_headers, enforced; only the local Supabase is added', async ({ page }) => {
  const shipped = headersForPath(parseHeadersFile(await readFile('public/_headers', 'utf8')).rules, '/login').get('content-security-policy')
  const headers = (await page.goto('/login'))!.headers()
  const { host } = new URL(supabaseUrl)
  expect(shipped).toBeDefined()
  expect(headers['content-security-policy'].replace(` http://${host} ws://${host}`, '')).toBe(shipped)
  expect(headers['content-security-policy-report-only']).toBeUndefined()
})

for (const width of [390, 1280]) {
  test(`${width}px: order, kitchen, money, receipt: nothing is blocked`, async ({ browser }) => {
    test.setTimeout(150_000)
    const seen: string[] = []
    const people = await Promise.all([1, 2, 3].map(() => newPerson(browser, width, seen)))
    const [customer, kitchen, waiter] = await Promise.all(people.map((c) => c.newPage()))
    const [cashTable, transferTable] = [await newTable(), await newTable()]

    await Promise.all([logIn(kitchen, 'kitchen1', /\/kitchen$/), logIn(waiter, 'waiter1', /\/waiter$/)])
    await kitchen.getByRole('button', { name: 'เริ่มรับออเดอร์' }).click()
    await expect(kitchen.locator('.kb-live--on')).toBeVisible({ timeout: 30_000 })

    // The customer orders; the card comes to the kitchen without a reload (Realtime), with the sound.
    const tonesBefore = await kitchen.evaluate(() => (window as TestWindow).__tones ?? 0)
    const first = await customerOrder(customer, cashTable, [['กะเพรา', 'หมูสับ'], ['ชาไทย', null]], 85)
    const card = kitchen.locator(`#kb-panel-board article[data-order-id="${first}"]`)
    await expect(card).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => kitchen.evaluate(() => (window as TestWindow).__tones ?? 0)).toBeGreaterThan(tonesBefore)
    await card.getByRole('button', { name: 'เริ่มทำ', exact: true }).click()
    await expect(card.locator('.kb-status')).toHaveText('กำลังทำ')
    await card.getByRole('button', { name: 'เสร็จ', exact: true }).click()
    await expect(card).toHaveCount(0)
    await kitchen.getByRole('tab', { name: /^เสร็จแล้ววันนี้/ }).click()
    await expect(kitchen.locator('.kb-table', { hasText: cashTable.name })).toBeVisible()

    // The waiter orders one more for the table.
    await waiter.goto(`/waiter/table/${cashTable.id}/order`)
    await fillCart(waiter, [['ชาไทย', null]], 25)
    await waiter.locator('.cc-send').click()
    await expect(waiter.locator('.wt-total')).toHaveText('ยอดรวม 110 บาท')
    await customer.goto(`/t/${cashTable.token}/bill`)
    await expect(customer.locator('.cb-total-value')).toHaveText('110 บาท')

    // Cash, then the receipt sheet: its QR and the copy button.
    await openPay(waiter, cashTable, 110, 'เงินสด')
    await waiter.locator('#wt-cash-input').fill('500')
    await expect(waiter.locator('.wt-cash .wt-change-value')).toHaveText('390 บาท')
    await waiter.getByRole('dialog').getByRole('button', { name: /^ยืนยันรับเงิน/ }).click()
    await expect(waiter.locator('.wt-tag--bill-paid')).toHaveText('ชำระแล้ว')
    await waiter.getByRole('button', { name: 'ใบเสร็จของลูกค้า' }).click()
    await expect(waiter.getByRole('img', { name: 'QR ใบเสร็จ' })).toBeVisible()
    await waiter.getByRole('button', { name: 'คัดลอกลิงก์' }).click()
    await expect(waiter.getByText('คัดลอกแล้ว')).toBeVisible()

    // The customer's bill page gives the receipt (it asks every 20 s).
    await customer.getByRole('link', { name: 'ดูใบเสร็จ', exact: true }).click({ timeout: 30_000 })
    await expect(customer).toHaveURL(/\/r\/[^/]+$/)
    await expect(customer.locator('main')).toContainText('ยอดรวม 110 บาท')

    // One dish cancelled (it also gives the export a row), then transfer: the PromptPay QR.
    await customerOrder(customer, transferTable, [['กะเพรา', 'หมูสับ'], ['ชาไทย', null]], 85)
    await waiter.goto(`/waiter/table/${transferTable.id}`)
    await waiter.locator('.wt-item').filter({ hasText: 'กะเพรา' }).getByRole('button', { name: 'ยกเลิก', exact: true }).click()
    const dialog = waiter.getByRole('dialog')
    await dialog.getByRole('radio', { name: 'ลูกค้าเปลี่ยนใจ' }).click()
    await dialog.getByRole('button', { name: 'ยืนยันยกเลิก', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await openPay(waiter, transferTable, 25, 'โอน (พร้อมเพย์)')
    const transfer = waiter.locator('.wt-transfer')
    await expect(transfer.locator('.wt-qr')).toHaveAttribute('aria-label', 'QR พร้อมเพย์ 25 บาท')
    await transfer.getByRole('button', { name: 'ได้รับเงินแล้ว', exact: true }).click()
    await transfer.getByRole('button', { name: 'ยืนยันได้รับ 25 บาท', exact: true }).click()
    await expect(waiter.locator('.wt-tag--bill-paid')).toHaveText('ชำระแล้ว')

    expect(seen).toEqual([])
    await Promise.all(people.map((c) => c.close()))
  })

  test(`${width}px: overview, price sheet, kitchen and CSV of the manager: nothing is blocked`, async ({ browser }) => {
    const seen: string[] = []
    const context = await newPerson(browser, width, seen)
    const manager = await context.newPage()
    await logIn(manager, 'manager1', /\/manager$/)
    await expect(manager.locator('[data-part="kpis"]')).toBeVisible()
    // the bars get their height from a style React sets: it must arrive
    await expect(manager.locator('.ov-bar').first()).toBeAttached()
    expect(await manager.locator('.ov-bar').evaluateAll((bars) => bars.some((b) => b.getBoundingClientRect().height > 0))).toBe(true)

    await manager.goto('/manager/menu')
    await manager.getByRole('searchbox').fill(PRICED)
    await manager.getByRole('button', { name: `ราคา / ทุน ${PRICED} ราคาเดียว`, exact: true }).click()
    const sheet = manager.getByRole('dialog')
    const { price } = await oneRow<{ price: number }>('select price from public.menu_variants where id = $1', [priced.id])
    await sheet.getByLabel('ราคาใหม่').fill(String(price + 1))
    await sheet.getByRole('button', { name: 'ถัดไป' }).click()
    await sheet.getByRole('button', { name: 'ยืนยัน' }).click()
    await expect(manager.locator('.mg-notice')).toContainText('บันทึกแล้ว')

    await manager.goto('/manager/export')
    for (const set of CSV_SETS) {
      const [file] = await Promise.all([
        manager.waitForEvent('download'),
        manager.getByRole('button', { name: `ดาวน์โหลด ${set}`, exact: true }).click(),
      ])
      expect(file.suggestedFilename()).toMatch(/^noodle-shop-\d{4}-\d\d-\d\d-[a-z]+\.csv$/)
      const bytes = await readFile(await file.path())
      expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
      expect(bytes.length).toBeGreaterThan(50)
    }

    await manager.goto('/kitchen')
    await manager.getByRole('button', { name: 'เริ่มรับออเดอร์' }).click()
    await expect(manager.locator('.kb-live--on')).toBeVisible({ timeout: 30_000 })

    expect(seen).toEqual([])
    await context.close()
  })
}

test('the other way round: an inline script is blocked, and we hear about it', async ({ browser }) => {
  const seen: string[] = []
  const context = await newPerson(browser, 390, seen)
  const page = await context.newPage()
  // The real page with the real headers, plus one inline script in its HTML.
  await page.route('**/login', async (route) => {
    const response = await route.fetch()
    const body = (await response.text()).replace('</body>', '<script>window.__ran = true</script></body>')
    expect(body).toContain('window.__ran')
    await route.fulfill({ response, body })
  })
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'เข้าสู่ระบบ' })).toBeVisible()
  expect(await page.evaluate(() => (window as TestWindow).__ran)).toBeUndefined()
  await expect.poll(() => seen.filter((s) => s.startsWith('event: script-src')).length).toBe(1)
  expect(seen.some((s) => s.startsWith('console: '))).toBe(true)
  await context.close()
})
