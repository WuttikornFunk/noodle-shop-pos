// T6.3 (part 1): waiter_get_new_orders through supabase-js with real logins
// (publishable key), against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side is in supabase/tests/database/30_waiter_new_orders_test.sql.
// Here, what a client gets from PostgREST:
//   1. waiter1 and manager1 read it; each order is "mine" for its own account
//      only; the keys are the nine of the design
//   2. kitchen1 gets staff_not_allowed; anon is refused (no execute)
//   3. a round cancelled by rpc leaves the answer; the card's kitchen chips
//      no longer count it
//
// The orders are placed on a table made here; the table is switched off in
// afterAll.

import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const TIMEOUT_MS = 30_000

type NewOrder = {
  order_id: number
  table_id: number
  table_name: string
  table_kind: string
  customer_label: string | null
  source: string
  mine: boolean
  active_dishes: number
  ordered_at: string
}
type NewOrders = { server_now: string; orders: NewOrder[] }
type Tables = { tables: { table_id: number; bill: { orders: { pending: number; cooking: number; done: number } } | null }[] }

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

function newClient(): SupabaseClient {
  return createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
}

let waiter: SupabaseClient
let manager: SupabaseClient
let kitchen: SupabaseClient
let db: pg.Client
let tableId = 0
let tableName = ''

async function placeOrder(client: SupabaseClient, dishes: number): Promise<number> {
  const row = await db.query<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
  )
  const line = { item_id: Number(row.rows[0].item_id), variant_id: Number(row.rows[0].variant_id), options: [], quantity: 1 }
  const placed = await client.rpc('staff_place_order', {
    p_table_id: tableId,
    p_lines: Array.from({ length: dishes }, () => line),
  })
  if (placed.error) throw new Error(`staff_place_order: ${placed.error.message}`)
  return Number((placed.data as { order_id: number }[])[0].order_id)
}

/** This table's entries only: other tests leave open bills behind. */
async function readMine(client: SupabaseClient): Promise<NewOrder[]> {
  const { data, error } = await client.rpc('waiter_get_new_orders')
  if (error) throw new Error(`waiter_get_new_orders: ${error.message}`)
  return (data as NewOrders).orders.filter((o) => o.table_id === tableId)
}

async function chips(client: SupabaseClient) {
  const { data, error } = await client.rpc('waiter_get_tables')
  if (error) throw new Error(`waiter_get_tables: ${error.message}`)
  return (data as Tables).tables.find((t) => t.table_id === tableId)?.bill?.orders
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

  waiter = newClient()
  manager = newClient()
  kitchen = newClient()
  for (const [client, email] of [
    [waiter, 'noodle-shop+waiter1@example.com'],
    [manager, 'noodle-shop+manager1@example.com'],
    [kitchen, 'noodle-shop+kitchen1@example.com'],
  ] as const) {
    const login = await client.auth.signInWithPassword({ email, password })
    if (login.error) throw new Error(`${email} cannot log in: run npm run dev:users (${login.error.message})`)
  }
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()

  tableName = `t63-int-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
  const table = await db.query<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9300) returning id`,
    [tableName],
  )
  tableId = Number(table.rows[0].id)
})

afterAll(async () => {
  for (const client of [waiter, manager, kitchen]) if (client) await client.auth.signOut()
  if (db) {
    if (tableId) await db.query('update public.tables set is_active = false where id = $1', [tableId])
    await db.end()
  }
})

describe('waiter_get_new_orders through PostgREST (T6.3)', () => {
  it(
    'waiter1 and manager1 read it; "mine" only for the account that ordered',
    async () => {
      const byWaiter = await placeOrder(waiter, 2)
      const byManager = await placeOrder(manager, 1)

      const seenByWaiter = await readMine(waiter)
      expect(seenByWaiter.map((o) => [o.order_id, o.mine, o.active_dishes])).toEqual([
        [byWaiter, true, 2],
        [byManager, false, 1],
      ])
      expect((await readMine(manager)).map((o) => [o.order_id, o.mine])).toEqual([
        [byWaiter, false],
        [byManager, true],
      ])
      expect(Object.keys(seenByWaiter[0]).sort()).toEqual([
        'active_dishes',
        'customer_label',
        'mine',
        'order_id',
        'ordered_at',
        'source',
        'table_id',
        'table_kind',
        'table_name',
      ])
      expect(seenByWaiter[0]).toMatchObject({
        table_name: tableName,
        table_kind: 'dine_in',
        customer_label: null,
        source: 'staff',
      })
    },
    TIMEOUT_MS,
  )

  it(
    'kitchen1 gets staff_not_allowed; anon is refused',
    async () => {
      const refused = await kitchen.rpc('waiter_get_new_orders')
      expect(refused.data).toBeNull()
      expect(refused.error?.code).toBe('P0001')
      expect(refused.error?.message).toBe('staff_not_allowed')

      const anon = await newClient().rpc('waiter_get_new_orders')
      expect(anon.data).toBeNull()
      expect(anon.error?.code).toBe('42501')
    },
    TIMEOUT_MS,
  )

  it(
    'a cancelled round leaves the answer and the card\'s kitchen chips',
    async () => {
      const before = await chips(waiter)
      const orderId = await placeOrder(waiter, 2)
      expect((await readMine(waiter)).map((o) => o.order_id)).toContain(orderId)
      expect((await chips(waiter))?.pending).toBe((before?.pending ?? 0) + 1)

      const cancelled = await waiter.rpc('staff_cancel_order', { p_order_id: orderId, p_reason: 'ลูกค้าเปลี่ยนใจ' })
      expect(cancelled.error).toBeNull()
      expect((await readMine(waiter)).map((o) => o.order_id)).not.toContain(orderId)
      expect(await chips(waiter)).toEqual(before)
    },
    TIMEOUT_MS,
  )
})
