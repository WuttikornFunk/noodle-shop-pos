// T7.2 (part 1): waiter_place_order through supabase-js with real logins
// (publishable key), against the LOCAL Supabase stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side is in supabase/tests/database/22_waiter_place_order_test.sql.
// Here, what only real HTTP calls with a staff token can show:
//   1. waiter1 orders; waiter_get_table shows the new round, source staff
//   2. the same request id 5 times AT THE SAME TIME -> one order (one answer
//      not replayed, four replayed, all pointing at it)
//   3. one rpc request = one transaction: line 2 fails after line 1 was
//      written -> no row left in bills / orders / order_items /
//      order_item_prices / staff_order_requests
//   4. kitchen1 -> staff_not_allowed; manager1 sending waiter1's request id
//      -> invalid_request_id
//   5. a customer (customer_place_order, anon) and waiter1 order for the
//      same empty table at once -> one open bill holding both orders
//
// Each test makes its own dine-in table through a direct Postgres
// connection (SUPABASE_DB_URL, local only); the tables are switched off in
// afterAll (rows are never deleted). Menu ids are read by name; money
// values are literals from SPEC.md 6.5 (ชาไทย 25), never computed here.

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

type PlaceResult = {
  order_id: number
  replayed: boolean
  bill_opened: boolean
  items: { item_name: string; variant_name: string; quantity: number; line_total: number }[]
  order_total: number
}
type Round = { round: number; order_id: number; source: string; kitchen_status: string }
type TableDoc = { bill: { bill_id: number; total: number; rounds: Round[] } | null }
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
let anon: SupabaseClient
let db: pg.Client
let tea: Line
const madeTables: number[] = []

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

/** A fresh dine-in table of this run, with its QR token (T5.1 trigger). */
async function newTable(label: string): Promise<{ id: number; token: string }> {
  const name = `t72-int-${label}-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9200) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token }
}

/** Rows of this table in every table an order writes, and both request tables. */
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
       (select count(*) from public.staff_order_requests q where q.table_id = $1) as staff_order_requests,
       (select count(*) from public.customer_order_requests q where q.table_id = $1) as customer_order_requests`,
    [tableId],
  )
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]))
}

