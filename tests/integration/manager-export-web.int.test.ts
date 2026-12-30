// T9.4 (part 2): what the web side does with the real answer of manager_export_day,
// against the LOCAL stack: the real rpc call through fetchExportDay, so the
// strict parser reads the real database output.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
//   1. a day with no data: the parser accepts it (four header-only files)
//   2. today (day = null) and a day of the past are accepted too
//   3. the bytes of a download = BOM + the csv of the answer
//   4. waiter1 -> not_allowed, anon -> not_allowed, a future day -> invalid_day
//
// Reads only; never prints the URL or a password. No real PromptPay numbers.

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { exportFileBytes } from '../../src/manager/export/download.ts'
import { fetchExportDay, type ExportRpcClient } from '../../src/manager/export/fetch.ts'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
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

const asRpc = (c: SupabaseClient) => c as unknown as ExportRpcClient

let manager: SupabaseClient
let waiter: SupabaseClient
let anon: SupabaseClient

beforeAll(async () => {
  const missing = [
    ['VITE_SUPABASE_URL', url],
    ['VITE_SUPABASE_PUBLISHABLE_KEY', publishableKey],
    ['DEV_USER_PASSWORD', password],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name)
  if (missing.length > 0) throw new Error(`Missing in .env: ${missing.join(', ')} (see .env.example)`)
  if (!isLocal(url)) throw new Error('Refusing to run: Supabase URL is not local')
  manager = newClient()
  waiter = newClient()
  anon = newClient()
  for (const [client, email] of [
    [manager, 'noodle-shop+manager1@example.com'],
    [waiter, 'noodle-shop+waiter1@example.com'],
  ] as const) {
    const login = await client.auth.signInWithPassword({ email, password })
    if (login.error) throw new Error(`${email} cannot log in: run npm run dev:users (${login.error.code ?? login.error.message})`)
  }
})

afterAll(async () => {
  for (const client of [manager, waiter]) if (client) await client.auth.signOut()
})

describe('manager_export_day read by the strict parser (T9.4 part 2)', () => {
  it(
    'a day with no data is accepted: four files, header line only',
    async () => {
      const out = await fetchExportDay(asRpc(manager), '2026-03-20')
      expect(out.kind).toBe('ok')
      if (out.kind !== 'ok') return
      expect(out.answer.day).toBe('2026-03-20')
      expect(out.answer.files.map((f) => f.key)).toEqual(['bills', 'items', 'payments', 'cancellations'])
      for (const f of out.answer.files) {
        expect(f.rowCount).toBe(0)
        expect(f.csv.split('\r\n')).toHaveLength(2) // header + the empty rest
      }
      expect(out.answer.voidedEarlier).toEqual([])
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'today (no day given) is accepted, whatever the data of the local database is',
    async () => {
      const out = await fetchExportDay(asRpc(manager), null)
      expect(out.kind).toBe('ok')
      if (out.kind !== 'ok') return
      expect(out.answer.files).toHaveLength(4)
      for (const f of out.answer.files) expect(f.csv.endsWith('\r\n')).toBe(true)
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'the download bytes are the BOM and then the very csv of the answer',
    async () => {
      const out = await fetchExportDay(asRpc(manager), null)
      if (out.kind !== 'ok') throw new Error(`not ok: ${out.kind}`)
      for (const f of out.answer.files) {
        const bytes = exportFileBytes(f.csv)
        expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
        expect(new TextDecoder().decode(bytes.slice(3))).toBe(f.csv)
      }
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'waiter1 and anon: not_allowed; a future day: invalid_day',
    async () => {
      expect(await fetchExportDay(asRpc(waiter), '2026-03-20')).toEqual({ kind: 'not_allowed' })
      expect(await fetchExportDay(asRpc(anon), '2026-03-20')).toEqual({ kind: 'not_allowed' })
      expect(await fetchExportDay(asRpc(manager), '2999-01-01')).toEqual({ kind: 'invalid_day' })
    },
    TEST_TIMEOUT_MS,
  )
})
