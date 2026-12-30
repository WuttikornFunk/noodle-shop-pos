// The look of the waiter screen below 1080px, in a real browser against the
// LOCAL stack. What it does is tested in the other waiter files.
// Run: npm run test:e2e (local only). Before: npm run db:reset && npm run dev:users
//
//   1. /waiter at 360, 390, 768, 1079px, waiter and manager: the white head,
//      white cards without a line, long names wrap, nothing is cut
//   2. a new order is marked by a line and by words; offline: grey and dashed
//   3. a table and a bill: white head and cards, the total stays on top
//   4. the order pages: white head; the menu and the customer's pages as before
//   5. the sheets and the sound bar; the QR is not touched
//   6. every text 4.5:1, buttons 44px, focus seen, no movement
//   7. from 1080px, and the manager's and the other staff pages: as before

/// <reference lib="dom" />

import { randomUUID } from 'node:crypto'
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))
const PASSWORD = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const GREEN = 'rgb(1, 58, 25)'
const WHITE = 'rgb(255, 255, 255)'
const RED = 'rgb(142, 27, 27)'
const ORANGE = 'rgb(180, 80, 26)'
const RED_BG = 'rgb(251, 234, 234)'
const NONE = 'rgba(0, 0, 0, 0)'
const WIDTHS = [360, 390, 768, 1079]
const LONG_LABEL = 'คุณสมชายใจดีมากมาย ตึกเอ'

type Who = { context: BrowserContext; page: Page }

let db: pg.Client
let waiter: Who
let manager: Who
let table = { id: 0, name: '', token: '' }
let slot = { id: 0, name: '' }
let tea = { item_id: 0, variant_id: 0 }

test.use({ actionTimeout: 10_000, navigationTimeout: 15_000 })

const size = (page: Page, width: number, height = 844) => page.setViewportSize({ width, height })
/** One value of the style. "" is an element the page has just replaced: read again. */
async function css(at: Locator, name: string): Promise<string> {
  let value = ''
  await expect.poll(async () => (value = await at.first().evaluate((e, n) => getComputedStyle(e).getPropertyValue(n), name))).not.toBe('')
  return value
}
const card = (page: Page, id: number) => page.locator(`a.wt-card[data-table-id="${id}"]`)
const online = (page: Page) => expect(page.locator('.wt-live--on')).toBeVisible({ timeout: 30_000 })
const tall = async (at: Locator, least: number) => {
  for (const b of await at.all()) expect((await b.boundingBox())!.height, await b.innerText()).toBeGreaterThanOrEqual(least)
}

async function logIn(browser: Browser, who: 'waiter1' | 'manager1'): Promise<Who> {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, locale: 'th-TH' })
  const page = await context.newPage()
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(`noodle-shop+${who}@example.com`)
  await page.getByLabel('รหัสผ่าน').fill(PASSWORD)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).not.toHaveURL(/\/login$/)
  return { context, page }
}

async function order(id: number, quantity = 1): Promise<void> {
  const by = (await db.query(`select id from auth.users where email = 'noodle-shop+waiter1@example.com'`)).rows[0].id
  await db.query('begin')
  await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [by])
  await db.query('set local role authenticated')
  await db.query('select public.staff_place_order($1, $2::jsonb)', [id, JSON.stringify([{ ...tea, options: [], quantity }])])
  await db.query('commit')
}

async function customerOrder(): Promise<void> {
  await db.query('begin')
  await db.query('set local role anon')
  await db.query('select public.customer_place_order($1, $2::jsonb, $3::uuid)', [
    table.token,
    JSON.stringify([{ ...tea, options: [], quantity: 1 }]),
    randomUUID(),
  ])
  await db.query('commit')
}

/** No sideways scroll, and no text of these wider than its box. */
async function nothingCut(page: Page, at: string): Promise<void> {
  const over = await page.evaluate(() => {
    const cut = [...document.querySelectorAll('.wt-title, .wt-card, .wt-card-name, .wt-card-label, .wt-card-total, .wt-total, .wo-title, .cc-title, .wo-seat, .wt-header')]
      .filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline')
      .map((e) => e.className)
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth) cut.push('the page')
    for (const e of document.querySelectorAll('.wt-card-total, .wt-card-label, .wt-live')) {
      const r = e.getBoundingClientRect()
      if (r.width > 0 && (r.left < 0 || r.right > innerWidth)) cut.push(`${e.className} outside`)
    }
    return cut
  })
  expect(over, at).toEqual([])
}

