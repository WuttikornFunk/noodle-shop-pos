// T5.4a: customer_place_order through supabase-js with the real publishable
// key (role anon), against the LOCAL Supabase stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// What only a real HTTP call can show (the pgTAP file
// supabase/tests/database/15_customer_place_order_test.sql covers the rest):
//   * five calls with the same request id AT THE SAME TIME make one order,
//     and every answer points at it (the table row lock, then the request id);
//   * one rpc request = one transaction: a call that fails on line 2, after
//     the bill and line 1 were written, leaves no row behind;
//   * the too_soon DETAIL (seconds to wait) reaches the client, in
//     error.details.
//
// Each run makes its own dine-in tables through a direct Postgres
// connection (SUPABASE_DB_URL, local only, as in order-payment-race), so the
// 10-second limit of one run never meets another; their tokens come from the
// T5.1 trigger. The tables are switched off in afterAll (rows are never
// deleted). Ids of the menu are read by name; money values are literals
// from SPEC.md 6.5 (ชาไทย 25), never computed here.

import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''

type PlaceResult = {
  order_id: number
  replayed: boolean
  items: { item_name: string; variant_name: string; quantity: number; line_total: number }[]
  order_total: number
}

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

let anon: SupabaseClient
let db: pg.Client
const madeTables: number[] = []
let teaLine: { item_id: number; variant_id: number; options: []; quantity: number }

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

// A fresh dine-in table of this run, with its token.
async function newTable(label: string): Promise<{ id: number; token: string }> {
  const name = `t54a-int-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token }
}

// Rows of this table in every table an order writes.
async function rowsOfTable(tableId: number): Promise<Record<string, number>> {
  const row = await oneRow<Record<string, string>>(
    `select
       (select count(*) from public.bills b where b.table_id = $1) as bills,
       (select count(*) from public.orders o join public.bills b on b.id = o.bill_id
         where b.table_id = $1) as orders,
       (select count(*) from public.order_items oi join public.orders o on o.id = oi.order_id
         join public.bills b on b.id = o.bill_id where b.table_id = $1) as order_items,
       (select count(*) from public.order_item_prices p join public.order_items oi on oi.id = p.order_item_id
         join public.orders o on o.id = oi.order_id
         join public.bills b on b.id = o.bill_id where b.table_id = $1) as order_item_prices,
       (select count(*) from public.customer_order_requests q where q.table_id = $1) as customer_order_requests`,
    [tableId],
  )
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]))
}

beforeAll(async () => {
  const missing = [
    ['VITE_SUPABASE_URL', url],
    ['VITE_SUPABASE_PUBLISHABLE_KEY', publishableKey],
    ['SUPABASE_DB_URL', dbUrl],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name)
  if (missing.length > 0) throw new Error(`Missing in .env: ${missing.join(', ')} (see .env.example)`)
  if (!isLocal(url) || !isLocal(dbUrl)) throw new Error('Refusing to run: Supabase URL or DB URL is not local')

  anon = createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()

  const tea = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
    [],
  )
  teaLine = { item_id: Number(tea.item_id), variant_id: Number(tea.variant_id), options: [], quantity: 2 }
})

afterAll(async () => {
  if (db) {
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

function place(token: string, lines: unknown[], requestId: string) {
  return anon.rpc('customer_place_order', { p_token: token, p_lines: lines, p_request_id: requestId })
}

describe('customer_place_order through supabase-js (anon, publishable key)', () => {
  it('the same request id 5 times at once -> one order, every answer points at it', async () => {
    const table = await newTable('same-id')
    const requestId = randomUUID()

    const answers = await Promise.all(Array.from({ length: 5 }, () => place(table.token, [teaLine], requestId)))

    for (const answer of answers) expect(answer.error).toBeNull()
    const results = answers.map((a) => a.data as PlaceResult)
    expect(new Set(results.map((r) => r.order_id)).size).toBe(1)
    expect(results.filter((r) => !r.replayed)).toHaveLength(1)
    for (const r of results) {
      // SPEC 6.5: ชาไทย 25 × 2 = 50
      expect(r.items).toEqual([{ item_name: 'ชาไทย', variant_name: 'ราคาเดียว', quantity: 2, line_total: 50 }])
      expect(r.order_total).toBe(50)
    }

    expect(await rowsOfTable(table.id)).toEqual({
      bills: 1,
      orders: 1,
      order_items: 1,
      order_item_prices: 1,
      customer_order_requests: 1,
    })
  })

  it('one rpc request = one transaction: line 2 fails after line 1 was written -> no row left', async () => {
    const table = await newTable('rollback')
    // Line 2 passes the format check (order_line_check) and fails in
    // place_order Part D (price_line: no such variant), after the bill was
    // opened and line 1 was written.
    const badLine = { ...teaLine, variant_id: 0, quantity: 1 }

    const answer = await place(table.token, [teaLine, badLine], randomUUID())

    expect(answer.data).toBeNull()
    expect(answer.error?.code).toBe('P0001')
    expect(await rowsOfTable(table.id)).toEqual({
      bills: 0,
      orders: 0,
      order_items: 0,
      order_item_prices: 0,
      customer_order_requests: 0,
    })
  })

  it('too_soon: the seconds to wait arrive in error.details', async () => {
    const table = await newTable('too-soon')
    const first = await place(table.token, [teaLine], randomUUID())
    expect(first.error).toBeNull()

    const second = await place(table.token, [teaLine], randomUUID())

    expect(second.data).toBeNull()
    expect(second.error?.code).toBe('P0001')
    expect(second.error?.message).toBe('too_soon')
    expect(second.error?.details).toMatch(/^\d+$/)
    const seconds = Number(second.error?.details)
    expect(seconds).toBeGreaterThanOrEqual(1)
    expect(seconds).toBeLessThanOrEqual(10)
    expect(second.error?.hint ?? null).toBeNull()
    expect((await rowsOfTable(table.id)).orders).toBe(1)
  })
})
