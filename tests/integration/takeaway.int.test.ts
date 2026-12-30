// T7.3 (part 1): waiter_open_takeaway through supabase-js with real logins
// (publishable key), against the LOCAL Supabase stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side is in supabase/tests/database/23_takeaway_test.sql.
// Here, what only real HTTP calls with staff tokens at the same time show:
//   1. waiter1 and manager1 open a takeaway at once with two free slots ->
//      two slots, two bills, each with its own name; the waiter and kitchen
//      reads show the names
//   2. one free slot, waiter1 and manager1 open at once -> one gets it, the
//      other takeaway_full, one bill
//   3. the same request id 5 times at once -> one opening (one answer not
//      replayed, four replayed), one bill, one order
//
// The function chooses among ALL active takeaway tables, so beforeAll
// switches off every active takeaway table (ห่อกลับ 1-3 and any other) and
// makes two slots of this run; afterAll cancels the open bills of those two
// slots, switches them off and switches the others back on (rows are never
// deleted). Menu ids are read by name; money values are literals from
// SPEC.md 6.5 (ชาไทย 25), never computed here.

import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const TIMEOUT_MS = 30_000
const RACE_ROUNDS = 5

type OpenResult = {
  order_id: number
  replayed: boolean
  table_id: number
  table_name: string
  customer_label: string
  items: { item_name: string; variant_name: string; quantity: number; line_total: number }[]
  order_total: number
}
type Line = { item_id: number; variant_id: number; options: []; quantity: number }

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
let tea: Line
/** Takeaway tables that were on before this run (switched back on in afterAll). */
let wereOn: number[] = []
/** The two slots of this run, in the order the function chooses them. */
const slots: number[] = []

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

/** Cancels the open bills of this run's slots, then leaves the first `n` on. */
async function freeSlots(n: number): Promise<void> {
  await db.query(
    `update public.bills set status = 'cancelled', closed_at = now()
      where table_id = any($1::bigint[]) and status = 'open'`,
    [slots],
  )
  await db.query('update public.tables set is_active = (id = any($1::bigint[])) where id = any($2::bigint[])', [
    slots.slice(0, n),
    slots,
  ])
}

/** Bills of this run's slots that are open, with their names and order counts. */
async function openBills(): Promise<{ table_id: number; customer_label: string | null; orders: number }[]> {
  const result = await db.query<{ table_id: string; customer_label: string | null; orders: string }>(
    `select b.table_id, b.customer_label, (select count(*) from public.orders o where o.bill_id = b.id) as orders
       from public.bills b
      where b.table_id = any($1::bigint[]) and b.status = 'open'
      order by b.table_id`,
    [slots],
  )
  return result.rows.map((r) => ({ table_id: Number(r.table_id), customer_label: r.customer_label, orders: Number(r.orders) }))
}

