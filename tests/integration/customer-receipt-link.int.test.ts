// T7.7 part 3 (C14): the "receipt" key of customer_get_bill through supabase-js
// with the real publishable key (role anon), against the LOCAL Supabase stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// supabase/tests/database/29_customer_receipt_link_test.sql covers every rule.
// Here: the customer's phone, with the table token only, gets the link, the
// page's parser accepts it, the link opens the receipt, and it goes away after
// the window and when a new bill opens. Money: ชาไทย 25 (SPEC.md 6.5).

import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseBill } from '../../src/customer/bill.ts'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

let anon: SupabaseClient
let db: pg.Client
const madeTables: number[] = []
let teaItem: number
let teaVariant: number
let waiter: string
let manager: string

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

async function newTable(): Promise<{ id: number; token: string }> {
  const name = `t77c-int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token }
}

async function order(tableToken: string) {
  const answer = await anon.rpc('customer_place_order', {
    p_token: tableToken,
    p_lines: [{ item_id: teaItem, variant_id: teaVariant, options: [], quantity: 1 }],
    p_request_id: randomUUID(),
  })
  expect(answer.error).toBeNull()
}

async function pay(tableId: number): Promise<{ payment: number; token: string }> {
  const bill = await oneRow<{ id: string }>(`select id from public.bills where table_id = $1 and status = 'open'`, [tableId])
  const paid = await oneRow<{ payment_id: string }>(
    `select payment_id from public.record_payment($1, 'cash', 25, $2::uuid, 25)`,
    [Number(bill.id), waiter],
  )
  const payment = Number(paid.payment_id)
  const row = await oneRow<{ token: string }>('select token from public.receipt_tokens where payment_id = $1', [payment])
  return { payment, token: row.token }
}

async function getBill(tableToken: string) {
  const answer = await anon.rpc('customer_get_bill', { p_token: tableToken })
  expect(answer.error).toBeNull()
  return answer.data as { bill: unknown; receipt: { token: string; paid_at: string } | null }
}

beforeAll(async () => {
  if (!url || !publishableKey || !dbUrl) throw new Error('Missing in .env (see .env.example)')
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
  const staff = (role: string) =>
    oneRow<{ user_id: string }>('select user_id from public.staff where role = $1 and active order by user_id limit 1', [role])
  waiter = (await staff('waiter')).user_id
  manager = (await staff('manager')).user_id
})

afterAll(async () => {
  if (!db) return
  if (madeTables.length > 0) {
    await db.query(
      `select public.cancel_bill(b.id, 'int: left over', $2::uuid)
         from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
      [madeTables, manager],
    )
    await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
  }
  await db.end()
})

describe('customer_get_bill: the receipt link (anon, table token only)', () => {
  it('paid -> the link; the page parses it; the link opens the receipt', async () => {
    const table = await newTable()
    await order(table.token)
    expect((await getBill(table.token)).receipt).toBeNull()

    const paid = await pay(table.id)
    const data = await getBill(table.token)
    expect(data.bill).toBeNull()
    expect(Object.keys(data.receipt ?? {}).sort()).toEqual(['paid_at', 'token'])
    expect(data.receipt?.token).toBe(paid.token)
    expect(parseBill(data)?.receipt?.token).toBe(paid.token)

    const receipt = await anon.rpc('customer_get_receipt', { p_token: paid.token })
    expect(receipt.data).toMatchObject({ receipt: { total: 25, method: 'cash' } })
  })

  it('after 15 minutes the table token gives no link; the link itself still works', async () => {
    const table = await newTable()
    await order(table.token)
    const paid = await pay(table.id)
    await db.query(`update public.receipt_tokens set created_at = now() - interval '16 minutes' where payment_id = $1`, [paid.payment])

    const data = await getBill(table.token)
    expect(data).toEqual({ bill: null, receipt: null })
    expect((await anon.rpc('customer_get_receipt', { p_token: paid.token })).data.receipt).not.toBeNull()
  })

  it('a new bill hides the link of the one before', async () => {
    const table = await newTable()
    await order(table.token)
    const paid = await pay(table.id)
    await db.query(`update public.customer_order_requests set created_at = created_at - interval '11 seconds' where table_id = $1`, [table.id])
    await order(table.token)

    const data = await getBill(table.token)
    expect(data.receipt).toBeNull()
    expect(data.bill).not.toBeNull()
    expect(JSON.stringify(data)).not.toContain(paid.token)
  })

  it('a receipt token still does not work as a table token', async () => {
    const table = await newTable()
    await order(table.token)
    const paid = await pay(table.id)
    const answer = await anon.rpc('customer_get_bill', { p_token: paid.token })
    expect(answer.error).toMatchObject({ code: 'P0001', message: 'invalid_token' })
  })
})
