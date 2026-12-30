// How "ของเพิ่ม" and the waiter screen are laid out, in a real browser against
// the LOCAL stack. Run: npm run test:e2e (local only).
// Before: npm run db:reset && npm run dev:users
//
//   1. "ของเพิ่ม": the boxes, their groups and rows; columns in line; nothing
//      cut or over another at 360-1536px
//   2. the rows' words: price, cost, closed; the last changes are in the sheet;
//      the filters; no connection
//   3. the table cards: three rows, no hole; the order of the page
//   4. a new order: its tag stands on the edge and over no other card
//   5. the bill: one line for number, name, price and "ยกเลิก"; prices in line,
//      also of a cancelled dish and on the bill page
//
// The answers of the menu and costs are changed on their way (test 1-2), so no
// price or cost in the database is touched.

/// <reference lib="dom" />

import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))
const PASSWORD = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const WIDTHS = [360, 390, 768, 1080, 1280, 1536]
const LONG_LABEL = 'คุณสมชายใจดีมากมาย ตึกเอ'
const LONG_DISH = 'ก๋วยเตี๋ยวไก่ตุ๋นมะระน้ำข้นพิเศษใส่ทุกอย่าง'

type Option = { option_id: number; name: string; price_delta: number; is_available: boolean; needs_confirm: boolean; last_change: unknown }
type Group = { name: string; min_select: number; item_count: number; needs_confirm: boolean; options: Option[] }
type Who = { context: BrowserContext; page: Page }

let db: pg.Client
let manager: Who
let waiter: Who
let table = { id: 0, name: '' }
let slot = { id: 0, name: '' }
let plain = { id: 0, name: '' } // a takeaway slot whose name does not say so
let groups: Group[] = []

test.use({ actionTimeout: 10_000, navigationTimeout: 15_000 })

/** The window, and the layout for it: React changes the parts at 1080px a moment later. */
async function size(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: width < 768 ? 844 : 900 })
  await page.waitForFunction((wide) => !document.querySelector('.wt') || !!document.querySelector('[data-wide]') === wide, width >= 1080)
}
const box = async (at: Locator) => (await at.boundingBox())!
const card = (page: Page, id: number) => page.locator(`a.wt-card[data-table-id="${id}"]`)
const online = (page: Page) => expect(page.locator('.wt-live--on').first()).toBeVisible({ timeout: 30_000 })
const middle = (b: { y: number; height: number }) => b.y + b.height / 2

async function logIn(browser: Browser, who: string): Promise<Who> {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, locale: 'th-TH' })
  const page = await context.newPage()
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(`noodle-shop+${who}@example.com`)
  await page.getByLabel('รหัสผ่าน').fill(PASSWORD)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page).not.toHaveURL(/\/login$/)
  return { context, page }
}

/** Sideways scroll, texts wider than their box, buttons under 44px, and low contrast inside `root`. */
async function problems(page: Page, root: string): Promise<string[]> {
  return page.evaluate((root) => {
    const bad: string[] = []
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth) bad.push('the page scrolls sideways')
    const parse = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number)
    const light = (c: number[]) => {
      const [x, y, z] = c.slice(0, 3).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
      return 0.2126 * x + 0.7152 * y + 0.0722 * z
    }
    for (const part of document.querySelectorAll(root)) {
      const outer = part.getBoundingClientRect()
      const texts: { text: string; r: DOMRect }[] = []
      const walk = document.createTreeWalker(part, NodeFilter.SHOW_TEXT)
      while (walk.nextNode()) {
        const text = walk.currentNode.textContent?.trim()
        const at = walk.currentNode.parentElement!
        if (!text || !at.checkVisibility({ visibilityProperty: true })) continue
        const range = document.createRange()
        range.selectNodeContents(walk.currentNode)
        for (const r of range.getClientRects()) {
          if (r.left < outer.left - 1 || r.right > outer.right + 1) bad.push(`${text}: outside`)
          // half the line only: Thai marks reach into the next line's box
          texts.push({ text, r: new DOMRect(r.x + 1, r.y + r.height * 0.3, r.width - 2, r.height * 0.4) })
        }
        let behind: Element | null = at
        while (behind && (parse(getComputedStyle(behind).backgroundColor)[3] ?? 1) < 1) behind = behind.parentElement
        const [a, b] = [light(parse(getComputedStyle(at).color)), light(behind ? parse(getComputedStyle(behind).backgroundColor) : [255, 255, 255])]
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
        if (ratio < 4.5) bad.push(`${text}: ${ratio.toFixed(2)}:1`)
      }
      for (const [i, a] of texts.entries()) {
        for (const b of texts.slice(i + 1)) {
          if (a.r.left < b.r.right && b.r.left < a.r.right && a.r.top < b.r.bottom && b.r.top < a.r.bottom) bad.push(`"${a.text}" over "${b.text}"`)
        }
      }
      for (const b of part.querySelectorAll<HTMLElement>('button, a')) {
        const r = b.getBoundingClientRect()
        if (r.height > 0 && r.height < 43.9) bad.push(`${b.textContent}: ${r.height}px high`)
      }
    }
    return [...new Set(bad)]
  }, root)
}

