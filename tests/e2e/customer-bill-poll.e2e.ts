// T7.7 part 3: the 20-second poll of the bill page is quiet,
// in a real browser (390px) against the LOCAL Supabase stack.
// Run: npm run test:e2e. Before: npm run db:reset && npm run dev:users
//
//   1. a second round arrives by the poll; "กำลังอัปเดต…" is never shown
//   2. after a failed load the poll never switches to "กำลังโหลด…", and the
//      bill appears once the network is back
// Money: ชาไทย 25 (SPEC.md 6.5).

/// <reference lib="dom" />

import { expect, test, type Page } from '@playwright/test'
import pg from 'pg'

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const BILL_RPC = '**/rest/v1/rpc/customer_get_bill'
const BUSY = ['กำลังอัปเดต…', 'กำลังโหลด…']

type Table = { id: number; token: string }

let db: pg.Client
const madeTables: number[] = []
let tea: { item_id: number; variant_id: number }
let waiter: string
let manager: string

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
  const name = `โต๊ะ P${Date.now().toString(36).slice(-4)}${madeTables.length}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9810) returning id`,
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

/** From now on, remembers every "busy" text the page shows, however briefly. */
async function watchBusy(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate((texts) => {
    const seen = new Set<string>()
    Object.assign(window, { seenBusy: seen })
    new MutationObserver(() => {
      for (const t of texts) if (document.body.textContent?.includes(t)) seen.add(t)
    }).observe(document.body, { subtree: true, childList: true, characterData: true })
  }, BUSY)
  return () => page.evaluate(() => [...(window as unknown as { seenBusy: Set<string> }).seenBusy])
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

test('1. the poll brings the second round without "กำลังอัปเดต…"', async ({ page }) => {
  const table = await newTable()
  await order(table)
  await page.goto(`/t/${table.token}/bill`)
  await expect(page.locator('.cb-total-value')).toHaveText('25 บาท')
  const busy = await watchBusy(page)

  await order(table)
  await expect(page.locator('.cb-total-value')).toHaveText('50 บาท', { timeout: 30_000 })
  expect(await busy()).toEqual([])
})

test('2. after a failed load the poll never shows "กำลังโหลด…", and recovers', async ({ page }) => {
  const table = await newTable()
  await order(table)
  await page.route(BILL_RPC, (route) => route.abort())
  await page.goto(`/t/${table.token}/bill`)
  const retry = page.getByRole('button', { name: 'โหลดบิลไม่สำเร็จ แตะเพื่อลองใหม่' })
  await expect(retry).toBeVisible()
  const busy = await watchBusy(page)

  await page.waitForRequest(BILL_RPC, { timeout: 30_000 }) // one poll, still failing
  await expect(retry).toBeVisible()
  await page.unroute(BILL_RPC)
  await expect(page.locator('.cb-total-value')).toHaveText('25 บาท', { timeout: 30_000 })
  expect(await busy()).toEqual([])
})
