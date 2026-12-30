// T7.1 (part 1): the waiter screen's reads and cancels through supabase-js
// with real logins (publishable key), against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side is in supabase/tests/database/21_waiter_reads_test.sql.
// Here, what a staff screen gets from PostgREST with a real token:
//   1. waiter1 / manager1 read waiter_get_tables and waiter_get_table;
//      kitchen1 gets staff_not_allowed
//   2. staff_cancel_order_item / staff_cancel_order by rpc with waiter1's
//      token (carried from T4.3: the staff wrappers had no supabase-js test):
//      done -> waiter_get_table shows it cancelled and the total lower;
//      again -> item_already_cancelled / order_already_cancelled
//   3. two screens cancel the same dish at once (waiter1 on two clients;
//      waiter1 + manager1): one succeeds, the other gets
//      item_already_cancelled, one status_events row
//   4. a refused rpc (reason of 121 characters) changes nothing
//
// The orders are placed by waiter1 on a table made here; the table is
// switched off in afterAll.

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

type Cancelled = { reason: string; by_name: string; at: string; after_cooking: boolean } | null
type Item = { order_item_id: number; item_name: string; line_total: number; cancelled: Cancelled }
type Round = { round: number; order_id: number; source: string; kitchen_status: string; items: Item[] }
type TableDoc = {
  server_now: string
  table: { table_id: number; name: string; kind: string }
  bill: { bill_id: number; opened_at: string; total: number; rounds: Round[] } | null
}
type TablesDoc = {
  server_now: string
  tables: { table_id: number; name: string; kind: string; bill: { bill_id: number; total: number } | null }[]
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
let waiterB: SupabaseClient // waiter1 again: a second phone
let manager: SupabaseClient
let kitchen: SupabaseClient
let db: pg.Client
let tableId = 0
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

/** waiter1 orders on the test table; the new order's id and its dish ids. */
async function placeOrder(lines: { item: string; variant: string }[]): Promise<{ orderId: number; dishes: number[] }> {
  const placed = await waiter.rpc('staff_place_order', {
    p_table_id: tableId,
    p_lines: await Promise.all(lines.map((l) => menuLine(l.item, l.variant))),
  })
  if (placed.error) throw new Error(`staff_place_order: ${placed.error.message}`)
  const orderId = Number((placed.data as { order_id: number }[])[0].order_id)
  const dishes = await db.query<{ id: string }>('select id from public.order_items where order_id = $1 order by id', [orderId])
  return { orderId, dishes: dishes.rows.map((r) => Number(r.id)) }
}

async function readTable(client: SupabaseClient): Promise<TableDoc> {
  const { data, error } = await client.rpc('waiter_get_table', { p_table_id: tableId })
  if (error) throw new Error(`waiter_get_table: ${error.message}`)
  return data as TableDoc
}

function findItem(doc: TableDoc, dish: number): Item {
  const item = doc.bill?.rounds.flatMap((r) => r.items).find((i) => i.order_item_id === dish)
  if (!item) throw new Error(`dish ${dish} not in the answer`)
  return item
}

async function cancelEvents(dish: number): Promise<number> {
  const row = await oneRow<{ n: string }>(
    `select count(*) as n from public.status_events
      where entity_type = 'order_item' and entity_id = $1 and to_status = 'cancelled'`,
    [dish],
  )
  return Number(row.n)
}

async function dishState(dish: number): Promise<string> {
  const row = await oneRow<{ s: string }>(
    `select format('%s|%s|%s', status, coalesce(cancel_reason, '-'), coalesce(cancelled_by_name, '-')) as s
       from public.order_items where id = $1`,
    [dish],
  )
  return row.s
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
  waiterB = newClient()
  manager = newClient()
  kitchen = newClient()
  for (const [client, email] of [
    [waiter, 'noodle-shop+waiter1@example.com'],
    [waiterB, 'noodle-shop+waiter1@example.com'],
    [manager, 'noodle-shop+manager1@example.com'],
    [kitchen, 'noodle-shop+kitchen1@example.com'],
  ] as const) {
    const login = await client.auth.signInWithPassword({ email, password })
    if (login.error) throw new Error(`${email} cannot log in: run npm run dev:users (${login.error.message})`)
  }
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()

  const name = `t71-int-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9100) returning id`,
    [name],
  )
  tableId = Number(table.id)
  madeTables.push(tableId)
})