test.beforeAll(async ({ browser }) => {
  if (!['localhost', '127.0.0.1'].includes(new URL(dbUrl).hostname)) throw new Error('Refusing to run: Supabase is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  const one = async (sql: string, args: unknown[]) => Number((await db.query(sql, args)).rows[0].id)
  const tag = Date.now().toString(36).slice(-4)
  const make = async (name: string, kind: string) => ({
    id: await one('insert into public.tables (name, kind, sort_order) values ($1, $2, 9800) returning id', [name, kind]),
    name,
  })
  table = await make(`โต๊ะ D${tag}`, 'dine_in')
  slot = await make(`ห่อกลับ D${tag}`, 'takeaway')
  plain = await make(`ช่อง D${tag}`, 'takeaway')
  await make(`โต๊ะ E${tag}`, 'dine_in') // free
  const by = (await db.query(`select id from auth.users where email = 'noodle-shop+waiter1@example.com'`)).rows[0].id
  const dish = async (order: number, name: string, quantity: number, price: number, note: string | null) => {
    const id = await one(
      `insert into public.order_items (order_id, item_name, variant_name, quantity, dining, note) values ($1, $2, 'ราคาเดียว', $3, 'dine_in', $4) returning id`,
      [order, name, quantity, note],
    )
    await db.query(
      `insert into public.order_item_prices (order_item_id, quantity, unit_price, line_total, price_detail)
       values ($1, $2::int, $3::int, $2::int * $3::int, jsonb_build_object('variant', jsonb_build_object('name', 'x', 'price', $3::int)))`,
      [id, quantity, price],
    )
    return id
  }
  const bill = async (id: number, label: string | null) => one(`insert into public.bills (table_id, status, customer_label) values ($1, 'open', $2) returning id`, [id, label])
  const order = async (id: number) => one(`insert into public.orders (bill_id, source) values ($1, 'customer') returning id`, [id])
  const cancel = async (item: number) => {
    await db.query('begin')
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [by])
    await db.query('set local role authenticated')
    await db.query(`select public.staff_cancel_order_item($1, 'ลูกค้าเปลี่ยนใจ')`, [item])
    await db.query('commit')
  }

  const first = await order(await bill(table.id, null))
  await dish(first, LONG_DISH, 12, 115, 'ไม่เผ็ด ไม่ใส่ถั่วงอก แยกน้ำ')
  await dish(first, 'ชาไทย', 1, 25, null)
  await cancel(await dish(first, 'น้ำลำไย', 2, 25, null))
  const second = await order((await db.query(`select id from public.bills where table_id = $1`, [table.id])).rows[0].id)
  await dish(second, 'น้ำเปล่า', 1, 10, null)
  await db.query(`update public.orders set kitchen_status = 'cooking' where id = $1`, [second])
  await dish(await order(await bill(slot.id, LONG_LABEL)), 'ชาไทย', 1, 25, null)
  await dish(await order(await bill(plain.id, 'คุณเอ')), 'ชาไทย', 1, 25, null)

  manager = await logIn(browser, 'manager1')
  waiter = await logIn(browser, 'waiter1')
})

