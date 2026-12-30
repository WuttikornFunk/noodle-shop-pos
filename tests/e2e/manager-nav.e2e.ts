// The manager's one menu in a real browser against the LOCAL stack: the rail
// from 1080px, the bar at the bottom below it.
// Run: npm run test:e2e (local only). Before: npm run db:reset && npm run dev:users
//
//   1. 360, 390, 1080, 1280px: every page and back from the same menu, the
//      right one marked, no reload of the site, no sideways scroll
//   2. the bar covers nothing: the end of each page and what is stuck to the
//      bottom of the screen stay clear of it
//   3. "เพิ่มเติม": focus stays inside, Esc, focus goes back, export, sign out
//   4. no bar where orders and money are
//   5. kitchen and waiter: nothing of it
//   6. a tablet turned over 1080px: the started kitchen, the price sheet, the
//      typed expenses, the unsent cart and the payment sheet stay
//   7. leaving while a price is being saved: sent once
//   8. the best sellers, the net profit and the filters of a narrow screen
//   9. prefers-reduced-motion: no movement

/// <reference lib="dom" />

import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))
const PASSWORD = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const LIST = ['ภาพรวม', 'จัดการเมนู', 'ส่งออก (CSV)', 'หน้าครัว', 'หน้าเด็กเสิร์ฟ']
const PAGES = ['/manager', '/manager/menu', '/manager/export', '/kitchen', '/waiter']
const READY: Record<string, string> = {
  '/manager': '[data-part="kpis"]',
  '/manager/menu': '.mg-card',
  '/manager/export': '.mx-card',
  '/kitchen': '.kb-start',
  '/waiter': '.wt-live--on',
}

let db: pg.Client
let context: BrowserContext
let page: Page
let tableId = 0
let billId = 0
let tableName = ''

test.use({ actionTimeout: 10_000, navigationTimeout: 15_000 })

const bar = (p = page) => p.locator('nav.nb')
const rail = (p = page) => p.locator('nav.wv')
const more = () => bar().getByRole('button', { name: 'เพิ่มเติม' })
const sheet = () => page.getByRole('dialog', { name: 'เพิ่มเติม' })
const size = (width: number, height = 844) => page.setViewportSize({ width, height })
const ready = (path: string) => expect(page.locator(READY[path]).first()).toBeVisible({ timeout: 20_000 })

async function logIn(browser: Browser, who: string, width: number): Promise<{ context: BrowserContext; page: Page }> {
  const c = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 1, locale: 'th-TH' })
  const p = await c.newPage()
  await p.goto('/login')
  await p.getByLabel('อีเมล').fill(`noodle-shop+${who}@example.com`)
  await p.getByLabel('รหัสผ่าน').fill(PASSWORD)
  await p.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(p).not.toHaveURL(/\/login$/)
  return { context: c, page: p }
}

async function noSideScroll(p: Page, at: string): Promise<void> {
  const over = await p.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll('.mw-page, .wt-tables')].some(
      (b) => getComputedStyle(b).display !== 'contents' && b.scrollWidth > b.clientWidth + 1,
    ),
  )
  expect(over, `${at}: sideways scroll`).toBe(false)
}

