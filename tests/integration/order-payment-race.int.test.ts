// The payment race: place_order and record_payment running at the same time on the
// same bill, against the LOCAL Supabase database (two real connections).
// T3.9 / T3.10 (at the end): cancel_order_item vs record_payment, and two
// kitchen screens calling set_kitchen_status on the same order.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users (waiter1 receives the money).
//
// Connects straight to Postgres with the pg library as the database owner
// (SUPABASE_DB_URL from `npm run db:status`), because both functions are
// internal (no execute for anon / authenticated). Refuses to run unless the
// host is localhost / 127.0.0.1, and never prints the URL or the password.
//
// Rows committed here cannot be deleted (bills / orders are never deleted),
// so every test makes its own table with a unique name.
//
// Timing is decided by the database, not by sleeping: before letting the
// first transaction finish, the test waits until pg_stat_activity shows the
// other connection's backend with wait_event_type = 'Lock' ("waiting for a
// heavyweight lock", PostgreSQL 17 manual, 27.2.3). If that does not happen
// within LOCK_WAIT_MS the test fails with "ไม่ได้รอล็อก".
//
// Money values are literals from SPEC.md section 6, never computed here:
//   first order = กะเพรา หมูสับ x2 + ชาไทย = 145   (SPEC 6.6, 6.5)
//   ชาไทย x1 = 25                                  (SPEC 6.5)
//   145 + ชาไทย = 170; cash 500 -> change 330

import pg from 'pg'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const WAITER1 = 'noodle-shop+waiter1@example.com'
const LOCK_WAIT_MS = 5000
const TEST_TIMEOUT_MS = 30000

type CallResult =
  | { ok: true; rows: Record<string, unknown>[] }
  | { ok: false; code: string | undefined; message: string }

type Conn = {
  name: string
  client: pg.Client
  pid: number
  // A query that was started but not awaited yet (it may be waiting on a lock).
  pending: Promise<CallResult> | null
}

const conns: Conn[] = []

async function connect(name: string): Promise<Conn> {
  const client = new pg.Client({ connectionString: dbUrl })
  await client.connect()
  const conn: Conn = { name, client, pid: 0, pending: null }
  conns.push(conn)
  // Safety net: no statement waits on a lock forever, even if a test is wrong.
  await client.query("set lock_timeout = '15s'")
  const { rows } = await client.query<{ pid: number }>('select pg_backend_pid() as pid')
  conn.pid = rows[0].pid
  return conn
}

// Starts a query without waiting for it. The promise never rejects: errors are
// returned as { ok: false, code, message } (code = SQLSTATE).
function start(conn: Conn, text: string, values: unknown[] = []): Promise<CallResult> {
  const p = conn.client.query(text, values).then(
    (r): CallResult => ({ ok: true, rows: r.rows }),
    (e: pg.DatabaseError): CallResult => ({ ok: false, code: e.code, message: e.message }),
  )
  conn.pending = p
  void p.then(() => {
    if (conn.pending === p) conn.pending = null
  })
  return p
}

async function run(conn: Conn, text: string, values: unknown[] = []): Promise<CallResult> {
  return start(conn, text, values)
}

// Waits (polling from `observer`) until `waiter`'s backend is waiting on a lock.
async function expectWaitingOnLock(observer: Conn, waiter: Conn): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS
  let last: unknown = null
  while (Date.now() < deadline) {
    const { rows } = await observer.client.query<{ wait_event_type: string | null }>(
      'select wait_event_type from pg_stat_activity where pid = $1',
      [waiter.pid],
    )
    last = rows[0]?.wait_event_type ?? null
    if (last === 'Lock') return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(
    `ไม่ได้รอล็อก: ${waiter.name} (pid ${waiter.pid}) ไม่มี wait_event_type = 'Lock' ภายใน ${LOCK_WAIT_MS} ms (ล่าสุด: ${String(last)})`,
  )
}

async function oneRow(conn: Conn, text: string, values: unknown[] = []): Promise<Record<string, unknown>> {
  const r = await run(conn, text, values)
  if (!r.ok) throw new Error(`${conn.name}: ${r.code} ${r.message}`)
  expect(r.rows, text).toHaveLength(1)
  return r.rows[0]
}

