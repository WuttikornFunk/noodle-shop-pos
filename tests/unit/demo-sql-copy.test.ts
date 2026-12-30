// Demo P4: `supabase test db` shows its container supabase/tests/database
// only, so 37_demo_reset_test.sql runs copies of the two files the owner
// pastes in the SQL editor. This keeps the copies equal to the real files:
//   cp supabase/demo/setup.sql supabase/tests/database/demo-files/setup.sql.txt
//   cp supabase/demo/reset.sql supabase/tests/database/demo-files/reset.sql.txt

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replaceAll('\r\n', '\n') : `missing: ${path}`)

describe('supabase/demo', () => {
  it.each(['setup.sql', 'reset.sql'])('%s is the file the database test runs', (name) => {
    expect(existsSync(`supabase/demo/${name}`)).toBe(true)
    expect(read(`supabase/tests/database/demo-files/${name}.txt`)).toBe(read(`supabase/demo/${name}`))
  })

  it('is not a migration and not in the seed', () => {
    for (const name of readdirSync('supabase/migrations')) expect(read(`supabase/migrations/${name}`)).not.toMatch(/\bdemo\./)
    expect(read('supabase/config.toml')).not.toMatch(/sql_paths.*demo/)
  })

  it('writes sales through the real functions only, and no amount of money', () => {
    const sql = read('supabase/demo/reset.sql').replace(/--.*$/gm, '')
    expect(sql).not.toMatch(/insert\s+into/i)
    expect(sql).not.toMatch(/\bprice\w*['"]?\s*(=|:)\s*\d/i)
    for (const name of ['place_order', 'waiter_open_takeaway', 'set_kitchen_status', 'cancel_order_item', 'record_payment', 'bill_total']) {
      expect(sql, name).toContain(`public.${name}(`)
    }
  })
})
