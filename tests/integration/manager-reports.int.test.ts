// Costs, expenses and the reports of a day, a month and a year, against the LOCAL stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The figures are in supabase/tests/database/40_costs, 41_expenses and
// 42_report and 44_report_periods. Here:
//   1. what a client gets from PostgREST: anon and customers, waiter1 and
//      kitchen1 are refused by every function and every table; manager1 is not
//   2. realtime sends none of the tables
//   3. two real connections change the same cost, and fill in the same month,
//      at the same moment: one wins, the other is told
//
// The cost changed here is น้ำเปล่าขวด's; the month is January 2020. Both are
// put back; the history rows stay (append only).
// Never prints the URL or a password.

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const MONTH = '2020-01-01'
const NONE = { rent: null, wages: null, utilities: null, other: null }
const TABLES = ['menu_costs', 'menu_cost_changes', 'order_item_costs', 'monthly_expenses', 'monthly_expense_changes']

const isLocal = (u: string) => ['localhost', '127.0.0.1'].includes(new URL(u).hostname)
const newClient = () =>
  createClient(url, publishableKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } })

const clients: Record<string, SupabaseClient> = {}
const conns: pg.Client[] = []
let db: pg.Client
let managerId = ''
let variantId = 0

const calls = (): [string, Record<string, unknown>][] => [
  ['manager_get_costs', {}],
  ['manager_set_cost', { p_kind: 'variant', p_id: variantId, p_expected_cost: null, p_cost: 1 }],
  ['manager_set_expenses', { p_month: MONTH, p_expected: NONE, p_amounts: { ...NONE, rent: 1 } }],
  ['manager_report_day', { p_day: MONTH }],
  ['manager_report_month', { p_month: MONTH }],
  ['manager_report_year', { p_year: 2020 }],
]

async function connect() {
  const c = new pg.Client({ connectionString: dbUrl })
  await c.connect()
  conns.push(c)
  return c
}

/** A transaction of its own as manager1. */
async function managerConnection() {
  const c = await connect()
  await c.query('begin')
  await c.query("select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)", [
    JSON.stringify({ sub: managerId, role: 'authenticated' }),
    managerId,
  ])
  await c.query('set local role authenticated')
  return c
}

const pid = async (c: pg.Client) => (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0].pid

async function waitsForLock(p: number) {
  for (let i = 0; i < 200; i++) {
    const r = await db.query("select 1 from pg_stat_activity where pid = $1 and wait_event_type = 'Lock'", [p])
    if (r.rowCount) return
    await new Promise((done) => setTimeout(done, 25))
  }
  throw new Error('the second connection never waited for the first')
}

/** Both send at the same moment: the first holds the row until the second waits. */
async function atOnce(sql: string, first: unknown[], second: unknown[]) {
  const a = await managerConnection()
  const b = await managerConnection()
  const bPid = await pid(b)
  await a.query(sql, first)
  const late = b.query(sql, second).then(
    () => 'ok',
    (e: Error) => e.message,
  )
  await waitsForLock(bPid)
  await a.query('commit')
  const answer = await late
  await b.query('rollback')
  return answer
}

async function putBack() {
  await db.query("delete from public.menu_costs where kind = 'variant' and target_id = $1", [variantId])
  await db.query('delete from public.monthly_expenses where month = $1', [MONTH])
}

let costBefore: number | null = null

beforeAll(async () => {
  if (!url || !publishableKey || !password || !dbUrl) throw new Error('Missing in .env (see .env.example)')
  if (!isLocal(url) || !isLocal(dbUrl)) throw new Error('Refusing to run: Supabase URL or DB URL is not local')
  db = await connect()
  clients.anon = newClient()
  for (const who of ['manager1', 'waiter1', 'kitchen1']) {
    clients[who] = newClient()
    const login = await clients[who].auth.signInWithPassword({ email: `noodle-shop+${who}@example.com`, password })
    if (login.error) throw new Error(`${who} cannot log in: run npm run dev:users`)
  }
  managerId = (await db.query<{ id: string }>("select id from auth.users where email = 'noodle-shop+manager1@example.com'")).rows[0].id
  variantId = Number(
    (await db.query<{ id: string }>("select v.id from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name = 'น้ำเปล่าขวด'")).rows[0].id,
  )
  costBefore =
    (await db.query<{ cost: number }>("select cost from public.menu_costs where kind = 'variant' and target_id = $1", [variantId])).rows[0]?.cost ?? null
})
beforeEach(putBack)
afterAll(async () => {
  if (db) {
    await putBack()
    if (costBefore !== null) await db.query("insert into public.menu_costs values ('variant', $1, $2)", [variantId, costBefore])
  }
  await Promise.all(conns.map((c) => c.end()))
})

