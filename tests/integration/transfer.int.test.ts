// T7.6 (part 2): transfer preview and "received" through supabase-js with real
// logins (publishable key), against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side is in supabase/tests/database/27_transfer_test.sql.
// Design: docs/design/waiter-ui.md 13.2-13.3. Here, through PostgREST:
//   1. waiter1 previews then confirms: the preview's amount is what is
//      recorded; waiter_get_bill says received_by_me true for waiter1 and
//      false for manager1, and the payment has no cash and no change
//   2. the customer (anon) and kitchen1 cannot call either function, and
//      no refusal carries the number; a decimal amount is refused
//   3. two devices on one bill (transfer + transfer, transfer + cash in both
//      orders): one live payment, the other gets bill_not_open
//   4. confirming while the customer orders more, in both orders:
//      bill_total_changed with nothing written, or received with the locked
//      total and the round in a new bill
//   5. no shop_settings row: the preview says promptpay_not_configured, the
//      confirm still records the transfer
//
// Timing is decided by the database, not by sleeping (as
// cash-payment.int.test.ts): an owner connection holds the bill FOR UPDATE,
// the first call is seen waiting on that lock in pg_stat_activity before
// the second is sent, then the hold is released and the lock queue decides.
//
// Money values are literals from SPEC.md 6: ชาไทย (ราคาเดียว) = 25, two = 50.
// Numbers: only the fake ones (the seed holds the mobile 0000000000).
//
// Rows committed here cannot be deleted, so every test makes its own table
// and afterAll switches them off.

import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const TIMEOUT_MS = 60_000
const LOCK_WAIT_MS = 10_000
const FAKE_MOBILE = '0000000000'

type Line = { item_id: number; variant_id: number; options: unknown[]; quantity: number }
type RpcResult = { data: unknown; error: { code?: string; message: string; details?: string | null; hint?: string | null } | null }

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
let customer: SupabaseClient
let db: pg.Client
const madeTables: number[] = []

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

async function tea(quantity = 1): Promise<Line> {
  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
  )
  return { item_id: Number(row.item_id), variant_id: Number(row.variant_id), options: [], quantity }
}

