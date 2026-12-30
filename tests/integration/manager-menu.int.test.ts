// T2.4 (part 1): the manager's menu functions, against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side is in supabase/tests/database/31_manager_menu_test.sql.
// Here:
//   1. what a client gets from PostgREST: manager1 reads and changes; waiter1
//      and kitchen1 get staff_not_allowed; anon is refused (no execute)
//   2. a decimal price is refused with 22P02 and nothing changes
//   3. two real connections: an order and a change of the same menu row run
//      one after the other, in both orders (the order keeps the price it was
//      made with)
//
// The menu row changed here is น้ำเปล่าขวด (SPEC 6.5: 10 baht), which no
// other integration or e2e test orders. It is put back after every test.
// History rows stay (menu_changes is append only), so they are read from
// the last id seen before each test.
//
// The two connections log in to Postgres as the owner; "manager" is that
// connection with role authenticated and manager1's id, inside one
// transaction. Timing is decided by the database (wait_event_type = 'Lock'),
// as in order-payment-race.int.test.ts. Never prints the URL or a password.

import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const MANAGER1 = 'noodle-shop+manager1@example.com'
const ITEM = 'น้ำเปล่าขวด'
const LOCK_WAIT_MS = 5000
const TEST_TIMEOUT_MS = 30_000

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

function newClient(): SupabaseClient {
  return createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
}

let manager: SupabaseClient
let waiter: SupabaseClient
let kitchen: SupabaseClient
let anon: SupabaseClient
let db: pg.Client
let managerId = ''
let itemId = 0
let variantId = 0
let lastChange = 0
const tables: number[] = []
const conns: pg.Client[] = []

async function current(): Promise<{ price: number; on: boolean }> {
  const r = await db.query<{ price: number; on: boolean }>(
    'select price, is_available as on from public.menu_variants where id = $1',
    [variantId],
  )
  return r.rows[0]
}

async function changes(): Promise<Record<string, unknown>[]> {
  const r = await db.query(
    `select kind, target_id::int, old_price, new_price, old_available, new_available, changed_by, changed_by_name
       from public.menu_changes where id > $1 and target_id = $2 order by id`,
    [lastChange, variantId],
  )
  return r.rows as Record<string, unknown>[]
}

async function putBack() {
  await db.query('update public.menu_variants set price = 10, is_available = true where id = $1', [variantId])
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

  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  manager = newClient()
  waiter = newClient()
  kitchen = newClient()
  anon = newClient()
  for (const [client, email] of [
    [manager, MANAGER1],
    [waiter, 'noodle-shop+waiter1@example.com'],
    [kitchen, 'noodle-shop+kitchen1@example.com'],
  ] as const) {
    const login = await client.auth.signInWithPassword({ email, password })
    if (login.error) throw new Error(`${email} cannot log in: run npm run dev:users (${login.error.code ?? login.error.message})`)
  }
  managerId = (await db.query<{ id: string }>('select id from auth.users where email = $1', [MANAGER1])).rows[0].id
  const row = await db.query<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = $1 and v.name = 'ราคาเดียว'`,
    [ITEM],
  )
  expect(row.rows).toHaveLength(1)
  itemId = Number(row.rows[0].item_id)
  variantId = Number(row.rows[0].variant_id)
})

beforeEach(async () => {
  await putBack()
  const r = await db.query<{ id: string }>('select coalesce(max(id), 0) as id from public.menu_changes')
  lastChange = Number(r.rows[0].id)
})

// Roll back and close the two-connection clients (also after a failure), then
// put the menu row back.
afterEach(async () => {
  const open = conns.splice(0)
  await Promise.all(
    open.map(async (c) => {
      await c.query('rollback').catch(() => {})
      await c.end().catch(() => {})
    }),
  )
  await putBack()
})

afterAll(async () => {
  for (const client of [manager, waiter, kitchen]) if (client) await client.auth.signOut()
  if (db) {
    if (tables.length > 0) {
      await db.query(
        `select public.cancel_bill(b.id, 'int: left by manager-menu', $2::uuid)
           from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
        [tables, managerId],
      )
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [tables])
    }
    await db.end()
  }
})

