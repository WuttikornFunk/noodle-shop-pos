// T6.2: two kitchen screens press the same order at the same moment,
// through supabase-js with their own logins, against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
//   1. kitchen1 and kitchen2, both seeing "pending", press at once:
//      kitchen1 "เริ่มทำ" (pending -> cooking), kitchen2 "เสร็จ"
//      (pending -> done). 10 orders. Every time exactly one succeeds, the
//      other gets kitchen_status_changed, and status_events has exactly ONE
//      kitchen change for the order, matching the final status.
//   2. kitchen_get_done through supabase-js lists the order just finished,
//      with done_at, and nothing but the agreed keys.
//
// Orders are placed by waiter1 (staff_place_order, no rate limit) on tables
// made here, switched off in afterAll.

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseDoneList } from '../../src/kitchen/done-list.ts'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const ROUNDS = 10
const TIMEOUT_MS = 60_000

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

function newClient(): SupabaseClient {
  return createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
}

let kitchen1: SupabaseClient
let kitchen2: SupabaseClient
let waiter: SupabaseClient
let db: pg.Client
let line: { item_id: number; variant_id: number; options: []; quantity: number }
const madeTables: number[] = []

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

async function newOrder(label: string): Promise<number> {
  const name = `t62-int-${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
    [name],
  )
  madeTables.push(Number(table.id))
  const { data, error } = await waiter.rpc('staff_place_order', { p_table_id: Number(table.id), p_lines: [line] })
  if (error) throw new Error(`staff_place_order: ${error.message}`)
  return Number((data as { order_id: number }[])[0].order_id)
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

  kitchen1 = newClient()
  kitchen2 = newClient()
  waiter = newClient()
  for (const [client, email] of [
    [kitchen1, 'noodle-shop+kitchen1@example.com'],
    [kitchen2, 'noodle-shop+kitchen2@example.com'],
    [waiter, 'noodle-shop+waiter1@example.com'],
  ] as const) {
    const login = await client.auth.signInWithPassword({ email, password })
    if (login.error) throw new Error(`${email} cannot log in: run npm run dev:users (${login.error.message})`)
  }
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  const row = await oneRow<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id
       from public.menu_variants v join public.menu_items i on i.id = v.item_id
      where i.name = 'กะเพรา' and v.name = 'หมูสับ'`,
    [],
  )
  line = { item_id: Number(row.item_id), variant_id: Number(row.variant_id), options: [], quantity: 1 }
})

afterAll(async () => {
  for (const client of [kitchen1, kitchen2, waiter]) if (client) await client.auth.signOut()
  if (db) {
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

describe('two kitchen screens press the same order at once (T6.2)', () => {
  it(
    `pending -> cooking and pending -> done together, ${ROUNDS} orders: one wins, the other kitchen_status_changed, one change logged`,
    async () => {
      const rounds: { winner: string; loser: string | undefined; status: string; changes: string }[] = []
      for (let i = 0; i < ROUNDS; i++) {
        const orderId = await newOrder(`race${i}`)
        const [a, b] = await Promise.all([
          kitchen1.rpc('kitchen_set_status', { p_order_id: orderId, p_from: 'pending', p_to: 'cooking' }),
          kitchen2.rpc('kitchen_set_status', { p_order_id: orderId, p_from: 'pending', p_to: 'done' }),
        ])
        const ok = [a, b].filter((r) => r.error === null)
        const refused = [a, b].filter((r) => r.error !== null)
        expect(ok, `round ${i}: exactly one succeeds`).toHaveLength(1)
        expect(refused, `round ${i}: exactly one is refused`).toHaveLength(1)

        const final = await oneRow<{ kitchen_status: string }>('select kitchen_status from public.orders where id = $1', [orderId])
        const events = await db.query<{ change: string; actor: string }>(
          `select from_status || '>' || to_status as change, actor_id::text as actor
             from public.status_events where entity_type = 'order' and entity_id = $1 order by id`,
          [orderId],
        )
        rounds.push({
          winner: (ok[0].data as { kitchen_status: string }).kitchen_status,
          loser: refused[0].error?.message,
          status: final.kitchen_status,
          changes: events.rows.map((e) => e.change).join(','),
        })
      }
      for (const r of rounds) {
        expect(r.loser).toBe('kitchen_status_changed')
        expect(r.status).toBe(r.winner)
        expect(r.changes).toBe(`pending>${r.winner}`)
      }
      // Both outcomes are possible; which one wins is up to timing.
      console.log(`T6.2 race winners: ${rounds.map((r) => r.winner).join(', ')}`)
    },
    TIMEOUT_MS,
  )
})

describe('kitchen_get_done through supabase-js (T6.2)', () => {
  it(
    'the order just finished is listed with done_at; strict parse; waiter refused',
    async () => {
      const orderId = await newOrder('done')
      const set = await kitchen1.rpc('kitchen_set_status', { p_order_id: orderId, p_from: 'pending', p_to: 'done' })
      expect(set.error).toBeNull()
      expect(set.data).toEqual({ order_id: orderId, kitchen_status: 'done' })

      const { data, error } = await kitchen2.rpc('kitchen_get_done')
      expect(error).toBeNull()
      const list = parseDoneList(data)
      expect(list, 'the screen parser accepts the real answer').not.toBeNull()
      expect(list!.orders[0].orderId).toBe(orderId) // newest first
      expect(Math.abs(list!.orders[0].doneAt - Date.now())).toBeLessThan(60_000)
      expect(JSON.stringify(data)).not.toMatch(/actor|reason|price|total|บาท/)

      const asWaiter = await waiter.rpc('kitchen_get_done')
      expect(asWaiter.error?.message).toBe('staff_not_allowed')
    },
    TIMEOUT_MS,
  )
})
