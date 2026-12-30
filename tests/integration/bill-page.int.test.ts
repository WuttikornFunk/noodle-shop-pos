// T7.4 (part 1): the bill page's data through supabase-js with real logins
// (publishable key), against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side is in supabase/tests/database/24_bill_page_test.sql.
// Here, what a staff screen gets from PostgREST with a real token:
//   1. waiter1 / manager1 / kitchen1: .from('payments') and
//      .from('status_events') are refused with 42501 (whole row and one
//      column), the table-level SELECT is revoked (20261128100000_bill_page)
//   2. waiter1 orders and takes cash, manager1 voids it: waiter1's
//      waiter_get_table shows the round's ordered_by_name and the voided
//      payment, every value equal to the payments row; no uuid anywhere
//
// The test table is made here and switched off in afterAll.

import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const TIMEOUT_MS = 30_000
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

type Voided = { reason: string; by_name: string; at: string } | null
type Payment = {
  method: string
  amount_due: number
  cash_received: number | null
  change_given: number | null
  received_by_name: string
  received_at: string
  voided: Voided
}
type TableDoc = {
  bill: {
    bill_id: number
    total: number
    rounds: { order_id: number; source: string; ordered_by_name: string | null }[]
    payments: Payment[]
  } | null
}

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

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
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

  const name = `t74-int-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9200) returning id`,
    [name],
  )
  tableId = Number(table.id)
})

afterAll(async () => {
  for (const client of [waiter, manager, kitchen]) if (client) await client.auth.signOut()
  if (db) {
    if (tableId) await db.query('update public.tables set is_active = false where id = $1', [tableId])
    await db.end()
  }
})

describe('bill page data through PostgREST (T7.4)', () => {
  it(
    'waiter1 / manager1 / kitchen1 cannot read payments or status_events directly (42501)',
    async () => {
      const seen: string[] = []
      for (const [who, client] of [
        ['waiter1', waiter],
        ['manager1', manager],
        ['kitchen1', kitchen],
      ] as const) {
        for (const [table, columns] of [
          ['payments', '*'],
          ['payments', 'amount_due'],
          ['payments', 'received_by_name'],
          ['status_events', '*'],
          ['status_events', 'reason'],
          ['status_events', 'actor_name'],
        ] as const) {
          const { data, error } = await client.from(table).select(columns).limit(1)
          seen.push(`${who} ${table}.${columns}: ${error?.code ?? `rows ${data?.length}`}`)
        }
      }
      expect(seen).toEqual(seen.map((s) => s.replace(/: .*$/, ': 42501')))
    },
    TIMEOUT_MS,
  )

  it(
    'waiter1 reads the voided payment and the waiter\'s name in waiter_get_table',
    async () => {
      const tea = await oneRow<{ item_id: string; variant_id: string }>(
        `select i.id as item_id, v.id as variant_id
           from public.menu_variants v join public.menu_items i on i.id = v.item_id
          where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
        [],
      )
      const placed = await waiter.rpc('waiter_place_order', {
        p_table_id: tableId,
        p_lines: [{ item_id: Number(tea.item_id), variant_id: Number(tea.variant_id), options: [], quantity: 1 }],
        p_request_id: randomUUID(),
      })
      expect(placed.error).toBeNull()
      const orderId = Number((placed.data as { order_id: number }).order_id)
      const bill = await oneRow<{ id: string }>('select bill_id as id from public.orders where id = $1', [orderId])
      const billId = Number(bill.id)

      // ชาไทย 25 (SPEC 6.5); cash 100 -> change 75 from the function
      const paid = await waiter.rpc('staff_record_payment', {
        p_bill_id: billId,
        p_method: 'cash',
        p_cash_received: 100,
        p_expected_total: 25,
      })
      expect(paid.error).toBeNull()
      const paymentId = Number((paid.data as { payment_id: number }[])[0].payment_id)
      expect((paid.data as { change_given: number }[])[0].change_given).toBe(75)

      const voided = await manager.rpc('manager_void_payment', { p_payment_id: paymentId, p_reason: 'T74 int ทอนผิด' })
      expect(voided.error).toBeNull()

      const read = await waiter.rpc('waiter_get_table', { p_table_id: tableId })
      expect(read.error).toBeNull()
      const doc = read.data as TableDoc
      expect(doc.bill?.bill_id).toBe(billId)

      const order = await oneRow<{ created_by_name: string }>('select created_by_name from public.orders where id = $1', [orderId])
      expect(doc.bill?.rounds.map((r) => [r.order_id, r.source, r.ordered_by_name])).toEqual([
        [orderId, 'staff', order.created_by_name],
      ])

      const row = await oneRow<{
        method: string
        amount_due: number
        cash_received: number
        change_given: number
        received_by_name: string
        received_at: Date
        void_reason: string
        voided_by_name: string
        voided_at: Date
      }>(
        `select method, amount_due, cash_received, change_given, received_by_name, received_at,
                void_reason, voided_by_name, voided_at
           from public.payments where id = $1`,
        [paymentId],
      )
      expect(doc.bill?.payments).toHaveLength(1)
      const [p] = doc.bill!.payments
      expect({ ...p, received_at: Date.parse(p.received_at), voided: p.voided && { ...p.voided, at: Date.parse(p.voided.at) } }).toEqual({
        method: 'cash',
        amount_due: 25,
        cash_received: 100,
        change_given: 75,
        received_by_name: row.received_by_name,
        received_at: row.received_at.getTime(),
        voided: { reason: 'T74 int ทอนผิด', by_name: row.voided_by_name, at: row.voided_at.getTime() },
      })
      expect([row.method, row.amount_due, row.cash_received, row.change_given, row.void_reason]).toEqual([
        'cash',
        25,
        100,
        75,
        'T74 int ทอนผิด',
      ])
      expect(JSON.stringify(read.data)).not.toMatch(UUID)
    },
    TIMEOUT_MS,
  )
})
