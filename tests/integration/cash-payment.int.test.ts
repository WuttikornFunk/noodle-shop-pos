// T7.5 (part 1): taking cash through supabase-js with real logins
// (publishable key), against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side is in supabase/tests/database/25_cash_payment_test.sql.
// Here, what the waiter / manager screens get from PostgREST and Realtime:
//   1. preview then pay: waiter_preview_cash's change is what
//      staff_record_payment records; waiter_get_bill shows the paid bill
//   2. waiter1 and manager1 press "receive" on the same bill at the same
//      time: one payment, the other gets bill_not_open
//   3. paying while the customer orders more, and while another device
//      cancels a dish: bill_total_changed, or paid with the total that was
//      locked; never a paid bill whose payment differs from its total
//   4. a failure after the payment row (temporary trigger on
//      status_events, for the test bill only): no half payment, the bill
//      stays open, no signal
//   5. Realtime: waiter1 subscribed to kitchen_board_signals gets a signal
//      when a bill is paid
//
// Timing is decided by the database, not by sleeping: an owner connection
// (SUPABASE_DB_URL) holds the bill row FOR UPDATE, the test waits until
// pg_stat_activity shows the PostgREST calls waiting on a lock, then
// commits so they run one after the other on the real lock.
//
// Money values are literals from SPEC.md 6 (never computed here):
//   ชาไทย (ราคาเดียว) = 25, two = 50; cash 100 on 25 -> 75; 500 on 25 -> 475.
//
// Rows committed here cannot be deleted, so every test makes its own table
// and afterAll switches them off.

import { randomUUID } from 'node:crypto'
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const TIMEOUT_MS = 60_000
const LOCK_WAIT_MS = 10_000

type Line = { item_id: number; variant_id: number; options: unknown[]; quantity: number }
type RpcResult = { data: unknown; error: { code?: string; message: string } | null }
type PayRow = { payment_id: number; amount_due: number; change_given: number | null }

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
let customer: SupabaseClient
let db: pg.Client
const madeTables: number[] = []
const channels: [SupabaseClient, RealtimeChannel][] = []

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
  const name = `t75-int-${label}-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9300) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token }
}

/** waiter1 orders on the table; returns the open bill id and the order id. */
async function waiterOrder(tableId: number, lines: Line[]): Promise<{ billId: number; orderId: number }> {
  const { data, error } = await waiter.rpc('waiter_place_order', {
    p_table_id: tableId,
    p_lines: lines,
    p_request_id: randomUUID(),
  })
  if (error) throw new Error(`waiter_place_order: ${error.message}`)
  const orderId = Number((data as { order_id: number }).order_id)
  const bill = await oneRow<{ id: string }>('select bill_id as id from public.orders where id = $1', [orderId])
  return { billId: Number(bill.id), orderId }
}

function pay(client: SupabaseClient, billId: number, cash: number, expected: number): Promise<RpcResult> {
  return Promise.resolve(
    client.rpc('staff_record_payment', {
      p_bill_id: billId,
      p_method: 'cash',
      p_cash_received: cash,
      p_expected_total: expected,
    }),
  )
}

/** Holds the bill row FOR UPDATE on its own owner connection until release(). */
async function holdBill(billId: number): Promise<{ pid: number; release: () => Promise<void> }> {
  const holder = new pg.Client({ connectionString: dbUrl })
  await holder.connect()
  await holder.query("set lock_timeout = '20s'")
  await holder.query('begin')
  await holder.query('select id from public.bills where id = $1 for update', [billId])
  const { rows } = await holder.query<{ pid: number }>('select pg_backend_pid() as pid')
  return {
    pid: rows[0].pid,
    release: async () => {
      await holder.query('commit')
      await holder.end()
    },
  }
}

/** Waits until `count` backends running a query that mentions each name wait on a lock. */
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

/**
 * Every bill of the table is consistent: an open bill has no live payment,
 * a paid bill has exactly one whose amount_due equals bill_total.
 */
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

function listen(client: SupabaseClient, into: Record<string, unknown>[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const channel = client
      .channel(`t75-signals-${randomUUID()}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'kitchen_board_signals' }, (payload) => {
        into.push((payload.new ?? {}) as Record<string, unknown>)
      })
      .subscribe((status, err) => {
        if (status === 'SUBSCRIBED') resolve()
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') reject(err ?? new Error(status))
      })
    channels.push([client, channel])
  })
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return check()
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
  customer = newClient()
  for (const [client, email] of [
    [waiter, 'noodle-shop+waiter1@example.com'],
    [manager, 'noodle-shop+manager1@example.com'],
  ] as const) {
    const login = await client.auth.signInWithPassword({ email, password })
    if (login.error) throw new Error(`${email} cannot log in: run npm run dev:users (${login.error.message})`)
  }
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
})