test.afterAll(async () => {
  for (const who of [manager, waiter]) await who?.context.close()
  if (!db) return
  await db.query('rollback').catch(() => {})
  const ids = [table.id, slot.id, plain.id]
  await db.query(
    `select public.cancel_bill(b.id, 'e2e: left by tidy', (select id from auth.users where email = 'noodle-shop+manager1@example.com'))
       from public.bills b where b.table_id = any($1) and b.status = 'open'`,
    [ids],
  )
  await db.query('update public.tables set is_active = false where sort_order = 9800')
  await db.end()
})

const twoPrices = (g: Group) => !g.needs_confirm && g.options.length > 1 && g.options.slice(0, 2).every((o) => o.price_delta > 0)

/** /manager/menu > ของเพิ่ม with: a cost, a cost on something free, a closed option, a hidden group, a long name. */
async function openExtras(page: Page): Promise<void> {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  const last = { by_name: 'ผู้จัดการ 1', at: '2026-12-20T09:30:00+07:00' }
  let paid = 0
  let free = 0
  await page.route('**/rest/v1/rpc/manager_get_menu', async (route) => {
    const answer = await route.fetch()
    const body = await answer.json()
    groups = body.option_groups
    const paidGroup = groups.find(twoPrices)!
    const freeGroup = groups.find((g) => !g.needs_confirm && g.options.length > 2 && g.options.every((o) => o.price_delta === 0))!
    paidGroup.options[0].last_change = last
    paid = paidGroup.options[0].option_id
    free = freeGroup.options[0].option_id
    freeGroup.options[1].is_available = false
    groups.at(-1)!.needs_confirm = true
    await route.fulfill({ response: answer, json: body })
  })
  await page.route('**/rest/v1/rpc/manager_get_costs', async (route) => {
    const answer = await route.fetch()
    const body = await answer.json()
    await expect.poll(() => paid).toBeGreaterThan(0)
    for (const o of body.options) {
      Object.assign(o, { cost: null, profit: null, last_change: null })
      if (o.option_id === paid) Object.assign(o, { cost: 8, profit: 7, last_change: last })
      if (o.option_id === free) Object.assign(o, { cost: 3, profit: -3 })
    }
    await route.fulfill({ response: answer, json: body })
  })
  await page.goto('/manager/menu')
  await page.getByRole('group', { name: 'หมวด', exact: true }).getByRole('button', { name: 'ของเพิ่ม' }).click()
  await expect(page.locator('.mg-extras').first()).toBeVisible({ timeout: 20_000 })
}

const paidGroups = () => groups.filter((g) => !g.needs_confirm && g.options.some((o) => o.price_delta > 0))
const freeGroups = () => groups.filter((g) => !g.needs_confirm && g.options.every((o) => o.price_delta === 0))
const byCount = (list: Group[]) => list.map((g, i) => ({ g, i })).sort((a, b) => b.g.options.length - a.g.options.length || a.i - b.i).map(({ g }) => g.name)

