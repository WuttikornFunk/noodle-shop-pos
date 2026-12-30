// T9.4 (part 1): manager_export_day through PostgREST, against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The database side (bytes of the files, days, reconciliation) is in
// supabase/tests/database/33_manager_export_test.sql. Here, what a client gets:
//   1. manager1 gets the answer, strictly the shape agreed: four files in
//      order, file names, headers; no BOM in the text (the web page adds it)
//   2. a real bill (a customer order, a waiter takes cash) is in today's files:
//      the bill row (total = staff_bill_total), its dish, its payment
//   3. waiter1 and kitchen1 get staff_not_allowed; anon is refused (42501);
//      a day in the future is refused (22023)
//   4. calling it changes nothing in the database
//
// Never prints the URL or a password. The table made here is switched off at
// the end and its bill is cancelled if it is still open.

import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const MANAGER1 = 'noodle-shop+manager1@example.com'
const TEST_TIMEOUT_MS = 30_000

const HEADERS: Record<string, string> = {
  bills: 'รหัสบิล,โต๊ะ,ประเภทโต๊ะ,สถานะ,เปิดบิล,ปิดบิล,ยอดบิล (บาท),ยกเลิกโดย,เหตุผลที่ยกเลิก',
  items:
    'รหัสบิล,รหัสออเดอร์,รหัสรายการ,เวลาสั่ง,ช่องทางสั่ง,ผู้สั่ง,โต๊ะ,ทานที่ร้าน/ห่อกลับ,เมนู,แบบ,ตัวเลือก,หมายเหตุ,จำนวน,ราคาต่อหน่วย (บาท),ยอดรายการ (บาท),สถานะรายการ,สถานะครัว',
  payments:
    'รหัสการจ่าย,รหัสบิล,โต๊ะ,วิธี,ยอดที่ต้องจ่าย (บาท),รับมา (บาท),ทอน (บาท),ผู้รับเงิน,เวลารับเงิน,สถานะ,เวลา void,ผู้ void,เหตุผล void',
  cancellations:
    'รหัสรายการ,รหัสบิล,รหัสออเดอร์,โต๊ะ,เมนู,แบบ,จำนวน,มูลค่า (บาท),เวลายกเลิก,ผู้ยกเลิก,เหตุผล,ยกเลิกหลังครัวเริ่มทำ',
}

type ExportFile = { key: string; filename: string; row_count: number; csv: string }
type ExportAnswer = {
  day: string
  server_now: string
  files: ExportFile[]
  open_bills: { count: number; oldest_opened_at: string | null }
  voided_earlier: { day: string; count: number }[]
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

let manager: SupabaseClient
let waiter: SupabaseClient
let kitchen: SupabaseClient
let anon: SupabaseClient
let db: pg.Client
let managerId = ''
const madeTables: number[] = []

async function oneRow<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T> {
  const result = await db.query<T>(sql, params)
  if (result.rows.length !== 1) throw new Error(`expected one row, got ${result.rows.length}: ${sql}`)
  return result.rows[0]
}

async function counts(): Promise<string> {
  const r = await db.query<{ s: string }>(
    `select format('%s/%s/%s/%s/%s/%s/%s',
       (select count(*) from public.bills), (select count(*) from public.orders),
       (select count(*) from public.order_items), (select count(*) from public.order_item_prices),
       (select count(*) from public.payments), (select count(*) from public.status_events),
       (select count(*) from public.kitchen_board_signals)) as s`,
    [],
  )
  return r.rows[0].s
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
})

afterAll(async () => {
  for (const client of [manager, waiter, kitchen]) if (client) await client.auth.signOut()
  if (db) {
    if (madeTables.length > 0) {
      await db.query(
        `select public.cancel_bill(b.id, 'int: left by manager-export', $2::uuid)
           from public.bills b where b.table_id = any($1::bigint[]) and b.status = 'open'`,
        [madeTables, managerId],
      )
      await db.query('update public.tables set is_active = false where id = any($1::bigint[])', [madeTables])
    }
    await db.end()
  }
})

function file(answer: ExportAnswer, key: string): ExportFile {
  const f = answer.files.find((x) => x.key === key)
  if (!f) throw new Error(`no ${key} file`)
  return f
}

/** The lines of a csv (no header), split on the row end only; fine for rows without a new line inside. */
function rows(f: ExportFile): string[] {
  return f.csv.split('\r\n').slice(1).filter((l) => l !== '')
}

