// T6.1: the kitchen board through supabase-js against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
//   1. kitchen1 (publishable key + its own login) gets the board with
//      rpc('kitchen_get_board'): the customer's order is on it, parsed by
//      the screen's own strict parser; waiter / anon are refused.
//   2. Step 0 (ข) of T6.1 as a test: kitchen1 subscribes to Postgres
//      Changes WITHOUT `select` (what a browser could do). The signal table's
//      events carry only id / order_id / at, for a customer order, a staff
//      cancel and a kitchen status change; a subscription to orders /
//      order_items gets nothing (they are not in the publication), so no
//      cancel_reason or staff name reaches the kitchen this way.
//      supabase-js passes the session token to Realtime itself: no setAuth.
//   3. The signal triggers add no deadlock: the kitchen changing an
//      order's status and a waiter cancelling one of its dishes at the same
//      moment, on 10 orders.
//
// Tables made here are switched off in afterAll (rows are never deleted).

import { randomUUID } from 'node:crypto'
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseBoard } from '../../src/kitchen/board.ts'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const KITCHEN1 = 'noodle-shop+kitchen1@example.com'
const WAITER1 = 'noodle-shop+waiter1@example.com'
const TIMEOUT_MS = 60_000

type Line = {
  item_id: number
  variant_id: number
  options: { option_id: number; quantity: number }[]
  quantity: number
  dining?: string
  note?: string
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

let kitchen: SupabaseClient
let waiter: SupabaseClient
let customer: SupabaseClient
let db: pg.Client
const madeTables: number[] = []
const channels: [SupabaseClient, RealtimeChannel][] = []

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

async function menuLine(item: string, variant: string, extra: Partial<Line> = {}): Promise<Line> {
  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = $1 and v.name = $2`,
    [item, variant],
  )
  return { item_id: Number(row.item_id), variant_id: Number(row.variant_id), options: [], quantity: 1, ...extra }
}

async function optionId(group: string, option: string): Promise<number> {
  const row = await oneRow<{ id: string }>(
    `select o.id from public.options o join public.option_groups g on g.id = o.group_id
      where g.name = $1 and o.name = $2`,
    [group, option],
  )
  return Number(row.id)
}

async function newTable(label: string): Promise<{ id: number; token: string; name: string }> {
  const name = `t61-int-${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token, name }
}

async function customerOrder(token: string, lines: Line[]): Promise<number> {
  const { data, error } = await customer.rpc('customer_place_order', {
    p_token: token,
    p_lines: lines,
    p_request_id: randomUUID(),
  })
  if (error) throw new Error(`customer_place_order: ${error.message}`)
  return Number((data as { order_id: number }).order_id)
}

async function firstDish(orderId: number): Promise<number> {
  const row = await oneRow<{ id: string }>('select min(id) as id from public.order_items where order_id = $1', [orderId])
  return Number(row.id)
}

/** Subscribe as the given client; resolves once joined. Events go into `into`. */
function listen(
  client: SupabaseClient,
  table: string,
  into: { table: string; keys: string[]; row: Record<string, unknown> }[],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const channel = client
      .channel(`t61-${table}-${randomUUID()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table }, (payload) => {
        const row = (payload.new ?? {}) as Record<string, unknown>
        into.push({ table, keys: Object.keys(row).sort(), row })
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

/**
 * Wait until Realtime really delivers. "SUBSCRIBED" can come before the
 * server listens to the database: right after `db reset` the first
 * subscription is slow to start and changes made meanwhile are never sent
 * (seen in a local run). So: write a signal as the database owner (for an
 * order of a table made for this) and wait for it, again every 2 s, up to
 * 30 s. The kitchen screen covers the same gap by loading the board on
 * SUBSCRIBED and every 30 s.
 */
async function realtimeReady(events: { row: Record<string, unknown> }[]): Promise<void> {
  const table = await newTable('ready')
  const orderId = await customerOrder(table.token, [await menuLine('ชาไทย', 'ราคาเดียว')])
  const before = events.length
  for (let i = 0; i < 15; i++) {
    const row = await oneRow<{ id: string }>(
      'insert into public.kitchen_board_signals (order_id) values ($1) returning id',
      [orderId],
    )
    if (await waitFor(() => events.slice(before).some((e) => String(e.row.id) === row.id), 2000)) return
  }
  throw new Error('Realtime did not deliver a signal within 30 s')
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

  kitchen = newClient()
  waiter = newClient()
  customer = newClient()
  for (const [client, email] of [
    [kitchen, KITCHEN1],
    [waiter, WAITER1],
  ] as const) {
    const login = await client.auth.signInWithPassword({ email, password })
    if (login.error) throw new Error(`${email} cannot log in: run npm run dev:users (${login.error.message})`)
  }
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
})

afterAll(async () => {
  for (const [client, channel] of channels) await client.removeChannel(channel)
  for (const client of [kitchen, waiter]) if (client) await client.auth.signOut()
  if (db) {
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

describe('kitchen_get_board through supabase-js (T6.1)', () => {
  it(
    'kitchen1 gets the customer order, strictly parsed; waiter and anon are refused',
    async () => {
      const table = await newTable('board')
      const orderId = await customerOrder(table.token, [
        await menuLine('ก๋วยเตี๋ยวไก่ตุ๋น', 'พิเศษ', {
          options: [
            { option_id: await optionId('เส้น', 'เส้นเล็ก'), quantity: 1 },
            { option_id: await optionId('ของเพิ่ม', 'ข้อ'), quantity: 1 },
          ],
          quantity: 2,
          note: 'ไม่ใส่ผงชูรส',
        }),
        await menuLine('ชาไทย', 'ราคาเดียว', { dining: 'takeaway' }),
      ])

      const { data, error } = await kitchen.rpc('kitchen_get_board')
      expect(error).toBeNull()
      const board = parseBoard(data)
      expect(board, 'the screen parser accepts the real answer').not.toBeNull()
      const mine = board!.orders.find((o) => o.orderId === orderId)
      expect(mine).toMatchObject({
        tableName: table.name,
        tableKind: 'dine_in',
        kitchenStatus: 'pending',
        items: [
          {
            itemName: 'ก๋วยเตี๋ยวไก่ตุ๋น',
            variantName: 'พิเศษ',
            options: ['เส้นเล็ก', 'ข้อ'],
            quantity: 2,
            dining: 'dine_in',
            note: 'ไม่ใส่ผงชูรส',
            cancelled: false,
          },
          { itemName: 'ชาไทย', variantName: 'ราคาเดียว', options: [], quantity: 1, dining: 'takeaway', note: null, cancelled: false },
        ],
      })
      expect(Math.abs(board!.serverNow - Date.now())).toBeLessThan(60_000)
      expect(JSON.stringify(data)).not.toMatch(/price|total|บาท|cancel_reason|created_by/)

      const asWaiter = await waiter.rpc('kitchen_get_board')
      expect(asWaiter.error?.message).toBe('staff_not_allowed')
      const asAnon = await customer.rpc('kitchen_get_board')
      expect(asAnon.data).toBeNull()
      expect(asAnon.error).not.toBeNull()
    },
    TIMEOUT_MS,
  )
})

describe('what Realtime sends to the kitchen (T6.1 step 0, ข)', () => {
  it(
    'a subscription WITHOUT select gets only id / order_id / at; orders / order_items send nothing',
    async () => {
      const events: { table: string; keys: string[]; row: Record<string, unknown> }[] = []
      await listen(kitchen, 'kitchen_board_signals', events)
      await listen(kitchen, 'orders', events)
      await listen(kitchen, 'order_items', events)
      await realtimeReady(events)

      const table = await newTable('realtime')
      const orderId = await customerOrder(table.token, [await menuLine('กะเพรา', 'หมูสับ', { note: 'ไม่เผ็ด' })])
      expect(await waitFor(() => events.some((e) => e.row.order_id === orderId), 15_000), 'signal for the new order').toBe(
        true,
      )

      const cancel = await waiter.rpc('staff_cancel_order_item', {
        p_order_item_id: await firstDish(orderId),
        p_reason: 'T61 int secret reason',
      })
      expect(cancel.error).toBeNull()
      const status = await kitchen.rpc('kitchen_set_status', { p_order_id: orderId, p_from: 'pending', p_to: 'cooking' })
      expect(status.error).toBeNull()
      expect(
        await waitFor(() => events.filter((e) => e.row.order_id === orderId).length >= 3, 15_000),
        'signals for the order, the cancel and the status change',
      ).toBe(true)
      // Give any stray orders / order_items event time to arrive.
      await new Promise((r) => setTimeout(r, 1500))

      const mine = events.filter((e) => e.row.order_id === orderId)
      expect(mine.length).toBeGreaterThanOrEqual(3)
      for (const e of mine) {
        expect(e.table).toBe('kitchen_board_signals')
        expect(e.keys).toEqual(['at', 'id', 'order_id'])
      }
      expect(events.filter((e) => e.table !== 'kitchen_board_signals')).toEqual([])
      expect(JSON.stringify(events)).not.toMatch(/secret reason|เด็กเสิร์ฟ|cancel_reason|created_by/)
    },
    TIMEOUT_MS,
  )
})

describe('the signal triggers and the locks (T6.1)', () => {
  it(
    'kitchen status change and a dish cancel at the same moment, 10 orders: no deadlock, both done',
    async () => {
      const results: { status: string | null; cancel: string | null }[] = []
      for (let i = 0; i < 10; i++) {
        const table = await newTable(`race${i}`)
        const orderId = await customerOrder(table.token, [await menuLine('กะเพรา', 'หมูสับ'), await menuLine('ชาไทย', 'ราคาเดียว')])
        const dish = await firstDish(orderId)
        const [status, cancel] = await Promise.all([
          kitchen.rpc('kitchen_set_status', { p_order_id: orderId, p_from: 'pending', p_to: 'cooking' }),
          waiter.rpc('staff_cancel_order_item', { p_order_item_id: dish, p_reason: 'race' }),
        ])
        results.push({ status: status.error?.code ?? null, cancel: cancel.error?.code ?? null })
        const signals = await oneRow<{ n: string }>(
          'select count(*) as n from public.kitchen_board_signals where order_id = $1',
          [orderId],
        )
        // order insert + item inserts + status + cancel
        expect(Number(signals.n)).toBeGreaterThanOrEqual(4)
      }
      expect(results).toEqual(Array.from({ length: 10 }, () => ({ status: null, cancel: null })))
    },
    TIMEOUT_MS,
  )
})