test('1. "ของเพิ่ม": three boxes, whole groups, columns in line', async () => {
  const { page } = manager
  await size(page, 1280)
  await openExtras(page)
  const boxes = page.locator('.mg-extras')
  await expect(boxes.getByRole('heading', { level: 2 })).toHaveText(['คิดเงินเพิ่ม', 'ไม่คิดเงิน', 'ลูกค้ายังไม่เห็น'])
  await expect(boxes.nth(0).getByRole('heading', { level: 3 })).toHaveText(byCount(paidGroups()))
  await expect(boxes.nth(1).getByRole('heading', { level: 3 })).toHaveText(byCount(freeGroups()))
  for (const g of groups) {
    const part = page.getByRole('region', { name: g.name, exact: true })
    await expect(part.locator('.mg-opt-name')).toHaveText(g.options.map((o) => o.name))
    await expect(part.locator('.mg-extras-used')).toHaveText(`ใช้กับ ${g.item_count} เมนู${g.min_select > 0 ? ' · บังคับเลือก' : ''}`)
  }

  for (const width of WIDTHS) {
    await size(page, width)
    await expect(page.locator('nav.wv')).toHaveCount(width >= 1080 ? 1 : 0)
    const [a, b, c] = await Promise.all([0, 1, 2].map((i) => box(boxes.nth(i))))
    if (width >= 1080) {
      expect(Math.abs(a.y - b.y), `${width}px: side by side`).toBeLessThan(1)
      expect(b.x).toBeGreaterThan(a.x + a.width)
    } else expect(b.y, `${width}px: one under the other`).toBeGreaterThan(a.y + a.height)
    expect(c.y).toBeGreaterThanOrEqual(Math.max(a.y + a.height, b.y + b.height))

    const rows = await boxes.evaluateAll((all) =>
      all.map((part) =>
        [...part.querySelectorAll('.mg-opt')].map((row) => {
          const r = (s: string) => row.querySelector(s)?.getBoundingClientRect() ?? null
          const [name, price, edit, on] = [r('.mg-opt-name')!, r('.mg-opt-price'), r('.mg-edit')!, r('.mg-switch')!]
          return {
            text: row.textContent,
            height: row.getBoundingClientRect().height,
            plain: !row.querySelector('.mg-badge, .mg-hidden'),
            lines: name.height,
            edit: [edit.left, edit.width],
            on: [on.left, on.width],
            price: price && [price.right, price.top + price.height / 2 - name.top - name.height / 2, price.left - name.right],
          }
        }),
      ),
    )
    for (const part of rows) {
      for (const row of part) {
        expect([row.edit, row.on], `${width}px ${row.text}`).toEqual([part[0].edit, part[0].on])
        if (row.plain && width >= 390) {
          expect(row.height, `${width}px ${row.text}`).toBeGreaterThanOrEqual(56)
          expect(row.height, `${width}px ${row.text}`).toBeLessThanOrEqual(72)
        }
        if (row.price && width >= 1080) expect(row.price[0]).toBeCloseTo(part.find((r) => r.price)!.price![0], 0)
        if (row.price && width < 1080 && width >= 390) {
          expect(Math.abs(row.price[1]), `${width}px ${row.text}: one line`).toBeLessThan(6)
          expect(row.price[2]).toBeLessThan(14)
        }
      }
    }
    expect(await problems(page, '.mg-extras'), `${width}px`).toEqual([])
  }
})