/** The texts on screen under 4.5:1 on what is behind them. */
async function lowContrast(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const parse = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number)
    const light = ([r, g, b]: number[]) => {
      const [x, y, z] = [r, g, b].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
      return 0.2126 * x + 0.7152 * y + 0.0722 * z
    }
    const low: string[] = []
    const walk = document.createTreeWalker(document.querySelector('#root')!, NodeFilter.SHOW_TEXT)
    while (walk.nextNode()) {
      const text = walk.currentNode.textContent?.trim()
      const at = walk.currentNode.parentElement!
      // the marked tab of the manager's bar stands on a green box beside it (manager-nav.e2e.ts)
      if (at.closest('.nb')) continue
      if (!text || !at.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue
      let behind: Element | null = at
      while (behind && (parse(getComputedStyle(behind).backgroundColor)[3] ?? 1) < 1) behind = behind.parentElement
      const [a, b] = [light(parse(getComputedStyle(at).color)), light(behind ? parse(getComputedStyle(behind).backgroundColor) : [255, 255, 255])]
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
      if (ratio < 4.5) low.push(`${text} ${ratio.toFixed(2)}`)
    }
    return low
  })
}

/** The head of a waiter page: white, its texts dark, the way back green and 44px. */
async function whiteHead(page: Page, head: string): Promise<void> {
  expect(await css(page.locator(head), 'background-color'), page.url()).toBe(WHITE)
  for (const link of await page.locator(`${head} :is(a, button)`).all()) {
    expect(await css(link, 'color')).toBe(GREEN)
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  }
}

async function softCard(at: Locator): Promise<void> {
  expect(await css(at, 'background-color')).toBe(WHITE)
  expect(parseFloat(await css(at, 'border-top-left-radius'))).toBeGreaterThanOrEqual(20)
  expect(await css(at, 'box-shadow')).not.toBe('none')
  expect(await css(at, 'border-top-color')).toBe(NONE)
}

