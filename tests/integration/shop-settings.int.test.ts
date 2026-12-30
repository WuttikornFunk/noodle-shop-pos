// T7.6 (part 1): public.shop_settings (the shop's PromptPay recipient) through
// the real API with real logins (publishable key), against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side is in supabase/tests/database/26_shop_settings_test.sql.
// Here: what PostgREST gives a customer (anon) and each staff login.
//   1. anon, kitchen1, waiter1, manager1: select / insert / update / upsert /
//      delete on shop_settings are refused, and the row is unchanged
//   2. the PostgREST schema (OpenAPI) does not list the table for any of them
//
// Numbers: only the fake ones (the seed holds 0000000000). Nothing here
// prints the row: a failing check compares against the fake value only.

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const TIMEOUT_MS = 30_000
const SEEDED = 'mobile|0000000000'

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

function newClient(): SupabaseClient {
  return createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
}

const clients: [string, SupabaseClient][] = []
let db: pg.Client

async function rowNow(): Promise<string> {
  const result = await db.query<{ v: string }>(
    `select coalesce((select promptpay_kind || '|' || promptpay_id from public.shop_settings), '<none>') as v`,
  )
  return result.rows[0].v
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

  clients.push(['anon (customer)', newClient()])
  for (const who of ['kitchen1', 'waiter1', 'manager1']) {
    const client = newClient()
    const email = `noodle-shop+${who}@example.com`
    const login = await client.auth.signInWithPassword({ email, password })
    if (login.error) throw new Error(`${email} cannot log in: run npm run dev:users (${login.error.message})`)
    clients.push([who, client])
  }
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  // Start from the seeded fake value (a reset database already has it).
  await db.query(
    `insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000')
     on conflict (id) do update set promptpay_kind = excluded.promptpay_kind, promptpay_id = excluded.promptpay_id`,
  )
})

afterAll(async () => {
  for (const [, client] of clients) await client.auth.signOut()
  if (db) {
    // Put the fake value back whatever happened.
    await db.query(
      `insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000')
       on conflict (id) do update set promptpay_kind = excluded.promptpay_kind, promptpay_id = excluded.promptpay_id`,
    )
    await db.end()
  }
})

describe('what PostgREST gives each login on shop_settings (T7.6 part 1)', () => {
  it(
    'select (all columns, one column, a count, a filter) is refused with 42501 and returns no data',
    async () => {
      for (const [who, client] of clients) {
        const tries = [
          await client.from('shop_settings').select('*'),
          await client.from('shop_settings').select('promptpay_id'),
          await client.from('shop_settings').select('id').like('promptpay_id', '0%'),
        ]
        for (const r of tries) {
          expect(r.error?.code, `${who}`).toBe('42501')
          expect(r.data ?? null, `${who}`).toBeNull()
        }
        // A HEAD request (count only) has no body, so no error code: the
        // refusal is the HTTP status, and no count comes back.
        const head = await client.from('shop_settings').select('*', { count: 'exact', head: true })
        expect(head.status, `${who}`).toBeGreaterThanOrEqual(400)
        expect(head.error, `${who}`).not.toBeNull()
        expect(head.count ?? null, `${who}`).toBeNull()
      }
    },
    TIMEOUT_MS,
  )

  it(
    'insert, update, upsert and delete are refused with 42501 and the row does not change',
    async () => {
      for (const [who, client] of clients) {
        const tries = [
          await client.from('shop_settings').insert({ promptpay_kind: 'nationalId', promptpay_id: '1234567890123' }),
          await client.from('shop_settings').update({ promptpay_id: '0123456789012', promptpay_kind: 'nationalId' }).eq('id', true),
          await client
            .from('shop_settings')
            .upsert({ id: true, promptpay_kind: 'nationalId', promptpay_id: '1234567890123' }),
          await client.from('shop_settings').delete().eq('id', true),
        ]
        for (const r of tries) expect(r.error?.code, `${who}`).toBe('42501')
        expect(await rowNow(), `${who}`).toBe(SEEDED)
      }
    },
    TIMEOUT_MS,
  )

  it(
    'the PostgREST schema does not list shop_settings for any login',
    async () => {
      for (const [who, client] of clients) {
        const session = (await client.auth.getSession()).data.session
        const res = await fetch(`${url}/rest/v1/`, {
          headers: {
            apikey: publishableKey,
            Authorization: `Bearer ${session?.access_token ?? publishableKey}`,
            Accept: 'application/openapi+json',
          },
        })
        const text = await res.text()
        // Either the schema is not served at all, or it does not name the table.
        expect(text.includes('shop_settings'), `${who} (HTTP ${res.status})`).toBe(false)
        // Control: when it is served, it does list a table this login can read.
        if (res.ok) expect(text.includes('menu_items'), `${who}: control`).toBe(true)
      }
    },
    TIMEOUT_MS,
  )
})
