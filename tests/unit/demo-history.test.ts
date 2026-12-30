// supabase/demo/history.sql (demo project only). The bills themselves are
// tested by supabase/tests/database/43_demo_history_test.sql, on a copy:
//   cp supabase/demo/history.sql supabase/tests/database/demo-files/history.sql.txt

import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replaceAll('\r\n', '\n') : `missing: ${path}`)
/** The checks before a row is touched: from the demo mark to the triggers, without comments. */
const gate = (sql: string) =>
  /if to_regclass\('demo\.mark'\)[\s\S]*?'demo_trigger_off' using errcode = 'P0001';\n\s*end if;/
    .exec(sql)?.[0]
    .replace(/--.*$/gm, '')
    .replace(/\s+/g, ' ')

describe('supabase/demo/history.sql', () => {
  const sql = read('supabase/demo/history.sql')

  it('is the file the database test runs', () => {
    expect(existsSync('supabase/demo/history.sql')).toBe(true)
    expect(read('supabase/tests/database/demo-files/history.sql.txt')).toBe(sql)
  })

  it('has the checks of reset.sql, all of them, before the first write', () => {
    const checks = gate(sql)
    expect(checks).toBeTruthy()
    expect(checks).toBe(gate(read('supabase/demo/reset.sql')))
    for (const code of ['demo_mark_missing', 'demo_no_recipient', 'demo_recipient_not_fake', 'demo_unexpected_staff', 'demo_staff_missing']) {
      expect(checks, code).toContain(`'${code}'`)
    }
    expect(sql.slice(0, sql.indexOf("'demo_trigger_off'"))).not.toMatch(/^\s*(insert|update|delete|truncate|alter|create|perform)\b/im)
  })

  it('takes every price from price_line and every payment from bill_total', () => {
    const code = sql.replace(/--.*$/gm, '')
    expect(code).toContain('public.price_line(')
    expect(code).toContain('public.bill_total(')
    expect(code).not.toMatch(/\bprice\w*['"]?\s*(=|:)\s*\d/i)
  })

  it('has no random: the same day gives the same bills', () => {
    expect(sql.replace(/--.*$/gm, '')).not.toMatch(/random|gen_random_uuid|clock_timestamp/i)
  })
})
