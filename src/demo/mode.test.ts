import { afterEach, describe, expect, it, vi } from 'vitest'
import { REAL_HOST, appMode, modeForUrl } from './mode'

// Demo P3: the database's address tells the mode. Anything that is not
// exactly the real project or this computer is the demo.

afterEach(() => vi.unstubAllEnvs())

describe('modeForUrl', () => {
  it.each([
    ['the real project', `https://${REAL_HOST}`, 'real'],
    ['the real project, with a path and capitals', `https://${REAL_HOST.toUpperCase()}/rest/v1`, 'real'],
    ['localhost', 'http://localhost:54321', 'local'],
    ['127.0.0.1', 'http://127.0.0.1:54321', 'local'],
    ['another Supabase project', 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co', 'demo'],
    ['the real host with more after it', `https://${REAL_HOST}.example.com`, 'demo'],
    ['the real host with more before it', `https://x${REAL_HOST}`, 'demo'],
    ['a subdomain of the real host', `https://db.${REAL_HOST}`, 'demo'],
    ['the real host only in the path', `https://example.com/${REAL_HOST}`, 'demo'],
    ['the real host only as a user name', `https://${REAL_HOST}@example.com`, 'demo'],
    ['localhost with more after it', 'http://localhost.example.com', 'demo'],
    ['a name under localhost', 'http://demo.localhost:54321', 'demo'],
    ['an address on the shop network', 'http://192.168.1.10:54321', 'demo'],
    ['no scheme', REAL_HOST, 'demo'],
    ['nothing', '', 'demo'],
    ['missing', undefined, 'demo'],
  ] as const)('%s', (_label, url, mode) => {
    expect(modeForUrl(url)).toBe(mode)
  })
})

describe('appMode', () => {
  it('reads VITE_SUPABASE_URL', () => {
    vi.stubEnv('VITE_SUPABASE_URL', `https://${REAL_HOST}`)
    expect(appMode()).toBe('real')
    vi.stubEnv('VITE_SUPABASE_URL', 'http://localhost:54321')
    expect(appMode()).toBe('local')
    vi.stubEnv('VITE_SUPABASE_URL', 'https://unknown.example')
    expect(appMode()).toBe('demo')
  })
})
