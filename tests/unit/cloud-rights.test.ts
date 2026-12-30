// supabase/checks/cloud-rights.sql is pasted in the SQL editor of a cloud
// project, so it has to carry the expected rights itself. This keeps them equal
// to the allowlist of supabase/tests/database/35_permissions_catalog_test.sql,
// row by row, and the file read only. That it works is tested on the local
// database by tests/integration/cloud-rights.int.test.ts.

import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replaceAll('\r\n', '\n') : '')
const allowlist = read('supabase/tests/database/35_permissions_catalog_test.sql')
const check = read('supabase/checks/cloud-rights.sql')

/** The rows about schema public between a start and the next line that closes the list. */
function rows(text: string, start: string): string[] {
  const from = text.indexOf(start)
  if (from < 0) return []
  const body = text.slice(from, text.indexOf('\n)', from))
  return [...body.matchAll(/^\s*(\('public[.'].*\)),?$/gm)].map((m) => m[1])
}

describe('supabase/checks/cloud-rights.sql', () => {
  it.each([
    ['e_fn', 58],
    ['e_rel', 23],
    ['e_seq', 14],
    ['e_col', 3],
    ['e_sch', 1],
  ])('%s: the same rows as the allowlist of file 35', (name, atLeast) => {
    const wanted = rows(allowlist, `create temp table ${name} `)
    expect(wanted.length).toBeGreaterThanOrEqual(atLeast)
    expect(rows(check, `${name}(`)).toEqual(wanted)
  })

  it('is one SELECT and changes nothing', () => {
    const sql = check.replace(/--.*$/gm, '').replace(/'(?:[^']|'')*'/g, "''").trim()
    expect(sql).toMatch(/^with\b/i)
    expect(sql.indexOf(';')).toBe(sql.length - 1)
    expect(sql).not.toMatch(/\b(insert|update|delete|truncate|grant|revoke|alter|create|drop|do|call|set|copy)\b/i)
  })
})