function open(client: SupabaseClient, label: string, lines: unknown[], requestId: string) {
  return client.rpc('waiter_open_takeaway', { p_customer_label: label, p_lines: lines, p_request_id: requestId })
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

  const on = await db.query<{ id: string }>(
    `update public.tables set is_active = false where kind = 'takeaway' and is_active returning id`,
  )
  wereOn = on.rows.map((r) => Number(r.id))
  const stamp = `${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
  for (const [i, order] of [
    [1, 9301],
    [2, 9302],
  ] as const) {
    const row = await oneRow<{ id: string }>(
      `insert into public.tables (name, kind, sort_order) values ($1, 'takeaway', $2) returning id`,
      [`t73-int-${i}-${stamp}`, order],
    )
    slots.push(Number(row.id))
  }

  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
    [],
  )
  tea = { item_id: Number(row.item_id), variant_id: Number(row.variant_id), options: [], quantity: 1 }
})

afterAll(async () => {
  for (const client of [waiter, manager, kitchen]) if (client) await client.auth.signOut()
  if (db) {
    if (slots.length > 0) {
      await freeSlots(0)
    }
    if (wereOn.length > 0) {
      await db.query('update public.tables set is_active = true where id = any($1::bigint[])', [wereOn])
    }
    await db.end()
  }
})

describe('waiter_open_takeaway through PostgREST with staff tokens (T7.3)', () => {
  it(
    'waiter1 and manager1 open at once with two free slots -> two slots, two named bills; the reads show the names',
    async () => {
      await freeSlots(2)

      const [byWaiter, byManager] = await Promise.all([
        open(waiter, 'คุณเอ', [tea], randomUUID()),
        open(manager, 'คิว 12', [{ ...tea, quantity: 2 }], randomUUID()),
      ])

      expect(byWaiter.error).toBeNull()
      expect(byManager.error).toBeNull()
      const w = byWaiter.data as OpenResult
      const m = byManager.data as OpenResult
      expect(new Set([w.table_id, m.table_id])).toEqual(new Set(slots))
      expect(w.customer_label).toBe('คุณเอ')
      expect(m.customer_label).toBe('คิว 12')
      // SPEC 6.5: ชาไทย 25; × 2 = 50
      expect(w.order_total).toBe(25)
      expect(m.order_total).toBe(50)

      const bills = await openBills()
      expect(bills).toHaveLength(2)
      expect(bills.map((b) => b.orders)).toEqual([1, 1])
      expect(new Map(bills.map((b) => [b.table_id, b.customer_label]))).toEqual(
        new Map([
          [w.table_id, 'คุณเอ'],
          [m.table_id, 'คิว 12'],
        ]),
      )

      const table = await waiter.rpc('waiter_get_table', { p_table_id: w.table_id })
      expect(table.error).toBeNull()
      expect((table.data as { bill: { customer_label: string } }).bill.customer_label).toBe('คุณเอ')

      const board = await kitchen.rpc('kitchen_get_board')
      expect(board.error).toBeNull()
      const orders = (board.data as { orders: { order_id: number; customer_label: string | null }[] }).orders
      expect(orders.find((o) => o.order_id === m.order_id)?.customer_label).toBe('คิว 12')
    },
    TIMEOUT_MS,
  )

  it(
    'one free slot, waiter1 and manager1 open at once -> one gets it, the other takeaway_full',
    async () => {
      await freeSlots(1)

      const answers = await Promise.all([
        open(waiter, 'คุณบี', [tea], randomUUID()),
        open(manager, 'คุณซี', [tea], randomUUID()),
      ])

      const ok = answers.filter((a) => a.error === null)
      const full = answers.filter((a) => a.error !== null)
      expect(ok).toHaveLength(1)
      expect(full).toHaveLength(1)
      expect(full[0].data).toBeNull()
      expect(full[0].error?.code).toBe('P0001')
      expect(full[0].error?.message).toBe('takeaway_full')
      const winner = ok[0].data as OpenResult
      expect(winner.table_id).toBe(slots[0])

      const bills = await openBills()
      expect(bills).toEqual([{ table_id: slots[0], customer_label: winner.customer_label, orders: 1 }])
    },
    TIMEOUT_MS,
  )

  it(
    `the same request id ${RACE_ROUNDS} times at once -> one opening, one bill, one order`,
    async () => {
      await freeSlots(2)
      const requestId = randomUUID()

      const answers = await Promise.all(
        Array.from({ length: RACE_ROUNDS }, () => open(waiter, 'คุณดี', [tea], requestId)),
      )

      for (const answer of answers) expect(answer.error).toBeNull()
      const results = answers.map((a) => a.data as OpenResult)
      expect(new Set(results.map((r) => r.order_id)).size).toBe(1)
      expect(new Set(results.map((r) => r.table_id)).size).toBe(1)
      expect(results.filter((r) => !r.replayed)).toHaveLength(1)
      expect(results.filter((r) => r.replayed)).toHaveLength(RACE_ROUNDS - 1)
      for (const r of results) {
        expect(r.customer_label).toBe('คุณดี')
        expect(r.order_total).toBe(25)
      }

      expect(await openBills()).toEqual([{ table_id: slots[0], customer_label: 'คุณดี', orders: 1 }])
      const requests = await oneRow<{ n: string }>(
        'select count(*) as n from public.staff_takeaway_requests where request_id = $1',
        [requestId],
      )
      expect(Number(requests.n)).toBe(1)
    },
    TIMEOUT_MS,
  )
})
