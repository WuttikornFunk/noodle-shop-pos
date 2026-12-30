// T4.4: column privileges on orders / order_items / bills, through
// supabase-js with real logins (publishable key), against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side is in supabase/tests/database/20_column_privileges_test.sql.
// Here: what a staff screen gets from PostgREST.
//   1. kitchen1: select('*') on orders / order_items / bills -> 42501; the
//      allowed columns -> rows; each closed column -> 42501
//   2. waiter1 gets the same refusals (one Postgres role for every staff role)
//   3. kitchen1: rpc staff_set_kitchen_status -> 42501 (no execute grant),
//      kitchen_set_status still works
//
// One order is placed by waiter1 on a table made here, its tea cancelled with
// a reason, so every closed column holds a value; the table is switched off
// in afterAll.

import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const TIMEOUT_MS = 30_000

const ALLOWED = {
  orders: 'id, bill_id, source, kitchen_status, created_at',
  order_items:
    'id, order_id, menu_item_id, variant_id, item_name, variant_name, quantity, dining, note, status, cancelled_at, cancelled_after_cooking',
  bills: 'id, table_id, status, opened_at, closed_at',
} as const
const CLOSED: [keyof typeof ALLOWED, string][] = [
  ['orders', 'created_by'],
  ['orders', 'created_by_name'],
  ['order_items', 'cancel_reason'],
  ['order_items', 'cancelled_by'],
  ['order_items', 'cancelled_by_name'],
  ['bills', 'customer_label'],
]
const TABLES = Object.keys(ALLOWED) as (keyof typeof ALLOWED)[]

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

function newClient(): SupabaseClient {
  return createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
}

let kitchen: SupabaseClient
let waiter: SupabaseClient
let db: pg.Client
let orderId = 0
let billId = 0
const madeTables: number[] = []

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

async function menuLine(item: string, variant: string) {
  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = $1 and v.name = $2`,
    [item, variant],
  )
  return { item_id: Number(row.item_id), variant_id: Number(row.variant_id), options: [], quantity: 1 }
}

beforeAll(async () => {
  const missing = [
    ['VITE_SUPABASE_URL', url],
    ['VITE_SUPABASE_PUBLISHABLE_KEY', publishableKey],
    ['DEV_USER_PASSWORD', password],
    ['SUPABASE_DB_URL', dbUrl],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name)
  if (missing.length > 0) throw new Error(`Missing in .env: ${missing.join(', ')} (see .env.example)`)
  if (!isLocal(url) || !isLocal(dbUrl)) throw new Error('Refusing to run: Supabase URL or DB URL is not local')

  kitchen = newClient()
  waiter = newClient()
  for (const [client, email] of [
    [kitchen, 'noodle-shop+kitchen1@example.com'],
    [waiter, 'noodle-shop+waiter1@example.com'],
  ] as const) {
    const login = await client.auth.signInWithPassword({ email, password })
    if (login.error) throw new Error(`${email} cannot log in: run npm run dev:users (${login.error.message})`)
  }
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()

  const name = `t44-int-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  madeTables.push(Number(table.id))
  const placed = await waiter.rpc('staff_place_order', {
    p_table_id: Number(table.id),
    p_lines: [await menuLine('กะเพรา', 'หมูสับ'), await menuLine('ชาไทย', 'ราคาเดียว')],
  })
  if (placed.error) throw new Error(`staff_place_order: ${placed.error.message}`)
  const placedRow = (placed.data as { order_id: number; bill_id: number }[])[0]
  orderId = Number(placedRow.order_id)
  billId = Number(placedRow.bill_id)
  const tea = await oneRow<{ id: string }>(
    `select id from public.order_items where order_id = $1 and item_name = 'ชาไทย'`,
    [orderId],
  )
  const cancel = await waiter.rpc('staff_cancel_order_item', { p_order_item_id: Number(tea.id), p_reason: 'T44 int reason' })
  if (cancel.error) throw new Error(`staff_cancel_order_item: ${cancel.error.message}`)
  // The owner sets a label so the closed column holds a value.
  await db.query(`update public.bills set customer_label = 'T44 int label' where id = $1`, [billId])
})

afterAll(async () => {
  for (const client of [kitchen, waiter]) if (client) await client.auth.signOut()
  if (db) {
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

describe('what PostgREST gives a staff login (T4.4)', () => {
  it(
    "kitchen1: select('*') on orders, order_items, bills is refused with 42501",
    async () => {
      for (const table of TABLES) {
        const { data, error } = await kitchen.from(table).select('*').limit(1)
        expect(error?.code, table).toBe('42501')
        expect(data, table).toBeNull()
      }
    },
    TIMEOUT_MS,
  )

  it(
    'kitchen1: the allowed columns read the rows of the order just placed',
    async () => {
      const order = await kitchen.from('orders').select(ALLOWED.orders).eq('id', orderId)
      expect(order.error).toBeNull()
      expect(order.data).toHaveLength(1)
      expect(Object.keys(order.data?.[0] ?? {}).sort()).toEqual(ALLOWED.orders.split(', ').sort())
      expect(order.data?.[0]).toMatchObject({ id: orderId, bill_id: billId, kitchen_status: 'pending' })

      const items = await kitchen.from('order_items').select(ALLOWED.order_items).eq('order_id', orderId).order('id')
      expect(items.error).toBeNull()
      expect(items.data?.map((i) => [i.item_name, i.status])).toEqual([
        ['กะเพรา', 'active'],
        ['ชาไทย', 'cancelled'],
      ])

      const bill = await kitchen.from('bills').select(ALLOWED.bills).eq('id', billId)
      expect(bill.error).toBeNull()
      expect(bill.data?.[0]).toMatchObject({ id: billId, status: 'open' })
    },
    TIMEOUT_MS,
  )

  it(
    'kitchen1 and waiter1: each closed column is refused with 42501',
    async () => {
      for (const [who, client] of [
        ['kitchen1', kitchen],
        ['waiter1', waiter],
      ] as const) {
        for (const [table, column] of CLOSED) {
          const { data, error } = await client.from(table).select(column).limit(1)
          expect(error?.code, `${who} ${table}.${column}`).toBe('42501')
          expect(data, `${who} ${table}.${column}`).toBeNull()
        }
      }
    },
    TIMEOUT_MS,
  )

  it(
    'kitchen1: staff_set_kitchen_status is refused (42501); kitchen_set_status still works',
    async () => {
      const old = await kitchen.rpc('staff_set_kitchen_status', { p_order_id: orderId, p_to: 'cooking' })
      expect(old.error?.code).toBe('42501')
      const still = await oneRow<{ kitchen_status: string }>('select kitchen_status from public.orders where id = $1', [orderId])
      expect(still.kitchen_status).toBe('pending')

      const next = await kitchen.rpc('kitchen_set_status', { p_order_id: orderId, p_from: 'pending', p_to: 'cooking' })
      expect(next.error).toBeNull()
      expect(next.data).toEqual({ order_id: orderId, kitchen_status: 'cooking' })
    },
    TIMEOUT_MS,
  )
})
