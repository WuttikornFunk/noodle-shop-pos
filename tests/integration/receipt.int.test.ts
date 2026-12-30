// T7.7 (part 1): receipt tokens through supabase-js with real logins
// (publishable key), against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side is in supabase/tests/database/28_receipt_test.sql.
// Decided by the project owner in step 0 of T7.7 (6 Dec 2026). Here, through
// PostgREST:
//   1. waiter1 takes cash, asks for the link (waiter_get_receipt_link); the
//      customer (anon, no login) opens the receipt with that token alone:
//      the answer has exactly the agreed keys and no uuid
//   2. guessing: the next / previous bill number (decimal, hex, md5), a table
//      token and a made-up token all answer the same {"receipt": null};
//      a receipt token does not pass resolve_table_token / customer_get_bill
//   3. void then pay again: the old token answers null at once and does not
//      come back; the new payment has a new token that works
//   4. roles: waiter1 and manager1 get the link, kitchen1 and anon are
//      refused; nobody reads or writes receipt_tokens directly; the table is
//      not in the PostgREST schema; waiter_get_bill carries no token
//   5. a transfer receipt shows "transfer" and no PromptPay number or word
//
// Money values are literals from SPEC.md 6: ชาไทย (ราคาเดียว) = 25.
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
const FAKE_MOBILE = '0000000000'
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const NOT_FOUND = { receipt: null }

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
let customer: SupabaseClient // anon: no login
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
  const name = `t77-int-${label}-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
  const table = await oneRow<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9500) returning id`,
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

function payCash(client: SupabaseClient, billId: number, cash: number, expected: number): Promise<RpcResult> {
  return Promise.resolve(
    client.rpc('staff_record_payment', { p_bill_id: billId, p_method: 'cash', p_cash_received: cash, p_expected_total: expected }),
  )
}
function payTransfer(client: SupabaseClient, billId: number, expected: number): Promise<RpcResult> {
  return Promise.resolve(client.rpc('waiter_confirm_transfer', { p_bill_id: billId, p_expected_total: expected }))
}
function link(client: SupabaseClient, billId: number): Promise<RpcResult> {
  return Promise.resolve(client.rpc('waiter_get_receipt_link', { p_bill_id: billId }))
}
function receipt(client: SupabaseClient, token: string | null): Promise<RpcResult> {
  return Promise.resolve(client.rpc('customer_get_receipt', { p_token: token }))
}