function place(client: SupabaseClient, tableId: number, lines: unknown[], requestId: string) {
  return client.rpc('waiter_place_order', { p_table_id: tableId, p_lines: lines, p_request_id: requestId })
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
  anon = newClient()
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
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

describe('waiter_place_order through PostgREST with staff tokens (T7.2)', () => {
  it(
    'waiter1 orders; waiter_get_table shows the new round, source staff',
    async () => {
      const table = await newTable('ok')

      const answer = await place(waiter, table.id, [{ ...tea, quantity: 2 }], randomUUID())

      expect(answer.error).toBeNull()
      const result = answer.data as PlaceResult
      // SPEC 6.5: ชาไทย 25 × 2 = 50
      expect(result).toEqual({
        order_id: result.order_id,
        replayed: false,
        bill_opened: true,
        items: [{ item_name: 'ชาไทย', variant_name: 'ราคาเดียว', quantity: 2, line_total: 50 }],
        order_total: 50,
      })

      const read = await waiter.rpc('waiter_get_table', { p_table_id: table.id })
      expect(read.error).toBeNull()
      const doc = read.data as TableDoc
      expect(doc.bill?.rounds.map((r) => [r.order_id, r.source, r.kitchen_status])).toEqual([
        [result.order_id, 'staff', 'pending'],
      ])
      expect(doc.bill?.total).toBe(50)

      const saved = await oneRow<{ source: string; created_by_name: string; staff_user_id: string; created_by: string }>(
        `select o.source, o.created_by_name, o.created_by::text, q.staff_user_id::text
           from public.orders o join public.staff_order_requests q on q.order_id = o.id
          where o.id = $1`,
        [result.order_id],
      )
      expect(saved.source).toBe('staff')
      expect(saved.created_by_name).toBe('เด็กเสิร์ฟ 1')
      expect(saved.staff_user_id).toBe(saved.created_by)
    },
    TIMEOUT_MS,
  )

  it(
    `the same request id ${RACE_ROUNDS} times at once -> one order, one answer not replayed`,
    async () => {
      const table = await newTable('same-id')
      const requestId = randomUUID()

      const answers = await Promise.all(
        Array.from({ length: RACE_ROUNDS }, () => place(waiter, table.id, [tea], requestId)),
      )

      for (const answer of answers) expect(answer.error).toBeNull()
      const results = answers.map((a) => a.data as PlaceResult)
      expect(new Set(results.map((r) => r.order_id)).size).toBe(1)
      expect(results.filter((r) => !r.replayed)).toHaveLength(1)
      expect(results.filter((r) => r.replayed)).toHaveLength(RACE_ROUNDS - 1)
      expect(results.filter((r) => r.bill_opened)).toHaveLength(1)
      for (const r of results) expect(r.order_total).toBe(25)

      expect(await rowsOfTable(table.id)).toEqual({
        bills: 1,
        orders: 1,
        order_items: 1,
        order_item_prices: 1,
        staff_order_requests: 1,
        customer_order_requests: 0,
      })
    },
    TIMEOUT_MS,
  )

  it(
    'one rpc request = one transaction: line 2 fails after line 1 was written -> no row left',
    async () => {
      const table = await newTable('rollback')
      // Line 2 passes the format check (order_line_check) and fails in
      // place_order Part D (price_line: no such variant), after the bill was
      // opened and line 1 was written.
      const badLine = { ...tea, variant_id: 0 }

      const answer = await place(waiter, table.id, [tea, badLine], randomUUID())

      expect(answer.data).toBeNull()
      expect(answer.error?.code).toBe('P0001')
      expect(await rowsOfTable(table.id)).toEqual({
        bills: 0,
        orders: 0,
        order_items: 0,
        order_item_prices: 0,
        staff_order_requests: 0,
        customer_order_requests: 0,
      })
    },
    TIMEOUT_MS,
  )

  it(
    'kitchen1 -> staff_not_allowed; manager1 with waiter1\'s request id -> invalid_request_id',
    async () => {
      const table = await newTable('refused')

      const byKitchen = await place(kitchen, table.id, [tea], randomUUID())
      expect(byKitchen.data).toBeNull()
      expect(byKitchen.error?.code).toBe('P0001')
      expect(byKitchen.error?.message).toBe('staff_not_allowed')

      const requestId = randomUUID()
      const first = await place(waiter, table.id, [tea], requestId)
      expect(first.error).toBeNull()
      const before = await rowsOfTable(table.id)

      const byManager = await place(manager, table.id, [tea], requestId)
      expect(byManager.data).toBeNull()
      expect(byManager.error?.code).toBe('P0001')
      expect(byManager.error?.message).toBe('invalid_request_id')
      expect(await rowsOfTable(table.id)).toEqual(before)
    },
    TIMEOUT_MS,
  )

  it(
    'a customer and waiter1 order for the same empty table at once -> one open bill with both orders',
    async () => {
      const table = await newTable('both')

      const [byCustomer, byWaiter] = await Promise.all([
        anon.rpc('customer_place_order', { p_token: table.token, p_lines: [tea], p_request_id: randomUUID() }),
        place(waiter, table.id, [{ ...tea, quantity: 2 }], randomUUID()),
      ])

      expect(byCustomer.error).toBeNull()
      expect(byWaiter.error).toBeNull()
      const bills = await db.query<{ id: string; status: string; orders: string }>(
        `select b.id, b.status, (select count(*) from public.orders o where o.bill_id = b.id) as orders
           from public.bills b where b.table_id = $1`,
        [table.id],
      )
      expect(bills.rows).toHaveLength(1)
      expect(bills.rows[0].status).toBe('open')
      expect(Number(bills.rows[0].orders)).toBe(2)
      // The table lock puts the two in a line: the first one (lower order id)
      // opened the bill, so the waiter's bill_opened is true only if it went first.
      const staffId = (byWaiter.data as PlaceResult).order_id
      const customerId = (byCustomer.data as { order_id: number }).order_id
      expect((byWaiter.data as PlaceResult).bill_opened).toBe(staffId < customerId)
      // SPEC 6.5: ชาไทย 25 + ชาไทย 25 × 2 = 75
      const total = await oneRow<{ t: number }>('select public.bill_total($1) as t', [bills.rows[0].id])
      expect(total.t).toBe(75)
    },
    TIMEOUT_MS,
  )
})