describe('who', () => {
  it.each(['anon', 'waiter1', 'kitchen1'])('%s: every function refuses, every table is closed, nothing changes', async (who) => {
    for (const [fn, args] of calls()) {
      const { data, error } = await clients[who].rpc(fn, args)
      expect(data, fn).toBeNull()
      expect([error?.code, error?.message], fn).toEqual(
        who === 'anon' ? ['42501', `permission denied for function ${fn}`] : ['P0001', 'staff_not_allowed'],
      )
    }
    for (const table of TABLES) {
      const { data, error } = await clients[who].from(table).select('*')
      expect([data, error?.code], table).toEqual([null, '42501'])
    }
    expect((await db.query('select 1 from public.menu_costs where target_id = $1 and kind = $2', [variantId, 'variant'])).rowCount).toBe(0)
    expect((await db.query('select 1 from public.monthly_expenses where month = $1', [MONTH])).rowCount).toBe(0)
  })

  it('manager1: the functions answer; the tables stay closed', async () => {
    for (const [fn, args] of calls()) {
      const { data, error } = await clients.manager1.rpc(fn, args)
      expect(error, fn).toBeNull()
      expect(data, fn).toBeTruthy()
    }
    for (const table of TABLES) expect((await clients.manager1.from(table).select('*')).error?.code, table).toBe('42501')
  })

  it('a decimal cost or expense is refused, not rounded', async () => {
    const cost = await clients.manager1.rpc('manager_set_cost', { p_kind: 'variant', p_id: variantId, p_expected_cost: null, p_cost: 1.5 })
    expect(cost.error?.code).toBe('22P02')
    const rent = await clients.manager1.rpc('manager_set_expenses', { p_month: MONTH, p_expected: NONE, p_amounts: { ...NONE, rent: 1.5 } })
    expect(rent.error?.message).toBe('invalid_amounts')
  })

  it('realtime sends none of the tables', async () => {
    const { rows } = await db.query('select tablename from pg_publication_tables where tablename = any ($1)', [TABLES])
    expect(rows).toEqual([])
  })
})

describe('a day, a month and a year of the same bills', () => {
  const ask = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await clients.manager1.rpc(fn, args)
    if (error) throw new Error(`${fn}: ${error.message}`)
    return data
  }
  type Sold = { sales: number; bills: number }
  const sum = (list: Sold[]) => ({ sales: list.reduce((n, x) => n + x.sales, 0), bills: list.reduce((n, x) => n + x.bills, 0) })
  const sold = ({ sales, bills }: Sold) => ({ sales, bills })

  it('null is today, this month and this year, and they agree', async () => {
    const day = await ask('manager_report_day', { p_day: null })
    const month = await ask('manager_report_month', { p_month: null })
    const year = await ask('manager_report_year', { p_year: null })
    expect([month.to, year.to, year.year]).toEqual([day.day, day.day, Number(day.day.slice(0, 4))])
    expect([day.hours.length, month.days.length, year.months.length]).toEqual([24, Number(day.day.slice(8)), 12])
    expect(sum(day.hours)).toEqual(sold(day))
    expect(sum(month.days)).toEqual(sold(month))
    expect(sum(year.months)).toEqual(sold(year))
    expect(sold(month.days.at(-1))).toEqual(sold(day))
    expect(sold(year.months[Number(day.day.slice(5, 7)) - 1])).toEqual(sold(month))
  })

  it('a day and a year there is no report of', async () => {
    const day = await clients.manager1.rpc('manager_report_day', { p_day: '2019-12-31' })
    expect([day.error?.code, day.error?.message]).toEqual(['22023', 'invalid_day'])
    const year = await clients.manager1.rpc('manager_report_year', { p_year: 2019 })
    expect([year.error?.code, year.error?.message]).toEqual(['22023', 'invalid_year'])
  })
})

describe('two devices at the same moment', () => {
  it('the same cost, both from "not entered": the second is told, and does not write over it', async () => {
    const sql = "select public.manager_set_cost('variant', $1, null, $2)"
    expect(await atOnce(sql, [variantId, 4], [variantId, 5])).toBe('cost_changed')
    expect((await db.query("select cost from public.menu_costs where kind = 'variant' and target_id = $1", [variantId])).rows).toEqual([{ cost: 4 }])
  })

  it('the same new month', async () => {
    const sql = `select public.manager_set_expenses('${MONTH}', $1, $2)`
    expect(await atOnce(sql, [NONE, { ...NONE, rent: 100 }], [NONE, { ...NONE, rent: 200 }])).toBe('expenses_changed')
    expect((await db.query('select rent from public.monthly_expenses where month = $1', [MONTH])).rows).toEqual([{ rent: 100 }])
  })
})
