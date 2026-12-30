// T9.5: clearing old rows of public.kitchen_board_signals, against the local
// stack with real clients (npm run test:integration; needs `npm run dev:users`).
//
//   1. A purge that is still open (not committed) holds row locks only on the
//      old rows it deletes: placing an order (customer) and changing its
//      kitchen status (kitchen) at the same time finish at once, and the new
//      signals arrive. The lock order table -> bill -> order -> dish is not
//      touched by the purge.
//   2. A Realtime subscriber to INSERT on kitchen_board_signals (what every
//      screen does, src/live/connect-live.ts) gets no event from a purge, and
//      still gets the signals of what happens after it.
//   3. After the open purge is rolled back the old rows are still there; after
//      a committed purge they are gone and the young ones stay.
//
// The old rows are written as the database owner with an old `at` (a client
// cannot insert). Written as the owner a signal for an existing order.

import { randomUUID } from 'node:crypto'
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const KITCHEN1 = 'noodle-shop+kitchen1@example.com'
const TIMEOUT_MS = 60_000
/** an order and a status change must finish well inside this while a purge is open */
const NOT_BLOCKED_MS = 5_000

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
let customer: SupabaseClient
let db: pg.Client
let db2: pg.Client
const madeTables: number[] = []
const channels: [SupabaseClient, RealtimeChannel][] = []

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

async function teaLine(): Promise<{ item_id: number; variant_id: number; options: []; quantity: number }> {
  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
    [],
  )
  return { item_id: Number(row.item_id), variant_id: Number(row.variant_id), options: [], quantity: 1 }
}

async function newTable(label: string): Promise<{ id: number; token: string }> {
  const name = `t95-int-${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  const id = Number(table.id)
  madeTables.push(id)
  const token = await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [id])
  return { id, token: token.token }
}

async function customerOrder(token: string): Promise<number> {
  const { data, error } = await customer.rpc('customer_place_order', {
    p_token: token,
    p_lines: [await teaLine()],
    p_request_id: randomUUID(),
  })
  if (error) throw new Error(`customer_place_order: ${error.message}`)
  return Number((data as { order_id: number }).order_id)
}

/** Subscribe to INSERT only, as every screen does; resolves once joined. */
function listenInsert(client: SupabaseClient, into: { id: string; order_id: number }[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const channel = client
      .channel(`t95-${randomUUID()}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'kitchen_board_signals' }, (payload) => {
        const row = payload.new as { id: string | number; order_id: number }
        into.push({ id: String(row.id), order_id: Number(row.order_id) })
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

/** Realtime can be subscribed before it really delivers (see kitchen-board.int.test.ts). */
async function realtimeReady(events: { id: string }[], orderId: number): Promise<void> {
  const before = events.length
  for (let i = 0; i < 15; i++) {
    const row = await oneRow<{ id: string }>(
      'insert into public.kitchen_board_signals (order_id) values ($1) returning id',
      [orderId],
    )
    if (await waitFor(() => events.slice(before).some((e) => e.id === row.id), 2000)) return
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
  customer = newClient()
  const login = await kitchen.auth.signInWithPassword({ email: KITCHEN1, password })
  if (login.error) throw new Error(`${KITCHEN1} cannot log in: run npm run dev:users (${login.error.message})`)
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  db2 = new pg.Client({ connectionString: dbUrl })
  await db2.connect()
})

afterAll(async () => {
  for (const [client, channel] of channels) await client.removeChannel(channel)
  if (kitchen) await kitchen.auth.signOut()
  if (db2) {
    await db2.query('rollback').catch(() => undefined)
    await db2.end()
  }
  if (db) {
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

describe('clearing old signals (T9.5)', () => {
  it(
    'an open purge does not block an order or a kitchen status change; Realtime INSERT listeners hear nothing from it',
    async () => {
      // An order to hang the old signals on, and a listener that has really joined.
      const base = await newTable('base')
      const baseOrder = await customerOrder(base.token)
      const events: { id: string; order_id: number }[] = []
      await listenInsert(kitchen, events)
      await realtimeReady(events, baseOrder)

      // Old signals (15 and 40 days), written as the owner; wait until their
      // INSERT events have arrived so they are not mistaken for the purge's.
      const old = await db.query<{ id: string }>(
        `insert into public.kitchen_board_signals (order_id, at)
         select $1, now() - x from (values (interval '15 days'), (interval '40 days')) as v(x)
         returning id`,
        [baseOrder],
      )
      const oldIds = old.rows.map((r) => r.id)
      expect(await waitFor(() => oldIds.every((id) => events.some((e) => e.id === id)), 15_000)).toBe(true)
      const youngBefore = await oneRow<{ n: string }>(
        `select count(*) as n from public.kitchen_board_signals where at >= now() - interval '14 days'`,
        [],
      )

      // A purge that stays open: its row locks are held until we roll back.
      await db2.query('begin')
      const purged = await db2.query<{ n: number }>('select public.kitchen_signals_purge() as n')
      expect(purged.rows[0].n).toBeGreaterThanOrEqual(2)

      // Meanwhile: a customer order and a kitchen status change, at once.
      const table = await newTable('during')
      const mark = events.length
      const started = Date.now()
      const orderId = await customerOrder(table.token)
      const status = await kitchen.rpc('kitchen_set_status', { p_order_id: orderId, p_from: 'pending', p_to: 'cooking' })
      const took = Date.now() - started
      expect(status.error).toBeNull()
      expect(took, `order + status change took ${took} ms with a purge open`).toBeLessThan(NOT_BLOCKED_MS)
      expect(await waitFor(() => events.slice(mark).filter((e) => e.order_id === orderId).length >= 3, 15_000)).toBe(true)

      // Rolled back: the old rows are all still there.
      await db2.query('rollback')
      const stillOld = await oneRow<{ n: string }>(
        'select count(*) as n from public.kitchen_board_signals where id = any($1::bigint[])',
        [oldIds],
      )
      expect(Number(stillOld.n)).toBe(2)

      // Committed: they are gone, the young rows stay, and no INSERT event
      // came from it.
      const beforePurge = events.length
      const done = await db.query<{ n: number }>('select public.kitchen_signals_purge() as n')
      expect(done.rows[0].n).toBeGreaterThanOrEqual(2)
      const gone = await oneRow<{ n: string }>(
        'select count(*) as n from public.kitchen_board_signals where id = any($1::bigint[])',
        [oldIds],
      )
      expect(Number(gone.n)).toBe(0)
      const youngAfter = await oneRow<{ n: string }>(
        `select count(*) as n from public.kitchen_board_signals where at >= now() - interval '14 days'`,
        [],
      )
      expect(Number(youngAfter.n)).toBeGreaterThanOrEqual(Number(youngBefore.n))
      await new Promise((r) => setTimeout(r, 2000))
      expect(events.length, 'a purge made no INSERT event').toBe(beforePurge)

      // After a purge the signals of new work still arrive.
      const after = await newTable('after')
      const afterOrder = await customerOrder(after.token)
      expect(await waitFor(() => events.slice(beforePurge).some((e) => e.order_id === afterOrder), 15_000)).toBe(true)
    },
    TIMEOUT_MS,
  )
})