afterAll(async () => {
  for (const client of [waiter, waiterB, manager, kitchen]) if (client) await client.auth.signOut()
  if (db) {
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

describe('waiter reads and cancels through PostgREST (T7.1)', () => {
  it(
    'waiter1 and manager1 read both functions; kitchen1 gets staff_not_allowed',
    async () => {
      await placeOrder([{ item: 'ชาไทย', variant: 'ราคาเดียว' }])

      for (const client of [waiter, manager]) {
        const tables = await client.rpc('waiter_get_tables')
        expect(tables.error).toBeNull()
        const entry = (tables.data as TablesDoc).tables.find((t) => t.table_id === tableId)
        expect(entry?.bill?.total).toBe(25)

        const doc = await readTable(client)
        expect(doc.table.table_id).toBe(tableId)
        expect(doc.bill?.total).toBe(25)
      }

      const refusedTables = await kitchen.rpc('waiter_get_tables')
      expect(refusedTables.data).toBeNull()
      expect(refusedTables.error?.code).toBe('P0001')
      expect(refusedTables.error?.message).toBe('staff_not_allowed')
      const refusedTable = await kitchen.rpc('waiter_get_table', { p_table_id: tableId })
      expect(refusedTable.data).toBeNull()
      expect(refusedTable.error?.message).toBe('staff_not_allowed')
    },
    TIMEOUT_MS,
  )

  it(
    'staff_cancel_order_item / staff_cancel_order with waiter1\'s token: cancelled, total lower; again -> already cancelled',
    async () => {
      // กะเพรา หมูสับ 50 + ชาไทย 25 = 75, then ชาไทย 25 (SPEC 6)
      const first = await placeOrder([
        { item: 'กะเพรา', variant: 'หมูสับ' },
        { item: 'ชาไทย', variant: 'ราคาเดียว' },
      ])
      const second = await placeOrder([{ item: 'ชาไทย', variant: 'ราคาเดียว' }])
      const before = (await readTable(waiter)).bill?.total ?? 0
      const [, tea] = first.dishes

      const item = await waiter.rpc('staff_cancel_order_item', { p_order_item_id: tea, p_reason: 'สั่งผิด: int' })
      expect(item.error).toBeNull()
      let doc = await readTable(waiter)
      expect(findItem(doc, tea).cancelled).toMatchObject({ reason: 'สั่งผิด: int', by_name: 'เด็กเสิร์ฟ 1', after_cooking: false })
      expect(doc.bill?.total).toBe(before - 25)

      const again = await waiter.rpc('staff_cancel_order_item', { p_order_item_id: tea, p_reason: 'สั่งผิด: int' })
      expect(again.error?.code).toBe('P0001')
      expect(again.error?.message).toBe('item_already_cancelled')

      const order = await waiter.rpc('staff_cancel_order', { p_order_id: second.orderId, p_reason: 'ลูกค้าเปลี่ยนใจ' })
      expect(order.error).toBeNull()
      expect(order.data).toBe(1)
      doc = await readTable(waiter)
      expect(findItem(doc, second.dishes[0]).cancelled?.reason).toBe('ลูกค้าเปลี่ยนใจ')
      expect(doc.bill?.total).toBe(before - 50)

      const orderAgain = await waiter.rpc('staff_cancel_order', { p_order_id: second.orderId, p_reason: 'ลูกค้าเปลี่ยนใจ' })
      expect(orderAgain.error?.code).toBe('P0001')
      expect(orderAgain.error?.message).toBe('order_already_cancelled')

      expect(await cancelEvents(tea)).toBe(1)
      expect(await cancelEvents(second.dishes[0])).toBe(1)
    },
    TIMEOUT_MS,
  )

  it(
    'two screens cancel the same dish at once: one succeeds, the other gets item_already_cancelled',
    async () => {
      const pairs: [SupabaseClient, SupabaseClient, string][] = [
        ...Array.from({ length: RACE_ROUNDS }, () => [waiter, waiterB, 'waiter1 ×2'] as [SupabaseClient, SupabaseClient, string]),
        ...Array.from({ length: RACE_ROUNDS }, () => [waiter, manager, 'waiter1 + manager1'] as [SupabaseClient, SupabaseClient, string]),
      ]
      for (const [a, b, label] of pairs) {
        const { dishes } = await placeOrder([{ item: 'ชาไทย', variant: 'ราคาเดียว' }])
        const dish = dishes[0]
        const results = await Promise.all([
          a.rpc('staff_cancel_order_item', { p_order_item_id: dish, p_reason: 'race A' }),
          b.rpc('staff_cancel_order_item', { p_order_item_id: dish, p_reason: 'race B' }),
        ])
        const ok = results.filter((r) => r.error === null)
        const refused = results.filter((r) => r.error !== null)
        expect(ok, label).toHaveLength(1)
        expect(refused.map((r) => r.error?.message), label).toEqual(['item_already_cancelled'])
        expect(await cancelEvents(dish), label).toBe(1)
        expect(findItem(await readTable(waiter), dish).cancelled, label).not.toBeNull()
      }
    },
    TIMEOUT_MS * 2,
  )

  it(
    'a refused rpc (reason of 121 characters) changes nothing',
    async () => {
      const { orderId, dishes } = await placeOrder([
        { item: 'ชาไทย', variant: 'ราคาเดียว' },
        { item: 'ชาไทย', variant: 'ราคาเดียว' },
      ])
      const before = { doc: await readTable(waiter), states: await Promise.all(dishes.map(dishState)) }

      const item = await waiter.rpc('staff_cancel_order_item', { p_order_item_id: dishes[0], p_reason: 'ก'.repeat(121) })
      expect(item.error?.code).toBe('22023')
      expect(item.error?.message).toBe('invalid_reason')
      const order = await waiter.rpc('staff_cancel_order', { p_order_id: orderId, p_reason: 'ก'.repeat(121) })
      expect(order.error?.code).toBe('22023')
      expect(order.error?.message).toBe('invalid_reason')

      const after = await readTable(waiter)
      expect(after.bill?.total).toBe(before.doc.bill?.total)
      expect(after.bill?.rounds).toEqual(before.doc.bill?.rounds)
      expect(await Promise.all(dishes.map(dishState))).toEqual(before.states)
      for (const dish of dishes) expect(await cancelEvents(dish)).toBe(0)

      // 120 characters is accepted.
      const ok = await waiter.rpc('staff_cancel_order_item', { p_order_item_id: dishes[0], p_reason: 'ก'.repeat(120) })
      expect(ok.error).toBeNull()
      expect(findItem(await readTable(waiter), dishes[0]).cancelled?.reason).toBe('ก'.repeat(120))
    },
    TIMEOUT_MS,
  )
})