test('2. "ของเพิ่ม": the words of a row, the sheet, the filters, no connection', async () => {
  const { page, context } = manager
  await size(page, 390)
  await openExtras(page)
  const row = (o: Option) => page.locator('.mg-opt').filter({ has: page.getByRole('switch', { name: new RegExp(`^เปิดขาย .*${o.name.replace(/[()]/g, '\\$&')}$`) }) })
  const paidGroup = groups.find(twoPrices)!
  const [withCost, without] = [paidGroup.options[0], paidGroup.options[1]]
  await expect(row(withCost).first().locator('.mg-opt-price')).toHaveText(`+${withCost.price_delta} บาท`)
  await expect(row(withCost).first()).toContainText('ทุน 8 · กำไร 7')
  await expect(page.locator('.mg-extras')).not.toContainText(['แก้ล่าสุด', 'แก้ล่าสุด', 'แก้ล่าสุด'])
  const none = row(without).first().locator('.mg-cost--none')
  await expect(none).toHaveText('ยังไม่ใส่ต้นทุน')
  await expect(none).toHaveCSS('color', 'rgb(154, 63, 14)')

  const freeGroup = groups.find((g) => !g.needs_confirm && g.options.length > 2 && g.options.every((o) => o.price_delta === 0))!
  const part = page.getByRole('region', { name: freeGroup.name, exact: true })
  await expect(part.locator('.mg-opt-price')).toHaveCount(0)
  await expect(part.locator('.mg-cost')).toHaveText(['ทุน 3 · กำไร −3'])
  await expect(part.locator('.mg-opt').nth(1)).toContainText('ปิดอยู่ (ลูกค้าเห็นว่าหมด)')
  await expect(part.getByRole('switch').nth(1)).toHaveAttribute('aria-checked', 'false')

  const edit = page.getByRole('button', { name: `ราคา / ทุน ${paidGroup.name} ${withCost.name}`, exact: true })
  await expect(edit).toHaveText('แก้')
  await edit.click()
  const sheet = page.getByRole('dialog')
  await expect(sheet).toContainText('แก้ล่าสุด: ผู้จัดการ 1')
  await expect(sheet).toContainText('แก้ต้นทุนล่าสุด: ผู้จัดการ 1')
  await page.keyboard.press('Escape')

  // both kinds found: the dishes first, then the boxes
  await page.getByRole('searchbox').fill('ไข่')
  await expect(page.locator('.mg-card').first()).toBeVisible()
  const lastDish = await box(page.locator('.mg-card').last())
  expect((await box(page.locator('.mg-extras').first())).y).toBeGreaterThan(lastDish.y + lastDish.height - 1)
  await page.getByRole('searchbox').fill('')
  await page.getByRole('checkbox', { name: 'เฉพาะที่ปิด' }).check()
  await expect(page.locator('.mg-opt')).toHaveCount(1)
  await page.getByRole('checkbox', { name: 'เฉพาะที่ปิด' }).uncheck()

  await context.setOffline(true)
  await expect(page.locator('.wt-banner')).toBeVisible()
  await expect(edit).toBeDisabled()
  await expect(page.locator('.mg-extras').first()).toHaveCSS('filter', 'grayscale(1)')
  await context.setOffline(false)
  await expect(page.locator('.wt-banner')).toHaveCount(0)
  await page.unrouteAll({ behavior: 'ignoreErrors' })
})

test('3. the cards: three rows and no hole; free tables; the takeaway strip', async () => {
  for (const { page } of [waiter, manager]) {
    await size(page, 1280)
    await page.goto('/waiter')
    await online(page)
    await expect(card(page, slot.id).locator('.wt-tag--takeaway')).toHaveCount(0)
    await expect(card(page, plain.id).locator('.wt-tag--takeaway')).toHaveText('ห่อกลับ')
    await expect(card(page, slot.id).locator('.wt-card-what')).toHaveText(`${LONG_LABEL} · 1 ชิ้น`)
    await expect(card(page, table.id).locator('.wt-card-what')).toHaveText('14 ชิ้น · ยกเลิก 2')

    for (const width of WIDTHS) {
      await size(page, width)
      const at = `${width}px`
      for (const id of [table.id, slot.id, plain.id]) {
        const part = (s: string) => box(card(page, id).locator(s))
        const [name, total, what, chips, time] = [await part('.wt-card-name'), await part('.wt-card-total'), await part('.wt-card-what'), await part('.wt-chips'), await part('.wt-card-time')]
        // the first lines: a long name has two
        expect(Math.abs(name.y - total.y), `${at}: name and total`).toBeLessThan(8)
        expect(what.y - (name.y + name.height), `${at}: no hole`).toBeLessThan(16)
        expect(time.y - Math.max(what.y + what.height, chips.y + chips.height), `${at}: no hole`).toBeLessThan(16)
        expect(time.height, `${at}: the times are one line`).toBeLessThan(44)
        const inside = total.x + total.width
        expect(chips.x + chips.width, `${at}: the chips end where the total does`).toBeCloseTo(inside, 0)
      }
      const list = (s: string) => page.locator(s).evaluateAll((all) => all.map((e) => e.getBoundingClientRect().toJSON() as DOMRect))
      const cards = await list('.wt-cards > li')
      const columns = [...new Set(cards.map((c) => c.left))].sort((a, b) => a - b)
      if (width >= 1080) {
        for (const c of cards) expect(c.width, at).toBeGreaterThanOrEqual(268)
        if (columns.length > 1) expect(columns[1] - columns[0] - cards[0].width, at).toBeCloseTo(16, 0)
      }
      const [open, free, away] = [await box(page.locator('.wt-cards')), await box(page.locator('.wt-free')), await box(page.locator('.wt-takeaway'))]
      expect(open.y + open.height, at).toBeLessThanOrEqual(free.y)
      expect(free.y + free.height, at).toBeLessThanOrEqual(away.y)

      const button = page.locator('.wt-free-btn').first()
      const [whole, left, right] = [await box(button), await box(button.locator('.wt-free-name')), await box(button.locator('.wt-free-go'))]
      expect(whole.height, at).toBeGreaterThanOrEqual(58)
      expect(whole.height, at).toBeLessThanOrEqual(68)
      expect(Math.abs(middle(left) - middle(right)), at).toBeLessThan(4)
      expect(right.x, at).toBeGreaterThan(left.x + left.width)
      const start = await box(page.locator('.wt-takeaway-open'))
      expect(start.width, `${at}: a button of a normal size`).toBeLessThan(220)
      if (width >= 390) {
        const heading = await box(page.locator('.wt-takeaway-heading'))
        expect(start.x, at).toBeGreaterThan(heading.x + heading.width)
      }
      const hello = page.locator('.wt-hello')
      await expect(hello).toHaveCount(width >= 1080 ? 1 : 0)
      if (width >= 1080) expect(Math.abs((await box(hello)).height - 92), at).toBeLessThan(6)
      expect(await problems(page, '.wt-card, .wt-free, .wt-takeaway, .wt-hello p'), at).toEqual([])
    }
  }
})

