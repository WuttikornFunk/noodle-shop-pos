// supabase/checks/cloud-rights.sql on the LOCAL database: all OK as it is, and
// each kind of difference is named. Every change is made in a transaction that
// is rolled back. Run: npm run test:integration (before: npm run db:reset)

import { existsSync, readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const FILE = 'supabase/checks/cloud-rights.sql'
const sql = existsSync(FILE) ? readFileSync(FILE, 'utf8') : 'select null as no, null as what, null as result where false'

let db: pg.Client

/** what -> result */
async function check(): Promise<Record<string, string>> {
  const { rows } = await db.query<{ what: string; result: string }>(sql)
  return Object.fromEntries(rows.map((r) => [r.what, r.result]))
}
const ALL = ['tables', 'columns', 'sequences', 'functions', 'row level security', 'default privileges', 'schema public', 'realtime']
const problems = async () => {
  const result = await check()
  expect(Object.keys(result)).toEqual(ALL)
  return Object.entries(result).filter(([, r]) => r !== 'OK')
}

beforeAll(async () => {
  if (!['localhost', '127.0.0.1'].includes(new URL(dbUrl).hostname)) throw new Error('SUPABASE_DB_URL is not local')
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
})
afterAll(async () => {
  await db?.end()
})

describe('as migrated', () => {
  it('every line is OK, in a read only transaction', async () => {
    await db.query('begin read only')
    try {
      const result = await check()
      expect(result).toEqual(Object.fromEntries(ALL.map((what) => [what, 'OK'])))
    } finally {
      await db.query('rollback')
    }
  })
})

describe('a difference is named, and only on its own line', () => {
  beforeEach(async () => {
    await db.query('begin')
  })
  afterEach(async () => {
    await db.query('rollback')
  })

  it.each([
    ['tables', 'a right that is missing', 'revoke select on public.staff from authenticated', 'public.staff'],
    ['tables', 'service_role without its rights', 'revoke select, insert, update, delete on public.bills from service_role', 'service_role=Dxtm'],
    ['tables', 'a table nobody wrote down', 'create table public.extra (id int); alter table public.extra enable row level security', 'public.extra'],
    ['columns', 'a column too many', 'grant select (created_by_name) on public.orders to authenticated', 'public.orders|authenticated'],
    ['sequences', 'service_role without a sequence', 'revoke all on sequence public.bills_id_seq from service_role', 'public.bills_id_seq'],
    ['functions', 'service_role without a function', 'revoke execute on function public.bill_total(bigint) from service_role', 'public.bill_total'],
    ['functions', 'a function open to PUBLIC', 'grant execute on function public.cash_change(integer, integer) to public', 'public.cash_change'],
    ['row level security', 'a table without it', 'alter table public.staff disable row level security', 'staff'],
    [
      'default privileges',
      'new tables open to anon',
      'alter default privileges for role postgres in schema public grant select on tables to anon',
      'anon=r',
    ],
    ['realtime', 'the kitchen board is not published', 'alter publication supabase_realtime drop table public.kitchen_board_signals', 'nothing'],
  ])('%s: %s', async (what, _name, change, text) => {
    await db.query(change)
    const found = await problems()
    expect(found.map(([k]) => k)).toEqual([what])
    expect(found[0][1]).toContain(text)
  })

  const own = (returns: string, body: string) =>
    `create function public.rls_auto_enable() returns ${returns} language plpgsql as $$ begin ${body} end $$;
     grant execute on function public.rls_auto_enable() to public`

  it("Supabase's own rls_auto_enable (an event trigger) is left out", async () => {
    await db.query(own('event_trigger', ''))
    expect(await problems()).toEqual([])
  })

  it('any other function with that name is not', async () => {
    await db.query(own('integer', 'return 1;'))
    const found = await problems()
    expect(found.map(([k]) => k)).toEqual(['functions'])
    expect(found[0][1]).toContain('public.rls_auto_enable()')
  })
})