const setPrice = (client: SupabaseClient, expected: unknown, price: unknown) =>
  client.rpc('manager_set_price', {
    p_kind: 'variant',
    p_id: variantId,
    p_expected_price: expected,
    p_price: price,
  })

describe('through PostgREST', () => {
  it('manager1 reads the whole menu', async () => {
    const { data, error } = await manager.rpc('manager_get_menu')
    expect(error).toBeNull()
    expect(Object.keys(data as object).sort()).toEqual(['categories', 'option_groups', 'server_now'])
  })

  it('manager1 changes a price; the history names manager1', async () => {
    const { data, error } = await setPrice(manager, 10, 11)
    expect(error).toBeNull()
    expect(data).toMatchObject({ kind: 'variant', id: variantId, changed: true, price: 11 })
    expect((await current()).price).toBe(11)
    const name = (
      await db.query<{ display_name: string }>('select display_name from public.staff where user_id = $1', [managerId])
    ).rows[0].display_name
    expect(await changes()).toEqual([
      {
        kind: 'variant',
        target_id: variantId,
        old_price: 10,
        new_price: 11,
        old_available: null,
        new_available: null,
        changed_by: managerId,
        changed_by_name: name,
      },
    ])
  })

  it.each([
    ['waiter1', () => waiter],
    ['kitchen1', () => kitchen],
  ])('%s gets staff_not_allowed and nothing changes', async (_name, client) => {
    for (const call of [
      () => client().rpc('manager_get_menu'),
      () => setPrice(client(), 10, 11),
      () => client().rpc('manager_set_available', { p_kind: 'variant', p_id: variantId, p_expected: true, p_available: false }),
    ]) {
      const { data, error } = await call()
      expect(data).toBeNull()
      expect(error).toMatchObject({ code: 'P0001', message: 'staff_not_allowed' })
    }
    expect(await current()).toEqual({ price: 10, on: true })
    expect(await changes()).toEqual([])
  })

  it('anon is refused (42501)', async () => {
    for (const call of [
      () => anon.rpc('manager_get_menu'),
      () => setPrice(anon, 10, 11),
      () => anon.rpc('manager_set_available', { p_kind: 'item', p_id: itemId, p_expected: true, p_available: false }),
    ]) {
      const { error } = await call()
      expect(error?.code).toBe('42501')
    }
    expect(await current()).toEqual({ price: 10, on: true })
  })

  it.each([
    ['price 50.5', 10, 50.5],
    ['price "50.5"', 10, '50.5'],
    ['expected price 10.5', 10.5, 11],
  ])('a decimal %s is refused with 22P02, not rounded', async (_name, expected, price) => {
    const { data, error } = await setPrice(manager, expected, price)
    expect(data).toBeNull()
    expect(error?.code).toBe('22P02')
    expect((await current()).price).toBe(10)
    expect(await changes()).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Two connections
// ---------------------------------------------------------------------------

async function connect(): Promise<{ client: pg.Client; pid: number }> {
  const client = new pg.Client({ connectionString: dbUrl })
  await client.connect()
  conns.push(client)
  await client.query("set lock_timeout = '15s'")
  const { rows } = await client.query<{ pid: number }>('select pg_backend_pid() as pid')
  return { client, pid: rows[0].pid }
}

async function expectWaitingOnLock(pid: number): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS
  while (Date.now() < deadline) {
    const { rows } = await db.query<{ wait_event_type: string | null }>(
      'select wait_event_type from pg_stat_activity where pid = $1',
      [pid],
    )
    if (rows[0]?.wait_event_type === 'Lock') return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`ไม่ได้รอล็อก: pid ${pid} ไม่ได้รอภายใน ${LOCK_WAIT_MS} ms`)
}

/** Starts a query; the promise never rejects. */
function start(client: pg.Client, text: string, values: unknown[] = []) {
  return client.query(text, values).then(
    (r) => ({ ok: true as const, rows: r.rows as Record<string, unknown>[], code: undefined, message: '' }),
    (e: pg.DatabaseError) => ({ ok: false as const, rows: [], code: e.code, message: e.message }),
  )
}

async function asManager(client: pg.Client) {
  await client.query('begin')
  await client.query("select set_config('request.jwt.claim.sub', $1, true)", [managerId])
  await client.query('set local role authenticated')
}

async function newTable(): Promise<number> {
  const name = `t24-int-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
  const r = await db.query<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9400) returning id`,
    [name],
  )
  tables.push(Number(r.rows[0].id))
  return Number(r.rows[0].id)
}

const order = (client: pg.Client, tableId: number) =>
  start(client, 'select order_id from public.place_order($1, $2::jsonb)', [
    tableId,
    JSON.stringify([{ item_id: itemId, variant_id: variantId, options: [], quantity: 1 }]),
  ])

async function paid(orderId: unknown): Promise<number> {
  const r = await db.query<{ unit_price: number }>(
    `select p.unit_price from public.order_item_prices p
       join public.order_items i on i.id = p.order_item_id where i.order_id = $1`,
    [orderId],
  )
  return r.rows[0].unit_price
}

const PRICE_SQL = "select public.manager_set_price('variant', $1, 10, 11) as answer"
const OFF_SQL = "select public.manager_set_available('variant', $1, true, false) as answer"

describe('an order and a menu change at the same time', () => {
  it(
    'the order is first: the price change waits; the order keeps the old price',
    async () => {
      const tableId = await newTable()
      const customer = await connect()
      const boss = await connect()
      await customer.client.query('begin')
      const placed = await order(customer.client, tableId)
      expect(placed.ok, placed.message).toBe(true)

      await asManager(boss.client)
      const change = start(boss.client, PRICE_SQL, [variantId])
      await expectWaitingOnLock(boss.pid)

      await customer.client.query('commit')
      const changed = await change
      expect(changed.ok, changed.message).toBe(true)
      await boss.client.query('commit')

      expect(await paid(placed.rows[0].order_id)).toBe(10)
      expect((await current()).price).toBe(11)
      const next = await order(customer.client, tableId)
      expect(next.ok, next.message).toBe(true)
      expect(await paid(next.rows[0].order_id)).toBe(11)
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'the price change is first: the order waits and pays the new price',
    async () => {
      const tableId = await newTable()
      const customer = await connect()
      const boss = await connect()
      await asManager(boss.client)
      const changed = await start(boss.client, PRICE_SQL, [variantId])
      expect(changed.ok, changed.message).toBe(true)

      const placing = order(customer.client, tableId)
      await expectWaitingOnLock(customer.pid)

      await boss.client.query('commit')
      const placed = await placing
      expect(placed.ok, placed.message).toBe(true)
      expect(await paid(placed.rows[0].order_id)).toBe(11)
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'the order is first: switching the dish off waits; the order stands, the next one is refused',
    async () => {
      const tableId = await newTable()
      const customer = await connect()
      const boss = await connect()
      await customer.client.query('begin')
      const placed = await order(customer.client, tableId)
      expect(placed.ok, placed.message).toBe(true)

      await asManager(boss.client)
      const change = start(boss.client, OFF_SQL, [variantId])
      await expectWaitingOnLock(boss.pid)

      await customer.client.query('commit')
      expect((await change).ok).toBe(true)
      await boss.client.query('commit')

      expect(await paid(placed.rows[0].order_id)).toBe(10)
      expect(await order(customer.client, tableId)).toMatchObject({ ok: false, code: 'P0001', message: 'variant_unavailable' })
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'switching the dish off is first: the waiting order is refused',
    async () => {
      const tableId = await newTable()
      const customer = await connect()
      const boss = await connect()
      await asManager(boss.client)
      const off = await start(boss.client, OFF_SQL, [variantId])
      expect(off.ok, off.message).toBe(true)

      const placing = order(customer.client, tableId)
      await expectWaitingOnLock(customer.pid)

      await boss.client.query('commit')
      expect(await placing).toMatchObject({ ok: false, code: 'P0001', message: 'variant_unavailable' })
      const none = await db.query('select count(*)::int as n from public.bills where table_id = $1', [tableId])
      expect(none.rows[0].n).toBe(0)
    },
    TEST_TIMEOUT_MS,
  )
})
