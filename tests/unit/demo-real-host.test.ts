// Demo P3: the real project's host in src/demo/mode.ts is one the web host
// lets the app reach (public/_headers), and is not the test project's. A typo
// there would put the demo labels on the real shop.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { REAL_HOST } from '../../src/demo/mode.ts'

// The same constant as in security-headers.test.ts (a project URL, not a secret).
const PROD_HOST = 'realprojectref000000.supabase.co'

describe('REAL_HOST', () => {
  it('is the real project, also named in public/_headers', () => {
    expect(REAL_HOST).toBe(PROD_HOST)
    expect(readFileSync('public/_headers', 'utf8')).toContain(`https://${REAL_HOST} `)
  })
})