afterAll(async () => {
  for (const [client, channel] of channels) await client.removeChannel(channel)
  for (const client of [waiter, manager]) if (client) await client.auth.signOut()
  if (db) {
    // Safety net for test 4 if it stopped half way.
    await db.query('drop trigger if exists t75_int_fail on public.status_events')
    await db.query('drop function if exists public.t75_int_fail()')
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

describe('cash payment through PostgREST (T7.5)', () => {
  it(
    'the preview\'s change is what gets recorded, and waiter_get_bill shows the paid bill',
    async () => {
      const table = await newTable('preview')
      const { billId } = await waiterOrder(table.id, [await tea()])

      const preview = await waiter.rpc('waiter_preview_cash', { p_bill_id: billId, p_cash_received: 500 })
      expect(preview.error).toBeNull()
      expect(preview.data).toEqual({ amount_due: 25, cash_received: 500, enough: true, change_given: 475, short_by: null })
      const short = await waiter.rpc('waiter_preview_cash', { p_bill_id: billId, p_cash_received: 20 })
      expect(short.data).toEqual({ amount_due: 25, cash_received: 20, enough: false, change_given: null, short_by: 5 })

      const due = (preview.data as { amount_due: number }).amount_due
      const paid = await pay(waiter, billId, 500, due)
      expect(paid.error).toBeNull()
      const [row] = paid.data as PayRow[]
      expect([row.amount_due, row.change_given]).toEqual([due, (preview.data as { change_given: number }).change_given])

      const bill = await waiter.rpc('waiter_get_bill', { p_bill_id: billId })
      expect(bill.error).toBeNull()
      const doc = bill.data as { bill: { status: string; payments: Record<string, unknown>[] } }
      expect(doc.bill.status).toBe('paid')
      expect(doc.bill.payments).toHaveLength(1)
      expect(doc.bill.payments[0]).toMatchObject({
        method: 'cash',
        amount_due: 25,
        cash_received: 500,
        change_given: 475,
        received_by_name: 'เด็กเสิร์ฟ 1',
        voided: null,
      })
      expect(JSON.stringify(bill.data)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)

      const after = await waiter.rpc('waiter_preview_cash', { p_bill_id: billId, p_cash_received: 500 })
      expect(after.error?.message).toBe('bill_not_open')
    },
    TIMEOUT_MS,
  )

  it(
    'waiter1 and manager1 receive the same bill at the same time: one payment, the other bill_not_open',
    async () => {
      const table = await newTable('two-devices')
      const { billId } = await waiterOrder(table.id, [await tea()])

      const hold = await holdBill(billId)
      const both = [pay(waiter, billId, 100, 25), pay(manager, billId, 500, 25)]
      await waitingOnLock(['staff_record_payment', 'staff_record_payment'])
      await hold.release()
      const [w, m] = await Promise.all(both)

      const outcomes = [w, m].map((r) => (r.error ? r.error.message : 'paid')).sort()
      expect(outcomes).toEqual(['bill_not_open', 'paid'])
      const live = await oneRow<{ n: number }>(
        'select count(*)::int as n from public.payments where bill_id = $1 and voided_at is null',
        [billId],
      )
      expect(live.n).toBe(1)
      const all = await oneRow<{ n: number }>('select count(*)::int as n from public.payments where bill_id = $1', [billId])
      expect(all.n).toBe(1)
      expect(await inconsistentBills(table.id)).toEqual([])
    },
    TIMEOUT_MS,
  )

  it(
    'paying while the customer orders more: bill_total_changed or paid with the locked total, never a mismatch',
    async () => {
      const table = await newTable('customer-more')
      const { billId } = await waiterOrder(table.id, [await tea()])
      const line = await tea()

      const hold = await holdBill(billId)
      const order = Promise.resolve(
        customer.rpc('customer_place_order', { p_token: table.token, p_lines: [line], p_request_id: randomUUID() }),
      )
      const payment = pay(waiter, billId, 100, 25)
      await waitingOnLock(['customer_place_order', 'staff_record_payment'])
      await hold.release()
      const [o, p] = await Promise.all([order, payment])

      expect(o.error).toBeNull()
      const status = await oneRow<{ status: string; total: number }>(
        'select status, public.bill_total(id) as total from public.bills where id = $1',
        [billId],
      )
      if (p.error) {
        // the round went in first: 25 + 25 = 50, the payment for 25 refused
        expect(p.error.message).toBe('bill_total_changed')
        expect(status).toEqual({ status: 'open', total: 50 })
      } else {
        // the payment went in first with the 25 it locked; the round opened a new bill
        expect((p.data as PayRow[])[0].amount_due).toBe(25)
        expect(status).toEqual({ status: 'paid', total: 25 })
      }
      expect(await inconsistentBills(table.id)).toEqual([])
    },
    TIMEOUT_MS,
  )

  it(
    'paying while another device cancels a dish: bill_total_changed or paid with the locked total, never a mismatch',
    async () => {
      const table = await newTable('cancel-dish')
      const { billId, orderId } = await waiterOrder(table.id, [await tea(), await tea()])
      const dish = await oneRow<{ id: string }>('select min(id) as id from public.order_items where order_id = $1', [orderId])

      const hold = await holdBill(billId)
      const cancel = Promise.resolve(
        manager.rpc('staff_cancel_order_item', { p_order_item_id: Number(dish.id), p_reason: 'T75 int สั่งเกิน' }),
      )
      const payment = pay(waiter, billId, 100, 50)
      await waitingOnLock(['staff_cancel_order_item', 'staff_record_payment'])
      await hold.release()
      const [c, p] = await Promise.all([cancel, payment])

      const status = await oneRow<{ status: string; total: number }>(
        'select status, public.bill_total(id) as total from public.bills where id = $1',
        [billId],
      )
      if (p.error) {
        expect(p.error.message).toBe('bill_total_changed')
        expect(c.error).toBeNull()
        expect(status).toEqual({ status: 'open', total: 25 })
      } else {
        expect((p.data as PayRow[])[0].amount_due).toBe(50)
        expect(c.error?.message).toBe('bill_not_open')
        expect(status).toEqual({ status: 'paid', total: 50 })
      }
      expect(await inconsistentBills(table.id)).toEqual([])
    },
    TIMEOUT_MS,
  )

  // The race above usually lets the payment win. These two force each order
  // through the lock queue: the first call is seen waiting on the held bill
  // before the second one is sent, so it gets the bill first on release.
  it.each([
    ['the cancel first', 'cancel'],
    ['the payment first', 'pay'],
  ] as const)(
    'paying while another device cancels a dish, %s: each branch on its own',
    async (_label, first) => {
      const table = await newTable(`cancel-${first}-first`)
      const { billId, orderId } = await waiterOrder(table.id, [await tea(), await tea()])
      const dish = await oneRow<{ id: string }>('select min(id) as id from public.order_items where order_id = $1', [orderId])
      const startCancel = () =>
        Promise.resolve(manager.rpc('staff_cancel_order_item', { p_order_item_id: Number(dish.id), p_reason: 'T75 int สั่งเกิน' }))

      const hold = await holdBill(billId)
      let cancel: Promise<RpcResult>
      let payment: Promise<RpcResult>
      if (first === 'cancel') {
        cancel = startCancel()
        await waitingOnLock(['staff_cancel_order_item'])
        payment = pay(waiter, billId, 100, 50)
      } else {
        payment = pay(waiter, billId, 100, 50)
        await waitingOnLock(['staff_record_payment'])
        cancel = startCancel()
      }
      await waitingOnLock(['staff_cancel_order_item', 'staff_record_payment'])
      await hold.release()
      const [c, p] = await Promise.all([cancel, payment])

      const status = await oneRow<{ status: string; total: number }>(
        'select status, public.bill_total(id) as total from public.bills where id = $1',
        [billId],
      )
      if (first === 'cancel') {
        // 25 + 25 with one cancelled = 25; the payment for 50 is refused
        expect(c.error).toBeNull()
        expect(p.error?.message).toBe('bill_total_changed')
        expect(status).toEqual({ status: 'open', total: 25 })
        const n = await oneRow<{ n: number }>('select count(*)::int as n from public.payments where bill_id = $1', [billId])
        expect(n.n).toBe(0)
      } else {
        expect(p.error).toBeNull()
        expect((p.data as PayRow[])[0].amount_due).toBe(50)
        expect(c.error?.message).toBe('bill_not_open')
        expect(status).toEqual({ status: 'paid', total: 50 })
      }
      expect(await inconsistentBills(table.id)).toEqual([])
    },
    TIMEOUT_MS,
  )

  it(
    'a failure after the payment row is written leaves no payment, the bill open and no signal',
    async () => {
      const table = await newTable('fail')
      const { billId, orderId } = await waiterOrder(table.id, [await tea()])

      // Raises on the bill's status_events row, i.e. step (9), after the
      // payment (7) and the bill update (8). Only for this bill.
      await db.query(`
        create function public.t75_int_fail() returns trigger language plpgsql as $f$
        begin
          if new.entity_type = 'bill' and new.entity_id = ${billId} then
            raise exception 't75_int_fail';
          end if;
          return new;
        end $f$`)
      await db.query(`create trigger t75_int_fail before insert on public.status_events
                        for each row execute function public.t75_int_fail()`)
      const mark = await oneRow<{ id: string }>('select coalesce(max(id), 0) as id from public.kitchen_board_signals')
      let failed: RpcResult
      try {
        failed = await pay(waiter, billId, 100, 25)
      } finally {
        await db.query('drop trigger t75_int_fail on public.status_events')
        await db.query('drop function public.t75_int_fail()')
      }

      expect(failed.error?.message).toBe('t75_int_fail')
      const payments = await oneRow<{ n: number }>('select count(*)::int as n from public.payments where bill_id = $1', [billId])
      expect(payments.n).toBe(0)
      const bill = await oneRow<{ status: string; closed_at: Date | null }>(
        'select status, closed_at from public.bills where id = $1',
        [billId],
      )
      expect(bill).toEqual({ status: 'open', closed_at: null })
      const signals = await oneRow<{ n: number }>(
        'select count(*)::int as n from public.kitchen_board_signals where id > $1 and order_id = $2',
        [mark.id, orderId],
      )
      expect(signals.n).toBe(0)

      // Nothing was left behind: the same payment now goes through.
      const again = await pay(waiter, billId, 100, 25)
      expect(again.error).toBeNull()
      expect((again.data as PayRow[])[0].change_given).toBe(75)
    },
    TIMEOUT_MS,
  )

  it(
    'Realtime: waiter1 subscribed to kitchen_board_signals gets a signal when a bill is paid',
    async () => {
      const events: Record<string, unknown>[] = []
      await listen(waiter, events)

      // Realtime may start listening a little after SUBSCRIBED (see
      // kitchen-board.int.test.ts): write a signal as the owner until one
      // arrives, up to 30 s.
      const ready = await newTable('ready')
      const { orderId: readyOrder } = await waiterOrder(ready.id, [await tea()])
      let delivered = false
      for (let i = 0; i < 15 && !delivered; i++) {
        const row = await oneRow<{ id: string }>(
          'insert into public.kitchen_board_signals (order_id) values ($1) returning id',
          [readyOrder],
        )
        delivered = await waitFor(() => events.some((e) => String(e.id) === row.id), 2000)
      }
      expect(delivered).toBe(true)

      const table = await newTable('realtime')
      const { billId, orderId } = await waiterOrder(table.id, [await tea()])
      await waitFor(() => events.some((e) => Number(e.order_id) === orderId), 5000) // the order's own signal
      const before = events.length

      const paid = await pay(waiter, billId, 100, 25)
      expect(paid.error).toBeNull()
      expect(await waitFor(() => events.slice(before).some((e) => Number(e.order_id) === orderId), 10_000)).toBe(true)
      const signal = events.slice(before).find((e) => Number(e.order_id) === orderId)!
      expect(Object.keys(signal).sort()).toEqual(['at', 'id', 'order_id'])
    },
    TIMEOUT_MS,
  )
})
