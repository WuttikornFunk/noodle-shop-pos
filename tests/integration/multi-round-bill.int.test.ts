// T5.5: the FIRST order of an empty table (no bill yet) sent from two places
// at the same time, against the LOCAL Supabase stack. The pgTAP file
// supabase/tests/database/16_multi_round_bill_test.sql covers the rounds
// one after another (one bill, totals, cancel, C8); only real concurrent
// requests can show that two callers racing to open the first bill do not
// make two bills.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users (waiter1 places staff orders).
//
// Two real connections, as the app makes them: supabase-js over HTTP, each
// rpc call its own request (= its own transaction) through PostgREST.
//   * two customer phones: two anon clients (publishable key);
//   * a waiter's phone: a client logged in as waiter1.
// A direct Postgres connection (SUPABASE_DB_URL, local only, as in
// order-payment-race) makes the tables and reads the result rows.
//
// Each case is repeated ROUNDS times, on a NEW table every time, to give the
// two requests more chances to really meet. The tables are switched off in
// afterAll (rows are never deleted).
//
// Expected (no new code, the system should already do this):
//   1. two customers, different request ids -> one order, the other gets
//      too_soon (the table row lock, then the 10-second rule); 1 bill
//   2. a customer and a waiter -> both succeed (staff orders are not rate
//      limited), 2 orders in ONE bill (place_order locks the table row
//      before looking for the open bill; bills_one_open_per_table)
//
// Money values are literals from SPEC.md 6, never computed here:
//   ชาไทย × 1 = 25 (SPEC 6.5), กะเพรา หมูสับ × 1 = 60 (SPEC 6.6); 25 + 60 = 85

import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const ROUNDS = 10
const TEST_TIMEOUT_MS = 60000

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

let phone1: SupabaseClient
let phone2: SupabaseClient
let waiter: SupabaseClient
let db: pg.Client
const madeTables: number[] = []
let tea: Line
let kaprao: Line

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

async function menuLine(item: string, variant: string): Promise<Line> {
  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = $1 and v.name = $2`,
    [item, variant],
  )
  return { item_id: Number(row.item_id), variant_id: Number(row.variant_id), options: [], quantity: 1 }
}

// A fresh dine-in table (no bill yet), with its token.
async function newTable(label: string): Promise<{ id: number; token: string }> {
  const name = `t55-int-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token }
}

// The table's bills and orders, read as the database owner.
async function stateOfTable(tableId: number) {
  const bills = await db.query<{ id: string; status: string; total: number }>(
    `select b.id, b.status, public.bill_total(b.id) as total
       from public.bills b where b.table_id = $1 order by b.id`,
    [tableId],
  )
  const orders = await db.query<{ id: string; bill_id: string; source: string }>(
    `select o.id, o.bill_id, o.source
       from public.orders o join public.bills b on b.id = o.bill_id
      where b.table_id = $1 order by o.id`,
    [tableId],
  )
  const requests = await oneRow<{ n: number }>(
    'select count(*)::int as n from public.customer_order_requests where table_id = $1',
    [tableId],
  )
  return { bills: bills.rows, orders: orders.rows, requests: requests.n }
}

function customerPlace(client: SupabaseClient, token: string, lines: Line[]) {
  return client.rpc('customer_place_order', { p_token: token, p_lines: lines, p_request_id: randomUUID() })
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

  phone1 = newClient()
  phone2 = newClient()
  waiter = newClient()
  const login = await waiter.auth.signInWithPassword({ email: WAITER1, password })
  if (login.error) throw new Error(`${WAITER1} cannot log in: run npm run dev:users (${login.error.message})`)

  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  tea = await menuLine('ชาไทย', 'ราคาเดียว')
  kaprao = await menuLine('กะเพรา', 'หมูสับ')
})

afterAll(async () => {
  if (waiter) await waiter.auth.signOut()
  if (db) {
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

describe('the first order of an empty table from two places at once (T5.5)', () => {
  it(
    `two customer phones, different request ids: one order, the other too_soon; one bill (${ROUNDS} tables)`,
    async () => {
      for (let round = 1; round <= ROUNDS; round++) {
        const table = await newTable(`cc${round}`)

        const answers = await Promise.all([
          customerPlace(phone1, table.token, [tea]),
          customerPlace(phone2, table.token, [tea]),
        ])

        const ok = answers.filter((a) => a.error === null)
        const refused = answers.filter((a) => a.error !== null)
        expect(ok, `round ${round}: one succeeds`).toHaveLength(1)
        expect(refused, `round ${round}: one is refused`).toHaveLength(1)
        expect(refused[0].error?.code, `round ${round}`).toBe('P0001')
        expect(refused[0].error?.message, `round ${round}`).toBe('too_soon')
        expect(ok[0].data.order_total, `round ${round}`).toBe(25) // SPEC 6.5

        const state = await stateOfTable(table.id)
        expect(state.bills, `round ${round}: one open bill`).toEqual([
          { id: state.bills[0]?.id, status: 'open', total: 25 },
        ])
        expect(state.orders, `round ${round}: one order, in that bill`).toEqual([
          { id: String(ok[0].data.order_id), bill_id: state.bills[0].id, source: 'customer' },
        ])
        expect(state.requests, `round ${round}: one customer request saved`).toBe(1)
      }
    },
    TEST_TIMEOUT_MS,
  )

  it(
    `a customer phone and a waiter at the same time: both succeed, 2 orders in ONE bill (${ROUNDS} tables)`,
    async () => {
      for (let round = 1; round <= ROUNDS; round++) {
        const table = await newTable(`cw${round}`)

        const [customer, staff] = await Promise.all([
          customerPlace(phone1, table.token, [tea]),
          waiter.rpc('staff_place_order', { p_table_id: table.id, p_lines: [kaprao] }),
        ])

        expect(customer.error, `round ${round}: customer`).toBeNull()
        expect(staff.error, `round ${round}: waiter`).toBeNull()
        expect(staff.data, `round ${round}: waiter answer`).toHaveLength(1)

        const state = await stateOfTable(table.id)
        expect(state.bills, `round ${round}: exactly one bill, open, 85 (25 + 60)`).toEqual([
          { id: state.bills[0]?.id, status: 'open', total: 85 },
        ])
        const billId = state.bills[0].id
        expect(String(staff.data[0].bill_id), `round ${round}: waiter order in that bill`).toBe(billId)
        expect(
          state.orders.map((o) => ({ ...o, id: undefined })).sort((a, b) => a.source.localeCompare(b.source)),
          `round ${round}: two orders, both in that bill`,
        ).toEqual([
          { id: undefined, bill_id: billId, source: 'customer' },
          { id: undefined, bill_id: billId, source: 'staff' },
        ])
        expect(state.orders.map((o) => o.id), `round ${round}: the customer's order is one of them`).toContain(
          String(customer.data.order_id),
        )
        expect(state.requests, `round ${round}: one customer request saved`).toBe(1)
      }
    },
    TEST_TIMEOUT_MS,
  )
})
