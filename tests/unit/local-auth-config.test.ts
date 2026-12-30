// T9.2 part B3: the local Supabase auth settings in supabase/config.toml that
// the cloud project must match (the cloud settings are set by hand, see
// docs/deploy-demo.md 2.7).
//
// Passwords: the shortest password the local auth server accepts is 10
// characters, the same as the cloud setting, so a test or script that works
// here is not tested with a password the cloud would refuse.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const config = readFileSync(fileURLToPath(new URL('../../supabase/config.toml', import.meta.url)), 'utf8')

function setting(name: string): string | undefined {
  const m = new RegExp(`^${name}\\s*=\\s*(.+?)\\s*(?:#.*)?$`, 'm').exec(config)
  return m?.[1]
}

describe('supabase/config.toml: auth', () => {
  it('minimum_password_length is at least 10', () => {
    const value = Number(setting('minimum_password_length'))
    expect(Number.isInteger(value)).toBe(true)
    expect(value).toBeGreaterThanOrEqual(10)
  })

  it('there is exactly one minimum_password_length setting', () => {
    expect(config.match(/^minimum_password_length\s*=/gm)?.length).toBe(1)
  })
})