/** waiter1 takes cash and asks for the link: the token of the live payment. */
async function paidWithToken(label: string): Promise<{ tableId: number; tableToken: string; billId: number; token: string }> {
  const table = await newTable(label)
  const billId = await waiterOrder(table.id, [await tea()])
  const paid = await payCash(waiter, billId, 100, 25)
  expect(paid.error).toBeNull()
  const got = await link(waiter, billId)
  expect(got.error).toBeNull()
  const token = (got.data as { token: string }).token
  expect(token).toMatch(/^[0-9a-f]{32}$/)
  return { tableId: table.id, tableToken: table.token, billId, token }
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
    await restoreSeed()
    if (madeTables.length > 0) {
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

describe('receipt tokens through PostgREST (T7.7 part 1)', () => {
  it(
    '1. waiter1 takes cash and gets the link; the customer opens the receipt with the token alone',
    async () => {
      const paid = await paidWithToken('happy')

      const live = await oneRow<{ token: string }>(
        `select t.token from public.receipt_tokens t join public.payments p on p.id = t.payment_id
          where p.bill_id = $1 and p.voided_at is null`,
        [paid.billId],
      )
      expect(live.token).toBe(paid.token)

      const r = await receipt(customer, paid.token)
      expect(r.error).toBeNull()
      const doc = r.data as { receipt: { paid_at: string; method: string; total: number; items: Record<string, unknown>[] } }
      expect(Object.keys(doc)).toEqual(['receipt'])
      expect(Object.keys(doc.receipt).sort()).toEqual(['items', 'method', 'paid_at', 'total'])
      expect(doc.receipt.method).toBe('cash')
      expect(doc.receipt.total).toBe(25)
      expect(Number.isNaN(Date.parse(doc.receipt.paid_at))).toBe(false)
      expect(doc.receipt.items).toEqual([
        { item_name: 'ชาไทย', variant_name: 'ราคาเดียว', options: [], quantity: 1, line_total: 25 },
      ])
      expect(JSON.stringify(r.data)).not.toMatch(UUID)
      expect(JSON.stringify(r.data)).not.toContain(paid.token)

      // the same answer for a logged-in staff member (one public function)
      expect(await receipt(waiter, paid.token)).toEqual(r)

      // the staff answer is {token} and nothing else, no uuid
      const got = await link(manager, paid.billId)
      expect(got.data).toEqual({ token: paid.token })
      expect(JSON.stringify(got.data)).not.toMatch(UUID)
    },
    TIMEOUT_MS,
  )

  it(
    '2. guessing: neighbouring bill numbers, a table token and made-up tokens all answer {"receipt": null}',
    async () => {
      const paid = await paidWithToken('guess')
      const b = paid.billId
      const hex32 = (n: number) => n.toString(16).padStart(32, '0')
      const md5 = async (s: string) => (await oneRow<{ h: string }>('select md5($1) as h', [s])).h
      const guesses: [string, string | null][] = [
        ['null', null],
        ['empty', ''],
        ['letters', 'not-a-token'],
        ['unknown', '0'.repeat(32)],
        ['next bill, hex', hex32(b + 1)],
        ['previous bill, hex', hex32(b - 1)],
        ['this bill, hex', hex32(b)],
        ['next bill, decimal', String(b + 1).padStart(32, '0')],
        ['previous bill, decimal', String(b - 1).padStart(32, '0')],
        ['md5 of the bill', await md5(String(b))],
        ['md5 of the next bill', await md5(String(b + 1))],
        ['upper case of the real token', paid.token.toUpperCase()],
        ['real token + newline', `${paid.token}\n`],
        ['31 characters', paid.token.slice(0, 31)],
        ['65 characters', `${paid.token}${'a'.repeat(33)}`],
        ['100000 characters', 'a'.repeat(100_000)],
        ['the table token', paid.tableToken],
      ]
      for (const [label, token] of guesses) {
        const r = await receipt(customer, token)
        expect(r.error, label).toBeNull()
        expect(r.data, label).toEqual(NOT_FOUND)
      }

      // both ways across kinds of token
      const asTable = await customer.rpc('resolve_table_token', { p_token: paid.token })
      expect(asTable.error?.message).toBe('invalid_token')
      const asBill = await customer.rpc('customer_get_bill', { p_token: paid.token })
      expect(asBill.error?.message).toBe('invalid_token')
      expect((await receipt(customer, paid.tableToken)).data).toEqual(NOT_FOUND)

      // the real token still works after all that
      expect(((await receipt(customer, paid.token)).data as { receipt: unknown }).receipt).not.toBeNull()
    },
    TIMEOUT_MS,
  )

  it(
    '3. void then pay again: the old token answers null at once and stays dead; the new payment has a new token',
    async () => {
      const paid = await paidWithToken('void')
      const pay1 = await oneRow<{ id: string }>('select id from public.payments where bill_id = $1 and voided_at is null', [paid.billId])

      const voided = await manager.rpc('manager_void_payment', { p_payment_id: Number(pay1.id), p_reason: 'T77 int กดผิด' })
      expect(voided.error).toBeNull()
      expect((await receipt(customer, paid.token)).data).toEqual(NOT_FOUND)
      const none = await link(waiter, paid.billId)
      expect(none.error?.message).toBe('bill_not_found')

      const again = await payTransfer(waiter, paid.billId, 25)
      expect(again.error).toBeNull()
      const got = await link(waiter, paid.billId)
      expect(got.error).toBeNull()
      const fresh = (got.data as { token: string }).token
      expect(fresh).toMatch(/^[0-9a-f]{32}$/)
      expect(fresh).not.toBe(paid.token)

      expect((await receipt(customer, paid.token)).data).toEqual(NOT_FOUND) // does not come back
      const r = (await receipt(customer, fresh)).data as { receipt: { method: string; total: number } }
      expect(r.receipt.method).toBe('transfer')
      expect(r.receipt.total).toBe(25)

      const rows = await oneRow<{ n: string }>(
        'select count(*)::text as n from public.receipt_tokens t join public.payments p on p.id = t.payment_id where p.bill_id = $1',
        [paid.billId],
      )
      expect(rows.n).toBe('2') // nothing deleted
    },
    TIMEOUT_MS,
  )

  it(
    '4. roles: the link for waiter1 and manager1, not kitchen1 or anon; the table is closed to every login',
    async () => {
      const paid = await paidWithToken('roles')

      expect((await link(manager, paid.billId)).data).toEqual({ token: paid.token })
      const k = await link(kitchen, paid.billId)
      expect(k.error?.message).toBe('staff_not_allowed')
      expect(JSON.stringify(k)).not.toContain(paid.token)
      const a = await link(customer, paid.billId)
      expect(a.error?.code).toBe('42501')
      expect(JSON.stringify(a)).not.toContain(paid.token)

      const open = await waiterOrder((await newTable('open')).id, [await tea()])
      expect((await link(waiter, open)).error?.message).toBe('bill_not_found')
      expect((await link(waiter, 0)).error?.message).toBe('bill_not_found')

      for (const [who, client] of [
        ['anon', customer],
        ['kitchen1', kitchen],
        ['waiter1', waiter],
        ['manager1', manager],
      ] as const) {
        const sel = await client.from('receipt_tokens').select('token')
        expect(sel.error, `${who} select`).not.toBeNull()
        expect(JSON.stringify(sel.data ?? null)).not.toContain(paid.token)
        expect((await client.from('receipt_tokens').insert({ payment_id: 1, token: 'a'.repeat(32) })).error, `${who} insert`).not.toBeNull()
        expect((await client.from('receipt_tokens').update({ token: 'a'.repeat(32) }).eq('payment_id', 1)).error, `${who} update`).not.toBeNull()
        expect((await client.from('receipt_tokens').delete().eq('payment_id', 1)).error, `${who} delete`).not.toBeNull()
      }
      const count = await oneRow<{ n: string }>('select count(*)::text as n from public.receipt_tokens where token = $1', [paid.token])
      expect(count.n).toBe('1')

      // the table is not in the PostgREST schema for anyone
      for (const [who, client] of [
        ['anon', customer],
        ['waiter1', waiter],
        ['manager1', manager],
      ] as const) {
        const session = (await client.auth.getSession()).data.session
        const res = await fetch(`${url}/rest/v1/`, {
          headers: {
            apikey: publishableKey,
            Authorization: `Bearer ${session?.access_token ?? publishableKey}`,
            Accept: 'application/openapi+json',
          },
        })
        const text = await res.text()
        expect(text.includes('receipt_tokens'), `${who} (HTTP ${res.status})`).toBe(false)
        if (res.ok) expect(text.includes('menu_items'), `${who}: control`).toBe(true)
      }

      // waiter_get_bill is unchanged: no token in it
      const doc = await waiter.rpc('waiter_get_bill', { p_bill_id: paid.billId })
      expect(doc.error).toBeNull()
      expect(JSON.stringify(doc.data)).not.toContain(paid.token)
    },
    TIMEOUT_MS,
  )

  it(
    '5. a transfer receipt says transfer and carries no PromptPay number or word',
    async () => {
      const table = await newTable('transfer')
      const billId = await waiterOrder(table.id, [await tea(2)])
      const done = await payTransfer(waiter, billId, 50)
      expect(done.error).toBeNull()
      const token = ((await link(waiter, billId)).data as { token: string }).token

      const r = await receipt(customer, token)
      expect(r.error).toBeNull()
      const text = JSON.stringify(r.data)
      expect((r.data as { receipt: { method: string; total: number } }).receipt.method).toBe('transfer')
      expect((r.data as { receipt: { total: number } }).receipt.total).toBe(50)
      for (const word of [FAKE_MOBILE, 'mobile', 'nationalId', 'promptpay', 'recipient']) expect(text).not.toContain(word)
      expect(text).not.toMatch(UUID)
      const staffText = JSON.stringify((await link(waiter, billId)).data)
      for (const word of [FAKE_MOBILE, 'mobile', 'promptpay', 'recipient']) expect(staffText).not.toContain(word)
    },
    TIMEOUT_MS,
  )
})
