// T7.7 part 3 (C14): the customer's bill page after payment, in a real browser
// (390px) against the LOCAL Supabase stack. Run: npm run test:e2e
// Before: npm run db:reset && npm run dev:users
//
//   1. an open bill; the waiter takes the money; without a tap the page shows
//      "ชำระแล้ว · HH:MM" and "ดูใบเสร็จ" (the 20 s poll), then stops asking;
//      the token is only in that link's href (not in storage, console, title,
//      URL); the link opens the receipt
//   2. after 15 minutes: "ยังไม่มีรายการที่สั่ง" as before
//   3. a new bill: the bill, no link; its payment voided: no link
//   4. a database without the "receipt" key: "โหลดบิลไม่สำเร็จ", no link
// Money: ชาไทย 25 (SPEC.md 6.5). Screenshot: out/t77-390-8-bill-paid.png.

/// <reference lib="dom" />

import { expect, test, type Page } from '@playwright/test'
import pg from 'pg'

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const BILL_RPC = '**/rest/v1/rpc/customer_get_bill'
const EMPTY = 'ยังไม่มีรายการที่สั่ง'
const PAID = /^ชำระแล้ว · \d\d:\d\d$/

type Table = { id: number; token: string }

let db: pg.Client
const madeTables: number[] = []
let tea: { item_id: number; variant_id: number }
let waiter: string
let manager: string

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

async function newTable(): Promise<Table> {
  const name = `โต๊ะ C${Date.now().toString(36).slice(-4)}${madeTables.length}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9800) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token }
}

async function order(table: Table): Promise<void> {
  await db.query('select public.place_order($1, $2::jsonb, $3::uuid)', [
    table.id,
    JSON.stringify([{ ...tea, options: [], quantity: 1 }]),
    waiter,
  ])
}

async function pay(table: Table): Promise<{ payment: number; token: string }> {
  const bill = await oneRow<{ id: string }>(`select id from public.bills where table_id = $1 and status = 'open'`, [table.id])
  const paid = await oneRow<{ payment_id: string }>(
    `select payment_id from public.record_payment($1, 'cash', 25, $2::uuid, 25)`,
    [Number(bill.id), waiter],
  )
  const payment = Number(paid.payment_id)
  const row = await oneRow<{ token: string }>('select token from public.receipt_tokens where payment_id = $1', [payment])
  return { payment, token: row.token }
}

function receiptLink(page: Page) {
  return page.getByRole('link', { name: 'ดูใบเสร็จ', exact: true })
}

async function refresh(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'อัปเดต' }).click()
}

test.beforeAll(async () => {
  if (!dbUrl) throw new Error('Missing in .env: SUPABASE_DB_URL (see .env.example)')
  if (!isLocal(dbUrl)) throw new Error('Refusing to run: SUPABASE_DB_URL is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
    [],
  )
  tea = { item_id: Number(row.item_id), variant_id: Number(row.variant_id) }
  const staff = (role: string) =>
    oneRow<{ user_id: string }>('select user_id from public.staff where role = $1 and active order by user_id limit 1', [role])
  waiter = (await staff('waiter')).user_id
  manager = (await staff('manager')).user_id
})

test.afterAll(async () => {
  if (!db) return
  if (madeTables.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left over', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
      [madeTables, manager],
    )
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

test('1. paid: the card appears by itself, the polling stops, the token stays in the link, the link opens the receipt', async ({ page }) => {
  const consoleLines: string[] = []
  page.on('console', (m) => consoleLines.push(m.text()))
  let calls = 0
  page.on('request', (r) => {
    if (r.method() !== 'OPTIONS' && r.url().includes('/rest/v1/rpc/customer_get_bill')) calls++
  })
  const table = await newTable()
  await order(table)
  await page.goto(`/t/${table.token}/bill`)
  await expect(page.locator('.cb-total-value')).toHaveText('25 บาท')

  const paid = await pay(table)
  await expect(page.getByText(PAID)).toBeVisible({ timeout: 30_000 }) // one poll
  const link = receiptLink(page)
  await expect(link).toHaveAttribute('href', `/r/${paid.token}`)
  const box = await link.boundingBox()
  expect(box!.height).toBeGreaterThanOrEqual(44)
  await expect(page.getByText(EMPTY)).toHaveCount(0)
  await expect(page.locator('.cb-total-value')).toHaveCount(0)

  // no more requests once the receipt is here
  const seen = calls
  await page.waitForTimeout(22_000)
  expect(calls).toBe(seen)

  const exposed = await page.evaluate(() => {
    const parts = [document.documentElement.outerHTML, location.href, document.title]
    for (const s of [localStorage, sessionStorage]) {
      for (let i = 0; i < s.length; i++) parts.push(`${s.key(i)}=${s.getItem(s.key(i) ?? '')}`)
    }
    return parts.join('\n')
  })
  expect(exposed.split(paid.token)).toHaveLength(2) // the href only
  expect(consoleLines.join('\n')).not.toContain(paid.token)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
  await page.screenshot({ path: 'out/t77-390-8-bill-paid.png', animations: 'disabled' })

  await link.click()
  await expect(page).toHaveURL(new RegExp(`/r/${paid.token}$`))
  await expect(page.locator('main')).toContainText('ยอดรวม 25 บาท')
  await page.goBack()
  await expect(page.getByText(PAID)).toBeVisible()
})

test('2. after 15 minutes the page is the empty bill, as before', async ({ page }) => {
  const table = await newTable()
  await order(table)
  const paid = await pay(table)
  await page.goto(`/t/${table.token}/bill`)
  await expect(receiptLink(page)).toBeVisible()
  await db.query(`update public.receipt_tokens set created_at = now() - interval '16 minutes' where payment_id = $1`, [paid.payment])
  await refresh(page)
  await expect(page.getByText(EMPTY)).toBeVisible()
  await expect(receiptLink(page)).toHaveCount(0)
})

test('3. a new bill shows the bill and no link; a voided payment gives no link', async ({ page }) => {
  const table = await newTable()
  await order(table)
  await pay(table)
  await order(table)
  await page.goto(`/t/${table.token}/bill`)
  await expect(page.locator('.cb-total-value')).toHaveText('25 บาท')
  await expect(receiptLink(page)).toHaveCount(0)

  const second = await pay(table)
  await db.query('select public.void_payment($1, $2, $3::uuid)', [second.payment, 'e2e: กดผิด', manager])
  await refresh(page)
  await expect(page.locator('.cb-total-value')).toHaveText('25 บาท')
  await expect(receiptLink(page)).toHaveCount(0)
})

test('4. an answer without the "receipt" key (an older database) is a failed load', async ({ page }) => {
  const table = await newTable()
  await page.route(BILL_RPC, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ bill: null }) }),
  )
  await page.goto(`/t/${table.token}/bill`)
  await expect(page.getByRole('button', { name: 'โหลดบิลไม่สำเร็จ แตะเพื่อลองใหม่' })).toBeVisible()
  await expect(receiptLink(page)).toHaveCount(0)
})
