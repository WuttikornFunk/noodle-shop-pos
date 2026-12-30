// T5.6: customer_get_bill through supabase-js with the real publishable key
// (role anon), against the LOCAL Supabase stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// What only a real HTTP call shows (the pgTAP file
// supabase/tests/database/17_customer_get_bill_test.sql covers the rest):
// the answer arrives as JSON through PostgREST with the right values and
// types, no key of the forbidden list anywhere in it, a wrong token is an
// error the page can classify, and one table's token never shows
// another table's bill.
//
// Each run makes its own dine-in tables through a direct Postgres
// connection (SUPABASE_DB_URL, local only), as the other integration tests;
// they are switched off in afterAll (rows are never deleted). Money values
// are SPEC.md 6.5 literals (ชาไทย 25), never computed here.

import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseBill } from '../../src/customer/bill.ts'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''

const ALLOWED_KEYS = [
  'bill', 'cancelled', 'dining', 'item_name', 'items', 'line_total', 'note', 'opened_at',
  'options', 'ordered_at', 'quantity', 'round', 'rounds', 'total', 'variant_name', 'paid_at', 'receipt', 'token',
]
const FORBIDDEN_KEYS = [
  'id', 'bill_id', 'order_id', 'order_item_id', 'table_id', 'request_id', 'created_by', 'created_by_name',
  'cancelled_by', 'cancelled_by_name', 'cancel_reason', 'cancelled_after_cooking', 'source', 'kitchen_status',
  'customer_label', 'method', 'amount_due', 'payments',
]

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

/** Every object key anywhere in a JSON value. */
function allKeys(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, into))
  else if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      into.add(k)
      allKeys(v, into)
    }
  }
  return into
}

let anon: SupabaseClient
let db: pg.Client
const madeTables: number[] = []
let teaItem: number
let teaVariant: number
let waiter: string

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

async function newTable(label: string): Promise<{ id: number; token: string }> {
  const name = `t56-int-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token }
}

const tea = (quantity: number) => ({ item_id: teaItem, variant_id: teaVariant, options: [], quantity })

async function order(token: string, lines: unknown[]) {
  const answer = await anon.rpc('customer_place_order', { p_token: token, p_lines: lines, p_request_id: randomUUID() })
  expect(answer.error).toBeNull()
}

function getBill(token: string) {
  return anon.rpc('customer_get_bill', { p_token: token })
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

  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
    [],
  )
  teaItem = Number(row.item_id)
  teaVariant = Number(row.variant_id)
  waiter = (await oneRow<{ user_id: string }>(`select user_id from public.staff where role = 'waiter' and active order by user_id limit 1`, [])).user_id
})

afterAll(async () => {
  if (db) {
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

describe('customer_get_bill through supabase-js (anon, publishable key)', () => {
  it('a table with no bill -> {"bill": null}', async () => {
    const table = await newTable('empty')
    const answer = await getBill(table.token)
    expect(answer.error).toBeNull()
    expect(answer.data).toEqual({ bill: null, receipt: null })
    expect(parseBill(answer.data)).toEqual({ bill: null, receipt: null })
  })

  it('after an order: rounds, numbers as numbers, nothing forbidden, and the page parses it', async () => {
    const table = await newTable('one')
    await order(table.token, [tea(2)])

    const answer = await getBill(table.token)
    expect(answer.error).toBeNull()
    const data = answer.data as { bill: { total: unknown; rounds: { round: unknown; items: Record<string, unknown>[] }[] } }

    // SPEC 6.5: ชาไทย 25 x 2 = 50
    expect(data.bill.total).toBe(50)
    expect(data.bill.rounds).toHaveLength(1)
    expect(data.bill.rounds[0].round).toBe(1)
    expect(data.bill.rounds[0].items).toEqual([
      {
        item_name: 'ชาไทย',
        variant_name: 'ราคาเดียว',
        options: [],
        quantity: 2,
        dining: 'dine_in',
        note: null,
        line_total: 50,
        cancelled: false,
      },
    ])

    const keys = allKeys(data)
    for (const k of keys) expect(ALLOWED_KEYS).toContain(k)
    for (const k of FORBIDDEN_KEYS) expect(keys.has(k)).toBe(false)
    expect(JSON.stringify(data)).not.toContain(table.token)

    expect(parseBill(answer.data)).not.toBeNull()
  })

  it('a cancelled dish stays listed, struck by flag, and leaves the total', async () => {
    const table = await newTable('cancel')
    await order(table.token, [tea(2)])
    await db.query(`update public.customer_order_requests set created_at = created_at - interval '11 seconds' where table_id = $1`, [table.id])
    await order(table.token, [tea(1)])

    const second = await oneRow<{ id: string }>(
      `select i.id from public.order_items i join public.orders o on o.id = i.order_id join public.bills b on b.id = o.bill_id
        where b.table_id = $1 and i.quantity = 1`,
      [table.id],
    )
    await db.query('select public.cancel_order_item($1, $2, $3)', [Number(second.id), 'ลูกค้าเปลี่ยนใจ', waiter])

    const answer = await getBill(table.token)
    expect(answer.error).toBeNull()
    const bill = parseBill(answer.data)!.bill!
    expect(bill.rounds.map((r) => r.round)).toEqual([1, 2])
    expect(bill.rounds[1].items[0]).toMatchObject({ cancelled: true, lineTotal: 25, quantity: 1 })
    expect(bill.rounds[0].items[0]).toMatchObject({ cancelled: false, lineTotal: 50 })
    expect(bill.total).toBe(50)

    // The cancel reason and the staff id never reach the customer.
    const text = JSON.stringify(answer.data)
    expect(text).not.toContain('ลูกค้าเปลี่ยนใจ')
    expect(text).not.toContain(waiter)
  })

  it("one table's token never shows another table's bill", async () => {
    const a = await newTable('iso-a')
    const b = await newTable('iso-b')
    await order(b.token, [tea(3)])

    expect((await getBill(a.token)).data).toEqual({ bill: null, receipt: null })
    const seenByB = parseBill((await getBill(b.token)).data)!.bill!
    // SPEC 6.5: 25 x 3 = 75
    expect(seenByB.total).toBe(75)
  })

  it('a wrong token is an error the page can tell from a network failure', async () => {
    const unknown = await getBill('0'.repeat(32))
    expect(unknown.data).toBeNull()
    expect(unknown.error).toMatchObject({ code: 'P0001', message: 'invalid_token' })

    const malformed = await getBill('')
    expect(malformed.error).toMatchObject({ code: '22023', message: 'invalid_token_format' })
  })
})