test.beforeAll(async ({ browser }) => {
  if (!['localhost', '127.0.0.1'].includes(new URL(dbUrl).hostname)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  tableName = `โต๊ะ N${Date.now().toString(36).slice(-4)}`
  tableId = Number((await db.query(`insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9600) returning id`, [tableName])).rows[0].id)
  billId = (await db.query(`insert into public.bills (table_id, status) values ($1, 'open') returning id`, [tableId])).rows[0].id
  const order = (await db.query(`insert into public.orders (bill_id, source) values ($1, 'customer') returning id`, [billId])).rows[0].id
  const item = (
    await db.query(
      `insert into public.order_items (order_id, menu_item_id, item_name, variant_name, quantity, dining)
       select $1, id, name, 'ราคาเดียว', 2, 'dine_in' from public.menu_items where name = 'น้ำลำไย' returning id`,
      [order],
    )
  ).rows[0].id
  await db.query(
    `insert into public.order_item_prices (order_item_id, quantity, unit_price, line_total, price_detail)
     values ($1, 2, 25, 50, '{"variant": {"name": "x", "price": 25}}'::jsonb)`,
    [item],
  )
  ;({ context, page } = await logIn(browser, 'manager1', 390))
})

test.afterEach(async () => {
  await page?.unrouteAll({ behavior: 'ignoreErrors' })
})

test.afterAll(async () => {
  await context?.close()
  if (!db) return
  if (tableId) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by manager-nav', (select id from auth.users where email = 'noodle-shop+manager1@example.com'))
         from public.bills b where b.table_id = $1 and b.status = 'open'`,
      [tableId],
    )
    await db.query('update public.tables set is_active = false where id = $1', [tableId])
  }
  await db.end()
})

for (const width of [360, 390]) {
  test(`1. ${width}px: every page and back from the bar`, async () => {
    await size(width)
    await page.goto('/manager')
    await ready('/manager')
    await page.evaluate(() => Object.assign(window, { sameLoad: true }))
    const steps = [['เมนู', '/manager/menu'], ['ครัว', '/kitchen'], ['โต๊ะ', '/waiter'], ['เพิ่มเติม', '/manager/export'], ['ภาพรวม', '/manager']] as const
    for (const [name, path] of steps) {
      if (path === '/manager/export') {
        await more().click()
        await sheet().getByRole('link', { name: 'ส่งออก (CSV)' }).click()
        await expect(sheet()).toHaveCount(0)
      } else {
        // from the end of a long page: the next one starts at its top
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
        await bar().getByText(name, { exact: true }).click()
      }
      await expect(page).toHaveURL(new RegExp(`${path}$`))
      await ready(path)
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
      await expect(bar().locator('[data-on]')).toHaveText(name)
      await expect(bar().locator('[aria-current]')).toHaveText(name)
      await expect(rail()).toHaveCount(0)
      await noSideScroll(page, `${path} ${width}px`)
      const box = (await bar().boundingBox())!
      expect(box.y + box.height, path).toBeCloseTo(844, 0)
      for (const b of await bar().locator('a, button').all()) {
        expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(56)
        expect(await b.evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(14)
        expect(await b.evaluate((e) => e.scrollWidth <= e.clientWidth), `${await b.innerText()} fits`).toBe(true)
      }
      const at = (await bar().locator('.nb-slider').boundingBox())!
      const on = (await bar().locator('[data-on]').boundingBox())!
      await expect.poll(async () => Math.abs((await bar().locator('.nb-slider').boundingBox())!.x - on.x)).toBeLessThan(2)
      expect(at.width).toBeCloseTo(on.width, 0)
      await expect(page.getByRole('button', { name: 'ออกจากระบบ' })).toHaveCount(0)
      await expect(page.getByRole('link', { name: '‹ หน้าผู้จัดการ' })).toHaveCount(0)
    }
    expect(await page.evaluate(() => 'sameLoad' in window)).toBe(true)
  })
}

for (const width of [1080, 1280]) {
  test(`1. ${width}px: every page and back from the rail`, async () => {
    await size(width)
    await page.goto('/kitchen')
    await ready('/kitchen')
    await page.evaluate(() => Object.assign(window, { sameLoad: true }))
    for (const i of [4, 0, 3, 1, 4, 2, 3, 0]) {
      await rail().getByRole('link', { name: LIST[i], exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`${PAGES[i]}$`))
      await ready(PAGES[i])
      await expect(rail().getByRole('link')).toHaveText(LIST)
      await expect(rail().locator('[aria-current="page"]')).toHaveText(LIST[i])
      await expect(rail().getByRole('button', { name: 'ออกจากระบบ' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'ออกจากระบบ' })).toHaveCount(1)
      await expect(bar()).toHaveCount(0)
      const frame = (await page.locator('#root > [data-wide]').boundingBox())!
      expect([frame.x, width - frame.x - frame.width], PAGES[i]).toEqual([18, 18])
      // the sound bar of the waiter pages is above the frame
      if (i !== 4) expect(frame.y, PAGES[i]).toBe(18)
      await noSideScroll(page, `${PAGES[i]} ${width}px`)
    }
    expect(await page.evaluate(() => 'sameLoad' in window)).toBe(true)
    // the pages of one table keep the rail
    for (const path of [`/waiter/table/${tableId}`, `/waiter/table/${tableId}/order`]) {
      await page.goto(path)
      await expect(rail().getByRole('link')).toHaveText(LIST)
      await expect(rail().locator('[aria-current="true"]')).toHaveText('หน้าเด็กเสิร์ฟ')
    }
  })
}

test('2. the bar covers nothing', async () => {
  await size(360)
  for (const path of PAGES) {
    await page.goto(path)
    await ready(path)
    if (path === '/kitchen') {
      await page.locator('.kb-start').click()
      await expect(page.locator('.kb-live--on')).toBeVisible({ timeout: 20_000 })
    }
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    const top = (await bar().boundingBox())!.y
    const last = page.locator('main').locator('a, button, summary, input').last()
    if ((await last.count()) > 0) {
      const box = (await last.boundingBox())!
      expect(box.y + box.height, `${path}: the last button`).toBeLessThanOrEqual(top)
    }
  }

  // "เสร็จ … เลิกทำ" of the kitchen
  await page.goto('/kitchen')
  await page.locator('.kb-start').click()
  const card = page.getByRole('article', { name: tableName })
  await card.getByRole('button', { name: 'เสร็จ', exact: true }).click()
  const undo = page.locator('.kb-undo')
  await expect(undo).toBeVisible()
  const above = async (box: { y: number; height: number } | null) => expect(box!.y + box!.height).toBeLessThanOrEqual((await bar().boundingBox())!.y)
  await above(await undo.boundingBox())
  await undo.getByRole('button').click()
  await expect(card).toBeVisible()

  // the notice of the menu; the price sheet is over the bar
  await page.route('**/rest/v1/rpc/manager_set_available', (route) => route.abort())
  await page.goto('/manager/menu')
  await ready('/manager/menu')
  await page.locator('.mg-edit').first().click()
  const next = page.getByRole('dialog').getByRole('button', { name: 'ถัดไป' })
  const box = (await next.boundingBox())!
  expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('.nb') === null, [box.x + 5, box.y + box.height - 2])).toBe(true)
  const middle = (await bar().boundingBox())!
  expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('.wt-overlay') !== null, [middle.x + 20, middle.y + 20])).toBe(true)
  await page.keyboard.press('Escape')

  // the name of a takeaway: over the bar too
  await page.goto('/waiter')
  await ready('/waiter')
  await page.locator('.wt-takeaway-open').click()
  await page.getByRole('dialog').getByRole('textbox').fill('ก')
  await page.getByRole('dialog').getByRole('button').last().click({ trial: true })
  await page.keyboard.press('Escape')
})

test('3. "เพิ่มเติม": who, export, sign out; focus stays inside and goes back', async ({ browser }) => {
  await size(390)
  await page.goto('/kitchen')
  await more().focus()
  await page.keyboard.press('Enter')
  await expect(sheet()).toBeVisible()
  await expect(sheet()).toContainText('ผู้จัดการ 1')
  await expect(bar().locator('[data-on]')).toHaveText('เพิ่มเติม')
  for (const b of await sheet().locator('a, button').all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(56)
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab')
    // the browser's own bar is a stop too; the page behind never is
    expect(await page.evaluate(() => document.activeElement === document.body || document.activeElement?.closest('dialog') !== null)).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(sheet()).toHaveCount(0)
  await expect(more()).toBeFocused()
  await expect(bar().locator('[data-on]')).toHaveText('ครัว')
  await more().click()
  await sheet().getByRole('button', { name: 'กลับ' }).click()
  await expect(sheet()).toHaveCount(0)
  await expect(more()).toBeFocused()

  const other = await logIn(browser, 'manager1', 390)
  await bar(other.page).getByRole('button', { name: 'เพิ่มเติม' }).click()
  await other.page.getByRole('dialog').getByRole('button', { name: 'ออกจากระบบ' }).click()
  await expect(other.page).toHaveURL(/\/login$/)
  await expect(bar(other.page)).toHaveCount(0)
  await other.context.close()
})

test('4. no bar on the pages of a table, a bill and an order', async () => {
  await size(390)
  await page.goto('/waiter')
  await ready('/waiter')
  await page.locator(`a[aria-label="${tableName}"]`).click()
  await expect(page.locator('.wt-paybar-go, .wt-orderbar-go').first()).toBeVisible()
  await expect(bar()).toHaveCount(0)
  for (const path of [`/waiter/table/${tableId}/order`, `/waiter/table/${tableId}/order/cart`, `/waiter/bill/${billId}`]) {
    await page.goto(path)
    await expect(page.locator('#root > *').first()).toBeVisible()
    await page.waitForLoadState('networkidle')
    await expect(bar(), path).toHaveCount(0)
  }
  await page.goto(`/waiter/table/${tableId}`)
  await page.getByRole('link', { name: '‹ ทุกโต๊ะ' }).click()
  await expect(bar()).toBeVisible()
})

test('5. kitchen and waiter: no bar, no rail with other pages, their own header', async ({ browser }) => {
  for (const [who, path, side] of [['kitchen1', '/kitchen', '.kb-header-side'], ['waiter1', '/waiter', '.wt-header-side']] as const) {
    const other = await logIn(browser, who, 390)
    await expect(other.page).toHaveURL(new RegExp(`${path}$`))
    await expect(other.page.locator(side).getByRole('button', { name: 'ออกจากระบบ' })).toBeVisible()
    await expect(bar(other.page)).toHaveCount(0)
    await expect(other.page.locator('header a')).toHaveCount(0)
    expect(await other.page.evaluate(() => getComputedStyle(document.querySelector('#root')!).paddingBottom)).toBe('0px')
    await other.page.setViewportSize({ width: 1280, height: 844 })
    if (who === 'kitchen1') {
      await expect(rail(other.page)).toHaveCount(0)
      await expect(other.page.locator(side).getByRole('button', { name: 'ออกจากระบบ' })).toBeVisible()
    } else {
      await expect(rail(other.page).getByRole('link')).toHaveText(['โต๊ะ'])
    }
    await other.context.close()
  }
})

test('6. a turned tablet keeps everything', async () => {
  const turn = async (check: () => Promise<void>) => {
    for (const w of [1180, 820, 1180]) {
      await size(w, w === 820 ? 1180 : 820)
      await expect(w === 820 ? page.locator('nav.wv') : page.locator('nav.nb')).toHaveCount(0)
      await check()
    }
  }
  await size(820, 1180)
  await page.goto('/kitchen')
  await page.locator('.kb-start').click()
  await page.getByRole('tab', { name: 'เสร็จแล้ววันนี้' }).click()
  await turn(async () => {
    await expect(page.locator('.kb-start')).toHaveCount(0)
    await expect(page.getByRole('tab', { name: 'เสร็จแล้ววันนี้' })).toHaveAttribute('aria-selected', 'true')
  })
  // cards of one row are as high as each other, beside the rail too
  await page.getByRole('tab', { name: /กำลังทำอยู่/ }).click()
  await expect(page.locator('.kb-card').first()).toBeVisible()
  const uneven = await page.locator('.kb-card').evaluateAll((cards) => {
    const rows = new Map<number, Set<number>>()
    for (const c of cards) {
      const r = c.getBoundingClientRect()
      rows.set(Math.round(r.top), (rows.get(Math.round(r.top)) ?? new Set()).add(Math.round(r.height)))
    }
    return [...rows.values()].filter((h) => h.size > 1).length
  })
  expect(uneven).toBe(0)

  await size(820, 1180)
  await page.goto('/manager')
  await page.getByLabel('ค่าเช่า', { exact: true }).fill('4321')
  await turn(async () => expect(page.getByLabel('ค่าเช่า', { exact: true })).toHaveValue('4321'))

  await size(820, 1180)
  await page.goto('/manager/menu')
  await page.locator('.mg-edit').first().click()
  await page.getByLabel('ราคาใหม่').fill('77')
  await turn(async () => expect(page.getByLabel('ราคาใหม่')).toHaveValue('77'))

  await size(820, 1180)
  await page.goto(`/waiter/table/${tableId}`)
  await page.locator('.wt-paybar-go').click()
  await turn(async () => expect(page.getByRole('dialog')).toBeVisible())
  await page.keyboard.press('Escape')

  await size(820, 1180)
  const drink = (await db.query(`select id from public.menu_items where name = 'น้ำลำไย'`)).rows[0].id
  await page.goto(`/waiter/table/${tableId}/order/item/${drink}`)
  await page.getByRole('button', { name: /ใส่ตะกร้า/ }).click()
  await turn(async () => expect(page.locator('.cm-cartbar-total, .cc-total').first()).toBeVisible())
})

test('7. leaving while a price is being saved: sent once, and not again on coming back', async () => {
  await size(390)
  let sent = 0
  let answer = () => {}
  const wait = new Promise<void>((resolve) => (answer = resolve))
  await page.route('**/rest/v1/rpc/manager_set_price', async (route) => {
    sent++
    await wait
    // refused by the test, so that no price is changed
    await route.fulfill({ status: 400, json: { code: 'P0001', message: 'menu_changed', details: null, hint: null } })
  })
  await page.goto('/manager/menu')
  await ready('/manager/menu')
  await page.locator('.mg-edit').first().click()
  await page.getByLabel('ราคาใหม่').fill('77')
  await page.getByRole('dialog').getByRole('button', { name: 'ถัดไป' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'ยืนยัน' }).click()
  await expect(page.locator('.mg-saving')).toBeVisible()
  const saving = (await page.locator('.mg-saving').boundingBox())!
  expect(saving.y + saving.height).toBeLessThanOrEqual((await bar().boundingBox())!.y)
  await bar().getByText('ครัว', { exact: true }).click()
  await ready('/kitchen')
  answer()
  await bar().getByText('เมนู', { exact: true }).click()
  await ready('/manager/menu')
  expect(sent).toBe(1)
})

test('8. the overview and the menu of a narrow screen', async () => {
  const report = {
    items: [
      { item_id: null, name: 'จานหนึ่ง', category_id: null, quantity: 263, sales: 14615, gross_profit: 8310, sales_unknown_cost: 40, profit_per_piece: 32 },
      { item_id: null, name: 'จานสอง', category_id: null, quantity: 5, sales: 300, gross_profit: null, sales_unknown_cost: 300, profit_per_piece: null },
    ],
  }
  await page.route('**/rest/v1/rpc/manager_report_month', async (route) => {
    const answer = await route.fetch()
    const body = await answer.json()
    await route.fulfill({ response: answer, json: { ...body, items: report.items } })
  })
  await size(390)
  await page.goto('/manager')
  await ready('/manager')
  const dishes = page.locator('.ov-dishes > li')
  await expect(dishes).toHaveCount(2)
  await expect(dishes.nth(0)).toContainText('263 ชิ้น · ขาย 14,615')
  await expect(dishes.nth(0)).toContainText('8,310')
  await expect(dishes.nth(0)).toContainText('ชิ้นละ 32 บาท')
  await expect(dishes.nth(0)).toContainText('ไม่รวม 40 บาทที่ไม่มีต้นทุน')
  await expect(dishes.nth(1)).toContainText('ยังไม่ใส่ต้นทุน')
  const name = (await dishes.nth(0).locator('.ov-dish-name').boundingBox())!
  const profit = (await dishes.nth(0).locator('.ov-dish-profit').boundingBox())!
  expect(profit.x).toBeGreaterThan(name.x)
  await expect(page.locator('[data-part="compare"]')).toContainText('วันนี้ยังขายไม่จบ')

  const header = page.locator('header').first()
  expect(await header.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe('rgb(255, 255, 255)')
  await expect(header.locator('img')).toBeVisible()
  await expect(header.getByRole('heading', { level: 1 })).toHaveText('ภาพรวม')

  await page.goto('/manager/menu')
  await ready('/manager/menu')
  await expect(header.locator('.wt-live--on')).toBeVisible()
  const search = (await page.getByRole('searchbox').boundingBox())!
  const only = (await page.locator('.mg-only').boundingBox())!
  expect(Math.abs(search.y - only.y)).toBeLessThan(4)
})

test('9. prefers-reduced-motion: nothing moves', async () => {
  await size(390)
  await page.goto('/manager')
  expect(await bar().locator('.nb-slider').evaluate((e) => getComputedStyle(e).transitionDuration)).not.toBe('0s')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await more().click()
  for (const part of [bar().locator('.nb-slider'), sheet()]) {
    const [animation, transition] = await part.evaluate((e) => [getComputedStyle(e).animationName, getComputedStyle(e).transitionDuration])
    expect([animation, transition]).toEqual(['none', '0s'])
  }
  await page.emulateMedia({ reducedMotion: null })
})