test('4. a new order: the tag on the edge, over no other card', async () => {
  const { page } = waiter
  await page.goto('/waiter')
  await online(page)
  await page.waitForTimeout(1_000)
  // every table has a new order: the tags are over the cards above and beside
  for (const id of [table.id, slot.id, plain.id]) {
    const bill = (await db.query(`select id from public.bills where table_id = $1 and status = 'open'`, [id])).rows[0].id
    await db.query('begin')
    const order = (await db.query(`insert into public.orders (bill_id, source) values ($1, 'customer') returning id`, [bill])).rows[0].id
    const item = (await db.query(`insert into public.order_items (order_id, item_name, variant_name, quantity) values ($1, 'ชาไทย', 'ราคาเดียว', 1) returning id`, [order])).rows[0].id
    await db.query(
      `insert into public.order_item_prices (order_item_id, quantity, unit_price, line_total, price_detail) values ($1, 1, 25, 25, '{"variant": {"name": "x", "price": 25}}'::jsonb)`,
      [item],
    )
    await db.query('commit')
  }
  for (const id of [table.id, slot.id, plain.id]) await expect(card(page, id)).toHaveClass(/wt-card--new/, { timeout: 20_000 })
  for (const width of WIDTHS) {
    await size(page, width)
    for (const id of [table.id, slot.id, plain.id]) {
      const [whole, tag] = [await box(card(page, id)), await box(card(page, id).locator('.wt-tag--new'))]
      expect(tag.y, `${width}px`).toBeLessThan(whole.y)
      expect(tag.y + tag.height).toBeGreaterThan(whole.y + 4)
      expect(tag.x).toBeGreaterThan(whole.x)
      expect(tag.x + tag.width / 2).toBeLessThan(whole.x + whole.width / 2)
      const others = await page.locator('.wt-card').evaluateAll((all, mine) => all.filter((e) => e.getAttribute('data-table-id') !== mine).map((e) => e.getBoundingClientRect().toJSON() as DOMRect), String(id))
      for (const o of others) {
        expect(tag.x < o.right && o.left < tag.x + tag.width && tag.y < o.bottom && o.top < tag.y + tag.height, `${width}px: over another card`).toBe(false)
      }
    }
    expect(await problems(page, '.wt-card'), `${width}px`).toEqual([])
  }
})