test.beforeAll(async ({ browser }) => {
  if (!['localhost', '127.0.0.1'].includes(new URL(dbUrl).hostname)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  await db.query(
    `insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000')
     on conflict (id) do update set promptpay_kind = 'mobile', promptpay_id = '0000000000'`,
  )
  const tag = Date.now().toString(36).slice(-4)
  const make = async (name: string, kind: string) =>
    Number((await db.query('insert into public.tables (name, kind, sort_order) values ($1, $2, 9700) returning id', [name, kind])).rows[0].id)
  table = { id: 0, name: `โต๊ะริมหน้าต่างชั้นสองห้องใหญ่ด้านใน P${tag}`, token: '' }
  table.id = await make(table.name, 'dine_in')
  table.token = (await db.query('select token from public.table_tokens where table_id = $1', [table.id])).rows[0].token
  slot = { id: 0, name: `ห่อกลับ P${tag}` }
  slot.id = await make(slot.name, 'takeaway')
  const row = (
    await db.query(
      `select i.id as item_id, v.id as variant_id from public.menu_variants v join public.menu_items i on i.id = v.item_id
        where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
    )
  ).rows[0]
  tea = { item_id: Number(row.item_id), variant_id: Number(row.variant_id) }
  await db.query(`insert into public.bills (table_id, status, customer_label) values ($1, 'open', $2)`, [slot.id, LONG_LABEL])
  for (let i = 0; i < 3; i++) await order(slot.id, 20)
  for (let i = 0; i < 5; i++) await order(table.id, 2)
  waiter = await logIn(browser, 'waiter1')
  manager = await logIn(browser, 'manager1')
})

test.afterAll(async () => {
  for (const who of [waiter, manager]) await who?.context.close()
  if (!db) return
  await db.query(
    `select public.cancel_bill(b.id, 'e2e: left by look-waiter-phone', (select id from auth.users where email = 'noodle-shop+manager1@example.com'))
       from public.bills b where b.table_id = any($1) and b.status = 'open'`,
    [[table.id, slot.id]],
  )
  await db.query('update public.tables set is_active = false where id = any($1)', [[table.id, slot.id]])
  await db.end()
})

test('1. the tables: the same look for the waiter and the manager', async () => {
  for (const [who, page] of [['waiter', waiter.page], ['manager', manager.page]] as const) {
    await page.goto('/waiter')
    await online(page)
    for (const width of WIDTHS) {
      await size(page, width)
      const at = `${who} ${width}px`
      await whiteHead(page, '.wt-header')
      const mascot = page.locator('.wt-header img')
      const box = (await mascot.boundingBox())!
      expect([box.width, box.height, await css(mascot, 'border-top-left-radius')], at).toEqual([46, 46, '50%'])
      await expect(page.locator('.wt-header').getByRole('heading', { level: 1, name: 'เด็กเสิร์ฟ' })).toBeVisible()
      await expect(page.locator('.wt-hello')).toHaveCount(0)
      const signOut = page.locator('.wt-header').getByRole('button', { name: 'ออกจากระบบ' })
      if (who === 'waiter') {
        await expect(page.locator('.wt-user')).toHaveText('เด็กเสิร์ฟ 1')
        expect(await css(signOut, 'border-top-color')).toBe(GREEN)
      } else {
        await expect(signOut).toHaveCount(0)
        await expect(page.locator('.wt-user')).toHaveCount(0)
      }

      for (const id of [table.id, slot.id]) await softCard(card(page, id))
      await softCard(page.locator('.wt-free-btn'))
      const open = page.locator('.wt-takeaway-open')
      expect([await css(open, 'background-color'), await css(open, 'color')], at).toEqual([GREEN, WHITE])
      expect(parseFloat(await css(open, 'border-top-left-radius'))).toBeGreaterThanOrEqual(20)
      await tall(page.locator('.wt-takeaway-open, .wt-free-btn'), 56)
      await expect(card(page, slot.id).locator('.wt-card-label')).toHaveText(LONG_LABEL)
      await nothingCut(page, at)
      const columns = (await css(page.locator('.wt-cards'), 'grid-template-columns')).split(' ').length
      expect(columns, at).toBe(width < 768 ? 1 : width === 768 ? 2 : 3)

      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      if (who === 'manager') {
        const last = (await page.locator('main :is(a, button)').last().boundingBox())!
        expect(last.y + last.height, at).toBeLessThanOrEqual((await page.locator('.nb').boundingBox())!.y)
      }
      await page.evaluate(() => window.scrollTo(0, 0))
    }
    await size(page, 390)
  }
})

test('2. a new order: a line and words; offline: grey and dashed under a red bar', async () => {
  for (const { page } of [waiter, manager]) {
    await page.goto('/waiter')
    await online(page)
  }
  await customerOrder()
  for (const { page, context } of [waiter, manager]) {
    const mine = card(page, table.id)
    await expect(mine).toHaveClass(/wt-card--new/, { timeout: 20_000 })
    expect([await css(mine, 'border-top-color'), await css(mine, 'border-top-width')]).toEqual([ORANGE, '4px'])
    await expect(mine.locator('.wt-tag--new')).toBeVisible()
    await nothingCut(page, 'a new order')
    expect(await lowContrast(page)).toEqual([])

    await context.setOffline(true)
    await expect(page.locator('.wt-main--stale')).toBeVisible({ timeout: 20_000 })
    for (const id of [table.id, slot.id]) {
      expect(await css(card(page, id), 'border-top-style')).toBe('dashed')
      expect(await css(card(page, id), 'border-top-color')).not.toBe(NONE)
      expect(await css(card(page, id), 'filter')).toBe('grayscale(1)')
    }
    expect(await css(page.locator('.wt-banner'), 'background-color')).toBe(RED)
    expect(await css(page.locator('.wt-live--off'), 'background-color')).toBe(RED)
    await whiteHead(page, '.wt-header')
    expect(await lowContrast(page)).toEqual([])
    await context.setOffline(false)
    await expect(page.locator('.wt-main--stale')).toHaveCount(0, { timeout: 45_000 })
  }
})

test('3. a table: white head and cards, the total stays, the two buttons', async () => {
  for (const { page } of [waiter, manager]) {
    await page.goto(`/waiter/table/${table.id}`)
    await expect(page.locator('.wt-total')).toBeVisible({ timeout: 30_000 })
    await online(page)
    for (const width of WIDTHS) {
      await size(page, width)
      await whiteHead(page, '.wt-header')
      await expect(page.locator('.wt-back')).toHaveText('‹ ทุกโต๊ะ')
      await softCard(page.locator('.wt-totalbox'))
      await softCard(page.locator('.wt-round'))
      await nothingCut(page, `table ${width}px`)
      const [cancel, pay] = [page.locator('.wt-btn--danger-soft'), page.locator('.wt-paybar-go')]
      expect([await css(cancel, 'background-color'), await css(cancel, 'color'), await css(cancel, 'border-top-color')]).toEqual([RED_BG, RED, NONE])
      expect(await css(pay, 'background-color')).toBe(GREEN)
      expect(await css(page.locator('.wt-orderbar'), 'background-color')).toBe(WHITE)
      await expect(page.locator('.wt-orderbar-row > *')).toHaveText(['สั่งเพิ่ม', /^เก็บเงิน /])
      await tall(page.locator('.wt-orderbar-row > *'), 52)
      await tall(cancel, 44)

      await page.evaluate(() => window.scrollTo(0, 400))
      const total = (await page.locator('.wt-totalbox').boundingBox())!
      const above = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--wa-h')) || 0)
      expect(Math.abs(total.y - above)).toBeLessThan(1)
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      const last = (await page.locator('.wt-round').last().boundingBox())!
      expect(last.y + last.height).toBeLessThanOrEqual((await page.locator('.wt-orderbar').boundingBox())!.y)
      await page.evaluate(() => window.scrollTo(0, 0))
    }
    await size(page, 390)
    expect(await lowContrast(page)).toEqual([])
  }

  const { page, context } = waiter
  await context.setOffline(true)
  await expect(page.locator('.wt-main--stale')).toBeVisible({ timeout: 20_000 })
  for (const part of ['.wt-totalbox', '.wt-round']) {
    expect(await css(page.locator(part), 'border-top-style')).toBe('dashed')
    expect(await css(page.locator(part), 'border-top-color')).not.toBe(NONE)
  }
  await context.setOffline(false)
  await expect(page.locator('.wt-main--stale')).toHaveCount(0, { timeout: 45_000 })
})

test('4. the order pages: white head on the menu, the dish and the cart; the menu as it was', async ({ browser }) => {
  const { page } = waiter
  const customer = await browser.newPage({ viewport: { width: 390, height: 844 } })
  await customer.goto(`/t/${table.token}`)
  await expect(customer.locator('.cm-tab').first()).toBeVisible({ timeout: 20_000 })
  await expect(customer.locator('.cm-header')).toHaveCSS('background-color', GREEN)
  const look = (p: Page) =>
    p.evaluate(() =>
      ['.cm-search', '.cm-tab', '.cm-card', '.cm-section-head', '.cm-find'].map((s) => {
        const c = getComputedStyle(document.querySelector(s)!)
        // the customer's search box is less wide: "ดูบิล" is beside it
        return [s, c.color, c.backgroundColor, c.borderRadius, c.boxShadow, s === '.cm-search' ? '' : c.width, c.height, c.margin, c.padding].join('|')
      }),
    )

  for (const start of [`/waiter/table/${table.id}/order`, `/waiter/table/${slot.id}/order`]) {
    await page.goto(start)
    await expect(page.locator('.cm-tab').first()).toBeVisible({ timeout: 20_000 })
    expect(await look(page)).toEqual(await look(customer))
    for (const width of WIDTHS) {
      await size(page, width)
      await whiteHead(page, '.wo-header')
      await nothingCut(page, `${start} ${width}px`)
    }
    await size(page, 390)
    expect(await css(page.locator('.wo-title'), 'color')).not.toBe(WHITE)
  }

  // a dish has no head, only its picture and the round way back
  await page.goto(`/waiter/table/${slot.id}/order/item/${tea.item_id}`)
  await expect(page.locator('.cd-back')).toBeVisible()
  await expect(page.locator('header')).toHaveCount(0)
  await page.getByRole('button', { name: /ใส่ตะกร้า/ }).click()
  for (const width of WIDTHS) {
    await size(page, width)
    await page.goto(`/waiter/table/${slot.id}/order/cart`)
    await expect(page.locator('.cc-total')).toHaveText('25 บาท')
    await whiteHead(page, '.cm-header')
    await nothingCut(page, `cart ${width}px`)
  }
  await size(page, 390)

  // a new takeaway
  await page.goto('/waiter')
  await page.locator('.wt-takeaway-open').click()
  await page.getByRole('dialog').getByRole('textbox').fill('คุณเอ')
  await page.getByRole('dialog').getByRole('button').last().click()
  await expect(page.locator('.wo-title')).toBeVisible()
  await whiteHead(page, '.wo-header')
  await expect(page.locator('.wo-edit-label')).toBeVisible()

  await customer.goto(`/t/${table.token}/cart`)
  await expect(customer.locator('.cm-header')).toBeVisible()
  await expect(customer.locator('.cm-header')).toHaveCSS('background-color', GREEN)
  await customer.context().close()
})

test('5. the sheets and the sound bar; the QR as it was; the paid bill', async () => {
  const { page } = waiter
  await page.goto(`/waiter/table/${table.id}`)
  await online(page)
  const sheet = page.getByRole('dialog')
  const soft = async (what: string) => {
    await expect(sheet).toBeVisible()
    expect(await css(sheet, 'border-top-left-radius'), what).toBe('30px')
    await nothingCut(page, what)
    await tall(sheet.locator('button'), 44)
    expect(await lowContrast(page), what).toEqual([])
  }
  await expect(page.locator('.wn')).toBeVisible()
  expect(parseFloat(await css(page.locator('.wn-btn'), 'border-top-left-radius'))).toBeGreaterThanOrEqual(14)

  await page.locator('.wt-btn--danger-soft').first().click()
  await soft('cancel')
  await page.keyboard.press('Escape')

  await page.locator('.wt-paybar-go').click()
  await soft('method')
  await sheet.getByRole('button', { name: 'โอน (พร้อมเพย์)', exact: true }).click()
  const qr = sheet.locator('.wt-qr')
  await expect(qr).toBeVisible()
  await soft('transfer')
  for (const width of [360, 390]) {
    await size(page, width)
    const box = (await qr.boundingBox())!
    expect([box.width, box.height]).toEqual([240, 240])
  }
  expect([await css(qr, 'background-color'), await css(qr, 'border-radius'), await css(qr, 'padding')]).toEqual([WHITE, '0px', '0px'])
  expect(await css(sheet.locator('.wt-qr-frame'), 'padding')).toBe('0px')
  await page.keyboard.press('Escape')

  await page.locator('.wt-paybar-go').click()
  await sheet.getByRole('button', { name: 'เงินสด', exact: true }).click()
  await soft('cash')
  await sheet.locator('#wt-cash-input').fill('1000')
  await sheet.getByRole('button', { name: /^ยืนยันรับเงิน/ }).click()
  await expect(page).toHaveURL(/\/waiter\/bill\/\d+$/)
  await expect(page.locator('.wt-paid-bar')).toBeVisible()
  await online(page)
  for (const width of WIDTHS) {
    await size(page, width)
    await whiteHead(page, '.wt-header')
    await softCard(page.locator('.wt-round'))
    await nothingCut(page, `bill ${width}px`)
  }
  await size(page, 390)
  expect(await lowContrast(page)).toEqual([])
  await page.locator('.wt-receipt-btn').click()
  await expect(sheet.locator('.wt-qr')).toBeVisible()
  await soft('receipt')
  expect((await sheet.locator('.wt-qr').boundingBox())!.width).toBe(240)
  await page.keyboard.press('Escape')
})

test('6. focus is seen; prefers-reduced-motion: nothing moves', async () => {
  const { page } = waiter
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/waiter')
  await online(page)
  for (const part of ['.wt-signout', '.wt-card', '.wt-takeaway-open', '.wt-free-btn']) {
    await page.locator(part).first().focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(page.locator(part).first()).toBeFocused()
    expect([await css(page.locator(part), 'outline-style'), await css(page.locator(part), 'outline-width')], part).toEqual(['solid', '3px'])
  }
  const moving = await page.evaluate(() =>
    [...document.querySelectorAll('.wt *')].filter((e) => {
      const s = getComputedStyle(e)
      return s.animationName !== 'none' || s.transitionDuration.split(', ').some((d) => d !== '0s' && s.transitionProperty !== 'none')
    }).length,
  )
  expect(moving).toBe(0)
  await page.emulateMedia({ reducedMotion: null })
})

test('7. from 1080px and on the pages of the others: as before', async () => {
  const { page } = manager
  await size(page, 1080)
  await page.goto('/waiter')
  await online(page)
  expect(await css(page.locator('.wt-tables > .wt-header'), 'background-color')).toBe(NONE)
  await expect(page.locator('.wt-header img')).toHaveCount(0)
  await expect(page.locator('.wt-hello')).toBeVisible()
  expect(await css(page.locator('.wt-takeaway-open'), 'background-color')).toBe(GREEN)
  expect(await css(card(page, slot.id), 'border-top-left-radius')).toBe('28px')
  await page.goto(`/waiter/table/${slot.id}`)
  await expect(page.locator('.wt-billcard')).toBeVisible({ timeout: 20_000 })
  expect(await css(page.locator('.wt-billcard .wt-title'), 'color')).toBe(WHITE)
  await page.locator('.wt-paybar-go').click()
  expect(await css(page.getByRole('dialog'), 'border-top-left-radius')).toBe('18px')
  await page.keyboard.press('Escape')

  await size(page, 390)
  await page.goto('/manager/menu')
  await page.locator('.mg-edit').first().click()
  expect(await css(page.getByRole('dialog'), 'border-top-left-radius')).toBe('18px')
  await waiter.page.goto('/manager')
  await expect(waiter.page.getByRole('heading', { name: 'ไม่มีสิทธิ์เข้าหน้านี้' })).toBeVisible()
  expect(await css(waiter.page.locator('.wt-header'), 'background-color')).toBe(WHITE)
})