// Menu line by item / variant name; the names must match exactly one row.
async function line(conn: Conn, item: string, variant: string, quantity: number) {
  const r = await run(
    conn,
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v
       join public.menu_items i on i.id = v.item_id
      where i.name = $1 and v.name = $2`,
    [item, variant],
  )
  if (!r.ok || r.rows.length !== 1) throw new Error(`test data: ${item} / ${variant} not found exactly once`)
  // bigint columns come back as strings; place_order needs JSON numbers.
  return {
    item_id: Number(r.rows[0].item_id),
    variant_id: Number(r.rows[0].variant_id),
    options: [],
    quantity,
  }
}

async function newTable(conn: Conn): Promise<string> {
  const name = `race-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const row = await oneRow(conn, `insert into public.tables (name, kind) values ($1, 'dine_in') returning id`, [name])
  return String(row.id)
}

function placeOrder(conn: Conn, tableId: string, lines: unknown[]): Promise<CallResult> {
  return start(conn, 'select bill_id, order_id from public.place_order($1, $2::jsonb)', [
    tableId,
    JSON.stringify(lines),
  ])
}

function payCash(conn: Conn, billId: string, received: number, staffId: string, expected: number) {
  return start(
    conn,
    `select payment_id, amount_due, change_given
       from public.record_payment($1, 'cash', $2, $3, $4)`,
    [billId, received, staffId, expected],
  )
}

async function billState(conn: Conn, billId: string) {
  const row = await oneRow(
    conn,
    'select b.status, public.bill_total(b.id) as total from public.bills b where b.id = $1',
    [billId],
  )
  return { status: row.status, total: row.total }
}

// First order (145) on a new table, committed. Returns table id and bill id.
async function tableWithFirstOrder(conn: Conn) {
  const tableId = await newTable(conn)
  const lines = [await line(conn, 'กะเพรา', 'หมูสับ', 2), await line(conn, 'ชาไทย', 'ราคาเดียว', 1)]
  const r = await placeOrder(conn, tableId, lines)
  if (!r.ok) throw new Error(`first order: ${r.code} ${r.message}`)
  const billId = String(r.rows[0].bill_id)
  expect(await billState(conn, billId)).toEqual({ status: 'open', total: 145 }) // SPEC 6.6, 6.5
  return { tableId, billId }
}

let waiterId = ''

beforeAll(async () => {
  if (!dbUrl) throw new Error('Missing in .env: SUPABASE_DB_URL (see .env.example)')
  let host: string
  try {
    host = new URL(dbUrl).hostname
  } catch {
    throw new Error('SUPABASE_DB_URL is not a valid URL')
  }
  if (host !== 'localhost' && host !== '127.0.0.1') {
    throw new Error(`Refusing to run: SUPABASE_DB_URL host "${host}" is not local`)
  }
  const c = await connect('setup')
  const r = await run(c, 'select id from auth.users where email = $1', [WAITER1])
  if (!r.ok || r.rows.length !== 1) throw new Error(`${WAITER1} not found: run npm run dev:users`)
  waiterId = String(r.rows[0].id)
  await cleanup()
})

// Roll back whatever is still open and close every connection, even when a
// test failed half-way. Idle connections first: rolling them back releases
// their locks, so a connection still waiting on a lock can finish.
async function cleanup() {
  const all = conns.splice(0)
  const rollback = (c: Conn) => c.client.query('rollback').catch(() => {})
  for (const c of all.filter((c) => !c.pending)) await rollback(c)
  for (const c of all.filter((c) => c.pending)) {
    await c.pending
    await rollback(c)
  }
  await Promise.all(all.map((c) => c.client.end().catch(() => {})))
}

afterEach(cleanup)

describe('place_order and record_payment on the same bill at the same time', () => {
  it(
    'payment holds the bill first: the new order waits, then opens a NEW bill (C8), never the paid one',
    async () => {
      const A = await connect('A (record_payment)')
      const B = await connect('B (place_order)')
      const { tableId, billId: paidBillId } = await tableWithFirstOrder(A)
      const tea = await line(A, 'ชาไทย', 'ราคาเดียว', 1)

      await run(A, 'begin')
      const pay = await payCash(A, paidBillId, 500, waiterId, 145)
      expect(pay.ok, JSON.stringify(pay)).toBe(true)

      const order = placeOrder(B, tableId, [tea])
      await expectWaitingOnLock(A, B)

      expect((await run(A, 'commit')).ok).toBe(true)
      const r = await order
      if (!r.ok) throw new Error(`B place_order: ${r.code} ${r.message}`)
      const newBillId = String(r.rows[0].bill_id)

      expect(newBillId, 'ชาไทยเข้าบิลที่จ่ายแล้ว').not.toBe(paidBillId)
      expect(await billState(A, newBillId)).toEqual({ status: 'open', total: 25 }) // SPEC 6.5
      expect(await billState(A, paidBillId)).toEqual({ status: 'paid', total: 145 }) // SPEC 6.6, 6.5
      const payment = await oneRow(A, 'select amount_due from public.payments where bill_id = $1', [paidBillId])
      expect(payment.amount_due).toBe(145)
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'order holds the bill first: the payment waits, then sees the new total and is rejected with bill_total_changed',
    async () => {
      const A = await connect('A (record_payment)')
      const B = await connect('B (place_order)')
      const { tableId, billId } = await tableWithFirstOrder(A)
      const tea = await line(B, 'ชาไทย', 'ราคาเดียว', 1)

      await run(B, 'begin')
      const order = await placeOrder(B, tableId, [tea])
      if (!order.ok) throw new Error(`B place_order: ${order.code} ${order.message}`)
      expect(String(order.rows[0].bill_id)).toBe(billId)

      const pay = payCash(A, billId, 500, waiterId, 145)
      await expectWaitingOnLock(B, A)

      expect((await run(B, 'commit')).ok).toBe(true)
      const r = await pay
      expect(r).toMatchObject({ ok: false, code: 'P0001', message: 'bill_total_changed' })
      const none = await run(A, 'select count(*)::int as n from public.payments where bill_id = $1', [billId])
      expect(none.ok && none.rows[0].n).toBe(0)

      const retry = await payCash(A, billId, 500, waiterId, 170) // 145 + 25
      if (!retry.ok) throw new Error(`retry: ${retry.code} ${retry.message}`)
      expect(retry.rows[0]).toMatchObject({ amount_due: 170, change_given: 330 }) // 500 - 170
      expect(await billState(A, billId)).toEqual({ status: 'paid', total: 170 })
    },
    TEST_TIMEOUT_MS,
  )
})

// T3.9 / T3.10: cancel_order_item locks the bill FOR UPDATE first (as
// place_order since 20261114074118), so cancelling a dish and recording the
// payment on the same bill run one after the other. set_kitchen_status
// locks the order FOR UPDATE, so two kitchen screens pressing at once
// (T6.2) run one after the other and the second sees the new status.
// Users from npm run dev:users: waiter1 (cancels / receives), kitchen1 and
// kitchen2 (two kitchen screens).

async function staffId(conn: Conn, email: string): Promise<string> {
  const r = await run(conn, 'select id from auth.users where email = $1', [email])
  if (!r.ok || r.rows.length !== 1) throw new Error(`${email} not found: run npm run dev:users`)
  return String(r.rows[0].id)
}

async function dishId(conn: Conn, billId: string, itemName: string): Promise<string> {
  const row = await oneRow(
    conn,
    `select i.id from public.order_items i join public.orders o on o.id = i.order_id
      where o.bill_id = $1 and i.item_name = $2`,
    [billId, itemName],
  )
  return String(row.id)
}

function cancelDish(conn: Conn, itemId: string, reason: string, staff: string) {
  return start(conn, 'select public.cancel_order_item($1, $2, $3)', [itemId, reason, staff])
}

function setKitchen(conn: Conn, orderId: string, to: string, staff: string) {
  return start(conn, 'select public.set_kitchen_status($1, $2, $3)', [orderId, to, staff])
}

describe('cancelling a dish and recording the payment on the same bill at the same time (T3.10)', () => {
  it(
    'payment holds the bill first: the cancel waits, then is rejected with bill_not_open; the dish stays',
    async () => {
      const A = await connect('A (record_payment)')
      const B = await connect('B (cancel_order_item)')
      const { billId } = await tableWithFirstOrder(A)
      const tea = await dishId(A, billId, 'ชาไทย')

      await run(A, 'begin')
      const pay = await payCash(A, billId, 500, waiterId, 145)
      expect(pay.ok, JSON.stringify(pay)).toBe(true)

      const cancel = cancelDish(B, tea, 'ลูกค้าเปลี่ยนใจ', waiterId)
      await expectWaitingOnLock(A, B)

      expect((await run(A, 'commit')).ok).toBe(true)
      expect(await cancel).toMatchObject({ ok: false, code: 'P0001', message: 'bill_not_open' })

      expect(await billState(A, billId)).toEqual({ status: 'paid', total: 145 }) // SPEC 6.6, 6.5
      const dish = await oneRow(A, 'select status from public.order_items where id = $1', [tea])
      expect(dish.status).toBe('active')
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'cancel holds the bill first: the payment waits, then is rejected with bill_total_changed',
    async () => {
      const A = await connect('A (record_payment)')
      const B = await connect('B (cancel_order_item)')
      const { billId } = await tableWithFirstOrder(A)
      const tea = await dishId(A, billId, 'ชาไทย')

      await run(B, 'begin')
      const cancel = await cancelDish(B, tea, 'ลูกค้าเปลี่ยนใจ', waiterId)
      expect(cancel.ok, JSON.stringify(cancel)).toBe(true)

      const pay = payCash(A, billId, 500, waiterId, 145)
      await expectWaitingOnLock(B, A)

      expect((await run(B, 'commit')).ok).toBe(true)
      expect(await pay).toMatchObject({ ok: false, code: 'P0001', message: 'bill_total_changed' })
      const none = await run(A, 'select count(*)::int as n from public.payments where bill_id = $1', [billId])
      expect(none.ok && none.rows[0].n).toBe(0)

      const retry = await payCash(A, billId, 500, waiterId, 120) // 145 - ชาไทย 25
      if (!retry.ok) throw new Error(`retry: ${retry.code} ${retry.message}`)
      expect(retry.rows[0]).toMatchObject({ amount_due: 120, change_given: 380 }) // 500 - 120
      expect(await billState(A, billId)).toEqual({ status: 'paid', total: 120 })
    },
    TEST_TIMEOUT_MS,
  )
})

describe('two kitchen screens change the same order at the same time (T3.10, T6.2)', () => {
  it(
    'both press "cooking": the second waits, then is rejected (cooking -> cooking); one event only',
    async () => {
      const A = await connect('A (kitchen1)')
      const B = await connect('B (kitchen2)')
      const kitchen1 = await staffId(A, 'noodle-shop+kitchen1@example.com')
      const kitchen2 = await staffId(A, 'noodle-shop+kitchen2@example.com')
      const { billId } = await tableWithFirstOrder(A)
      const order = await oneRow(A, 'select id from public.orders where bill_id = $1', [billId])
      const orderId = String(order.id)

      await run(A, 'begin')
      const first = await setKitchen(A, orderId, 'cooking', kitchen1)
      expect(first.ok, JSON.stringify(first)).toBe(true)

      const second = setKitchen(B, orderId, 'cooking', kitchen2)
      await expectWaitingOnLock(A, B)

      expect((await run(A, 'commit')).ok).toBe(true)
      expect(await second).toMatchObject({
        ok: false,
        code: 'P0001',
        message: 'kitchen_status_transition_not_allowed',
      })

      const after = await oneRow(
        A,
        `select o.kitchen_status,
                (select count(*)::int from public.status_events e
                  where e.entity_type = 'order' and e.entity_id = o.id) as events
           from public.orders o where o.id = $1`,
        [orderId],
      )
      expect(after).toEqual({ kitchen_status: 'cooking', events: 1 })
    },
    TEST_TIMEOUT_MS,
  )
})