test('5. the bill: one line for each dish, the prices in line', async () => {
  const { page } = waiter
  await size(page, 1280)
  await page.goto(`/waiter/table/${table.id}`)
  await expect(page.locator('.wt-round').first()).toBeVisible({ timeout: 30_000 })
  const lines = () =>
    page.locator('.wt-item').evaluateAll((all) =>
      all.map((row) => {
        const r = (s: string) => row.querySelector(s)?.getBoundingClientRect().toJSON() as DOMRect | undefined
        // the first line of the name
        const name = document.createRange()
        name.selectNodeContents(row.querySelector('.wt-dish-name')!)
        return { text: row.textContent, qty: r('.wt-qty')!, name: name.getClientRects()[0].toJSON() as DOMRect, total: r('.wt-line-total')!, cancel: r('button'), note: r('.wt-note') }
      }),
    )
  const same = (rows: Awaited<ReturnType<typeof lines>>, at: string) => {
    for (const row of rows) {
      expect(row.total.right, `${at} ${row.text}`).toBeCloseTo(rows[0].total.right, 0)
      expect(Math.abs(middle(row.qty) - middle(row.total)), `${at} ${row.text}`).toBeLessThan(6)
      expect(Math.abs(middle(row.name) - middle(row.total)), `${at} ${row.text}`).toBeLessThan(6)
      if (row.cancel) {
        expect(row.cancel.height).toBeCloseTo(44, 0)
        expect(row.cancel.left).toBeGreaterThan(row.total.right)
        expect(Math.abs(middle(row.cancel) - middle(row.total)), `${at} ${row.text}`).toBeLessThan(4)
      }
      if (row.note) expect(row.note.top).toBeGreaterThanOrEqual(row.name.bottom - 2)
    }
  }
  for (const width of WIDTHS) {
    await size(page, width)
    const rows = await lines()
    expect(rows.filter((r) => r.cancel).length).toBe(rows.length - 1) // the cancelled one
    same(rows, `${width}px`)
    const soft = page.locator('.wt-item button').first()
    await expect(soft).toHaveCSS('background-color', 'rgb(251, 234, 234)')
    await expect(soft).toHaveCSS('color', 'rgb(142, 27, 27)')
    await expect(soft).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)')
    const whole = page.getByRole('button', { name: 'ยกเลิกทั้งรอบ' }).first()
    await expect(whole).toHaveCSS('border-top-color', 'rgb(142, 27, 27)')
    const second = page.locator('.wt-round').nth(1)
    const [head, title, status] = [await box(second.locator('.wt-round-head')), await box(second.locator('.wt-round-title')), await box(second.locator('.wt-status'))]
    expect(status.x + status.width, `${width}px: the status is right`).toBeCloseTo(head.x + head.width, 0)
    // on one line when both have room
    if (title.width + 10 + status.width <= head.width) expect(Math.abs(middle(title) - middle(status)), `${width}px`).toBeLessThan(6)
    expect(await problems(page, '.wt-round'), `${width}px`).toEqual([])
  }

  // read only: no button, no room kept for one
  await size(page, 390)
  const billId = Number((await db.query(`select id from public.bills where table_id = $1 and status = 'open'`, [table.id])).rows[0].id)
  await page.goto(`/waiter/bill/${billId}`)
  await expect(page.locator('.wt-round').first()).toBeVisible({ timeout: 30_000 })
  for (const width of WIDTHS) {
    await size(page, width)
    const rows = await lines()
    expect(rows.every((r) => !r.cancel)).toBe(true)
    same(rows, `bill ${width}px`)
    const round = await box(page.locator('.wt-round').first())
    expect(round.x + round.width - rows[0].total.right).toBeLessThan(24)
    expect(await problems(page, '.wt-round'), `bill ${width}px`).toEqual([])
  }
})