async function newTable(label: string): Promise<{ id: number; token: string }> {
  const name = `t76-int-${label}-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9400) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token }
}

/** waiter1 orders on the table; returns the open bill id. */
async function waiterOrder(tableId: number, lines: Line[]): Promise<number> {
  const { data, error } = await waiter.rpc('waiter_place_order', {
    p_table_id: tableId,
    p_lines: lines,
    p_request_id: randomUUID(),
  })
  if (error) throw new Error(`waiter_place_order: ${error.message}`)
  const orderId = Number((data as { order_id: number }).order_id)
  const bill = await oneRow<{ id: string }>('select bill_id as id from public.orders where id = $1', [orderId])
  return Number(bill.id)
}

function preview(client: SupabaseClient, billId: number): Promise<RpcResult> {
  return Promise.resolve(client.rpc('waiter_preview_transfer', { p_bill_id: billId }))
}
function confirm(client: SupabaseClient, billId: number, expected: number): Promise<RpcResult> {
  return Promise.resolve(client.rpc('waiter_confirm_transfer', { p_bill_id: billId, p_expected_total: expected }))
}
function payCash(client: SupabaseClient, billId: number, cash: number, expected: number): Promise<RpcResult> {
  return Promise.resolve(
    client.rpc('staff_record_payment', { p_bill_id: billId, p_method: 'cash', p_cash_received: cash, p_expected_total: expected }),
  )
}

/** Holds the bill row FOR UPDATE on its own owner connection until release(). */
async function holdBill(billId: number): Promise<{ release: () => Promise<void> }> {
  const holder = new pg.Client({ connectionString: dbUrl })
  await holder.connect()
  await holder.query("set lock_timeout = '20s'")
  await holder.query('begin')
  await holder.query('select id from public.bills where id = $1 for update', [billId])
  return {
    release: async () => {
      await holder.query('commit')
      await holder.end()
    },
  }
}

/** Waits until a backend for each name (a query that mentions it) waits on a lock. */
async function waitingOnLock(names: string[]): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS
  let seen: string[] = []
  while (Date.now() < deadline) {
    const { rows } = await db.query<{ query: string }>(
      `select query from pg_stat_activity
        where wait_event_type = 'Lock' and state = 'active' and pid <> pg_backend_pid()`,
    )
    seen = rows.map((r) => r.query)
    const left = [...names]
    for (const q of seen) {
      const i = left.findIndex((n) => q.includes(n))
      if (i >= 0) left.splice(i, 1)
    }
    if (left.length === 0) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`ไม่ได้รอล็อก: ต้องการ ${names.join(', ')} ภายใน ${LOCK_WAIT_MS} ms (เห็น ${seen.length} รายการ)`)
}

/** The bill's payments, as "method:live", in order. */
async function paymentsOf(billId: number): Promise<string[]> {
  const { rows } = await db.query<{ m: string }>(
    `select method || ':' || (voided_at is null) as m from public.payments where bill_id = $1 order by id`,
    [billId],
  )
  return rows.map((r) => r.m)
}

/** An open bill has no live payment; a paid one has exactly one with amount_due = bill_total. */
async function inconsistentBills(tableId: number): Promise<string[]> {
  const { rows } = await db.query<{ id: string; status: string; total: number; live: number; due: number | null }>(
    `select b.id, b.status, public.bill_total(b.id) as total,
            (select count(*)::int from public.payments p where p.bill_id = b.id and p.voided_at is null) as live,
            (select p.amount_due from public.payments p where p.bill_id = b.id and p.voided_at is null) as due
       from public.bills b where b.table_id = $1 order by b.id`,
    [tableId],
  )
  return rows
    .filter((b) => (b.status === 'open' ? b.live !== 0 : b.status === 'paid' ? b.live !== 1 || b.due !== b.total : false))
    .map((b) => `bill ${b.id}: ${b.status} total ${b.total} live ${b.live} due ${b.due}`)
}

async function restoreSeed(): Promise<void> {
  await db.query(
    `insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000')
     on conflict (id) do update set promptpay_kind = excluded.promptpay_kind, promptpay_id = excluded.promptpay_id`,
  )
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
  customer = newClient()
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
  await restoreSeed()
})

afterAll(async () => {
  for (const client of [waiter, manager, kitchen]) if (client) await client.auth.signOut()
  if (db) {
    await restoreSeed() // safety net for test 5
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

describe('transfer payment through PostgREST (T7.6 part 2)', () => {
  it(
    'preview then confirm: the amount previewed is recorded; received_by_me is right for both staff',
    async () => {
      const table = await newTable('happy')
      const billId = await waiterOrder(table.id, [await tea()])

      const p = await preview(waiter, billId)
      expect(p.error).toBeNull()
      expect(p.data).toEqual({ amount_due: 25, recipient: { kind: 'mobile', value: FAKE_MOBILE } })
      expect(await preview(manager, billId)).toEqual(p)

      const c = await confirm(waiter, billId, (p.data as { amount_due: number }).amount_due)
      expect(c.error).toBeNull()
      expect(c.data).toEqual({ amount_due: 25 })

      const row = await oneRow<{ method: string; amount_due: number; cash_received: number | null; change_given: number | null; mine: boolean }>(
        `select p.method, p.amount_due, p.cash_received, p.change_given,
                p.received_by = (select id from auth.users where email = 'noodle-shop+waiter1@example.com') as mine
           from public.payments p where p.bill_id = $1`,
        [billId],
      )
      expect(row).toEqual({ method: 'transfer', amount_due: 25, cash_received: null, change_given: null, mine: true })

      const mine = await waiter.rpc('waiter_get_bill', { p_bill_id: billId })
      const theirs = await manager.rpc('waiter_get_bill', { p_bill_id: billId })
      type Doc = { bill: { status: string; received_by_me: boolean | null; payments: Record<string, unknown>[] } }
      expect((mine.data as Doc).bill.status).toBe('paid')
      expect((mine.data as Doc).bill.received_by_me).toBe(true)
      expect((theirs.data as Doc).bill.received_by_me).toBe(false)
      expect((mine.data as Doc).bill.payments).toHaveLength(1)
      expect((mine.data as Doc).bill.payments[0]).toMatchObject({ method: 'transfer', amount_due: 25, cash_received: null, change_given: null, voided: null })

      expect((await confirm(waiter, billId, 25)).error?.message).toBe('bill_not_open')
      expect(await paymentsOf(billId)).toEqual(['transfer:true'])
    },
    TIMEOUT_MS,
  )

  it(
    'the customer (anon) and kitchen1 cannot call either function; no refusal carries the number',
    async () => {
      const table = await newTable('refused')
      const billId = await waiterOrder(table.id, [await tea()])
      const tries: [string, RpcResult][] = [
        ['anon preview', await preview(customer, billId)],
        ['anon confirm', await confirm(customer, billId, 25)],
        ['kitchen preview', await preview(kitchen, billId)],
        ['kitchen confirm', await confirm(kitchen, billId, 25)],
        ['waiter, bill not found', await preview(waiter, -1)],
        ['waiter, confirm 0', await confirm(waiter, billId, 0)],
        ['waiter, confirm changed', await confirm(waiter, billId, 30)],
      ]
      for (const [label, r] of tries) {
        expect(r.error, label).not.toBeNull()
        expect(r.data ?? null, label).toBeNull()
        expect(JSON.stringify(r.error), label).not.toContain(FAKE_MOBILE)
      }
      expect(tries[0][1].error?.code).toBe('42501')
      expect(tries[1][1].error?.code).toBe('42501')
      expect(tries[2][1].error?.message).toBe('staff_not_allowed')
      expect(tries[3][1].error?.message).toBe('staff_not_allowed')
      expect(tries[4][1].error?.message).toBe('bill_not_found')
      expect(tries[5][1].error?.message).toBe('transfer_amount_zero')
      expect(tries[6][1].error?.message).toBe('bill_total_changed')

      // The customer's own page has no number either, and the table is closed.
      const bill = await customer.rpc('customer_get_bill', { p_token: table.token })
      expect(bill.error).toBeNull()
      expect(JSON.stringify(bill.data)).not.toContain(FAKE_MOBILE)
      for (const client of [customer, kitchen, waiter, manager]) {
        expect((await client.from('shop_settings').select('promptpay_id')).error?.code).toBe('42501')
      }
      expect(await paymentsOf(billId)).toEqual([])
    },
    TIMEOUT_MS,
  )

  it(
    'a decimal amount is refused, not rounded',
    async () => {
      const table = await newTable('decimal')
      const billId = await waiterOrder(table.id, [await tea()])
      const r = await confirm(waiter, billId, 25.5)
      expect(r.error).not.toBeNull()
      expect(r.data ?? null).toBeNull()
      expect(await paymentsOf(billId)).toEqual([])
      const status = await oneRow<{ status: string }>('select status from public.bills where id = $1', [billId])
      expect(status.status).toBe('open')
    },
    TIMEOUT_MS,
  )

  it(
    'waiter1 and manager1 confirm the same transfer at the same time: one payment, the other bill_not_open',
    async () => {
      const table = await newTable('two-transfers')
      const billId = await waiterOrder(table.id, [await tea()])

      const hold = await holdBill(billId)
      const both = [confirm(waiter, billId, 25), confirm(manager, billId, 25)]
      await waitingOnLock(['waiter_confirm_transfer', 'waiter_confirm_transfer'])
      await hold.release()
      const results = await Promise.all(both)

      expect(results.map((r) => (r.error ? r.error.message : 'received')).sort()).toEqual(['bill_not_open', 'received'])
      expect(await paymentsOf(billId)).toEqual(['transfer:true'])
      expect(await inconsistentBills(table.id)).toEqual([])
    },
    TIMEOUT_MS,
  )

  // Transfer against cash on one bill, each order forced through the lock
  // queue: the first call is seen waiting before the second is sent.
  it.each([
    ['the transfer first', 'transfer'],
    ['the cash first', 'cash'],
  ] as const)(
    'a transfer (waiter1) and cash (manager1) on the same bill, %s: one live payment',
    async (_label, first) => {
      const table = await newTable(`vs-cash-${first}-first`)
      const billId = await waiterOrder(table.id, [await tea()])

      const hold = await holdBill(billId)
      let transfer: Promise<RpcResult>
      let cash: Promise<RpcResult>
      if (first === 'transfer') {
        transfer = confirm(waiter, billId, 25)
        await waitingOnLock(['waiter_confirm_transfer'])
        cash = payCash(manager, billId, 100, 25)
      } else {
        cash = payCash(manager, billId, 100, 25)
        await waitingOnLock(['staff_record_payment'])
        transfer = confirm(waiter, billId, 25)
      }
      await waitingOnLock(['waiter_confirm_transfer', 'staff_record_payment'])
      await hold.release()
      const [t, c] = await Promise.all([transfer, cash])

      if (first === 'transfer') {
        expect(t.error).toBeNull()
        expect(t.data).toEqual({ amount_due: 25 })
        expect(c.error?.message).toBe('bill_not_open')
        expect(await paymentsOf(billId)).toEqual(['transfer:true'])
      } else {
        expect(c.error).toBeNull()
        expect(t.error?.message).toBe('bill_not_open')
        expect(await paymentsOf(billId)).toEqual(['cash:true'])
      }
      expect(await inconsistentBills(table.id)).toEqual([])
    },
    TIMEOUT_MS,
  )

  it.each([
    ['the customer first', 'customer'],
    ['the confirm first', 'confirm'],
  ] as const)(
    'confirming while the customer orders more, %s: changed with nothing written, or received with the locked total',
    async (_label, first) => {
      const table = await newTable(`customer-${first}-first`)
      const billId = await waiterOrder(table.id, [await tea()])
      const p = await preview(waiter, billId)
      expect((p.data as { amount_due: number }).amount_due).toBe(25)
      const line = await tea()
      const startOrder = () =>
        Promise.resolve(customer.rpc('customer_place_order', { p_token: table.token, p_lines: [line], p_request_id: randomUUID() }))

      const hold = await holdBill(billId)
      let order: Promise<RpcResult>
      let received: Promise<RpcResult>
      if (first === 'customer') {
        order = startOrder()
        await waitingOnLock(['customer_place_order'])
        received = confirm(waiter, billId, 25)
      } else {
        received = confirm(waiter, billId, 25)
        await waitingOnLock(['waiter_confirm_transfer'])
        order = startOrder()
      }
      await waitingOnLock(['customer_place_order', 'waiter_confirm_transfer'])
      await hold.release()
      const [o, r] = await Promise.all([order, received])
      expect(o.error).toBeNull()

      const status = await oneRow<{ status: string; total: number }>(
        'select status, public.bill_total(id) as total from public.bills where id = $1',
        [billId],
      )
      if (first === 'customer') {
        // 25 + 25: the confirm for the preview's 25 is refused, nothing written
        expect(r.error?.message).toBe('bill_total_changed')
        expect(status).toEqual({ status: 'open', total: 50 })
        expect(await paymentsOf(billId)).toEqual([])
        // a new preview, a new confirm
        const again = await preview(waiter, billId)
        expect((again.data as { amount_due: number }).amount_due).toBe(50)
        expect((await confirm(waiter, billId, 50)).data).toEqual({ amount_due: 50 })
        expect(await paymentsOf(billId)).toEqual(['transfer:true'])
      } else {
        // received with the 25 it locked; the round opened a new bill (C8)
        expect(r.data).toEqual({ amount_due: 25 })
        expect(status).toEqual({ status: 'paid', total: 25 })
        const next = await oneRow<{ n: number; total: number }>(
          `select count(*)::int as n, max(public.bill_total(id)) as total
             from public.bills where table_id = $1 and status = 'open'`,
          [table.id],
        )
        expect(next).toEqual({ n: 1, total: 25 })
      }
      expect(await inconsistentBills(table.id)).toEqual([])
    },
    TIMEOUT_MS,
  )

  it(
    'no shop_settings row: the preview says promptpay_not_configured, the confirm still records the transfer',
    async () => {
      const table = await newTable('not-configured')
      const billId = await waiterOrder(table.id, [await tea()])
      await db.query('delete from public.shop_settings')
      try {
        const p = await preview(waiter, billId)
        expect(p.error?.message).toBe('promptpay_not_configured')
        expect(p.data ?? null).toBeNull()
        const c = await confirm(waiter, billId, 25)
        expect(c.error).toBeNull()
        expect(c.data).toEqual({ amount_due: 25 })
        expect(await paymentsOf(billId)).toEqual(['transfer:true'])
      } finally {
        await restoreSeed()
      }
      const back = await oneRow<{ v: string }>(`select promptpay_kind || '|' || promptpay_id as v from public.shop_settings`)
      expect(back.v).toBe(`mobile|${FAKE_MOBILE}`)
    },
    TIMEOUT_MS,
  )
})