describe('manager_export_day through PostgREST (T9.4)', () => {
  it(
    'manager1: the agreed shape, files in order, headers, no BOM',
    async () => {
      const { data, error } = await manager.rpc('manager_export_day', { p_day: '2026-03-20' })
      expect(error).toBeNull()
      const answer = data as ExportAnswer
      expect(Object.keys(answer).sort()).toEqual(['day', 'files', 'open_bills', 'server_now', 'voided_earlier'])
      expect(answer.day).toBe('2026-03-20')
      expect(answer.files.map((f) => f.key)).toEqual(['bills', 'items', 'payments', 'cancellations'])
      expect(answer.files.map((f) => f.filename)).toEqual([
        'noodle-shop-2026-03-20-bills.csv',
        'noodle-shop-2026-03-20-items.csv',
        'noodle-shop-2026-03-20-payments.csv',
        'noodle-shop-2026-03-20-cancellations.csv',
      ])
      for (const f of answer.files) {
        expect(Object.keys(f).sort()).toEqual(['csv', 'filename', 'key', 'row_count'])
        expect(f.row_count).toBe(0)
        expect(f.csv).toBe(`${HEADERS[f.key]}\r\n`)
        expect(f.csv.charCodeAt(0)).not.toBe(0xfeff) // the web page adds the BOM
      }
      expect(answer.voided_earlier).toEqual([])
      expect(typeof answer.open_bills.count).toBe('number')
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'a real bill (customer order, waiter takes cash) is in today\'s files and reconciles',
    async () => {
      const name = `t94-int-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      const table = await oneRow<{ id: string }>(
        `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9000) returning id`,
        [name],
      )
      madeTables.push(Number(table.id))
      const token = (await oneRow<{ token: string }>('select token from public.table_tokens where table_id = $1', [table.id])).token
      const menu = await oneRow<{ item_id: string; variant_id: string }>(
        `select i.id as item_id, v.id as variant_id
           from public.menu_variants v join public.menu_items i on i.id = v.item_id
          where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'`,
        [],
      )
      const line = { item_id: Number(menu.item_id), variant_id: Number(menu.variant_id), options: [], quantity: 2 }
      const placed = await anon.rpc('customer_place_order', { p_token: token, p_lines: [line], p_request_id: randomUUID() })
      expect(placed.error).toBeNull()
      const orderId = Number((placed.data as { order_id: number }).order_id)
      const billId = Number((await oneRow<{ id: string }>('select bill_id as id from public.orders where id = $1', [orderId])).id)
      const total = (await waiter.rpc('staff_bill_total', { p_bill_id: billId })).data as number
      expect(total).toBeGreaterThan(0)
      const paid = await waiter.rpc('staff_record_payment', {
        p_bill_id: billId,
        p_method: 'cash',
        p_cash_received: total + 100,
        p_expected_total: total,
      })
      expect(paid.error).toBeNull()

      const { data, error } = await manager.rpc('manager_export_day')
      expect(error).toBeNull()
      const answer = data as ExportAnswer
      const billRow = rows(file(answer, 'bills')).find((l) => l.startsWith(`${billId},`))
      expect(billRow, 'the bill is in today\'s bills file').toBeDefined()
      const cells = billRow!.split(',')
      expect(cells[1]).toBe(`"${name}"`)
      expect(cells[3]).toBe('"paid"')
      expect(Number(cells[6])).toBe(total)

      const dishRows = rows(file(answer, 'items')).filter((l) => l.startsWith(`${billId},`))
      expect(dishRows).toHaveLength(1)
      const dish = dishRows[0].split(',')
      expect(dish[1]).toBe(String(orderId))
      expect(dish[4]).toBe('"customer"')
      expect(Number(dish[14])).toBe(total)

      const payRows = rows(file(answer, 'payments')).filter((l) => l.split(',')[1] === String(billId))
      expect(payRows).toHaveLength(1)
      const pay = payRows[0].split(',')
      expect(pay[3]).toBe('"cash"')
      expect(Number(pay[4])).toBe(total)
      expect(Number(pay[5])).toBe(total + 100)
      expect(Number(pay[6])).toBe(100)
      expect(pay[9]).toBe('"valid"')

      // Nothing a manager's file must not carry: no uuid, no token-shaped text.
      const all = answer.files.map((f) => f.csv).join('\n')
      expect(all).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i)
      expect(all).not.toMatch(/[0-9a-f]{32}/)
      expect(all).not.toContain(managerId)
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'waiter1 and kitchen1: staff_not_allowed; anon: 42501; a future day: 22023',
    async () => {
      for (const client of [waiter, kitchen]) {
        const { data, error } = await client.rpc('manager_export_day', { p_day: '2026-03-10' })
        expect(data).toBeNull()
        expect(error?.code).toBe('P0001')
        expect(error?.message).toBe('staff_not_allowed')
      }
      const refused = await anon.rpc('manager_export_day', { p_day: '2026-03-10' })
      expect(refused.data).toBeNull()
      expect(refused.error?.code).toBe('42501')

      const future = await manager.rpc('manager_export_day', { p_day: '2999-01-01' })
      expect(future.data).toBeNull()
      expect(future.error?.code).toBe('22023')
      expect(future.error?.message).toBe('invalid_day')
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'calling it changes nothing in the database',
    async () => {
      const before = await counts()
      for (const day of ['2026-03-20', undefined]) {
        const { error } = await manager.rpc('manager_export_day', day ? { p_day: day } : {})
        expect(error).toBeNull()
      }
      expect(await counts()).toBe(before)
    },
    TEST_TIMEOUT_MS,
  )
})
