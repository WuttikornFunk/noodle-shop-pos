// The server of npm run test:csp (tests/e2e-csp/site.ts): it must send what
// public/_headers says, with the local Supabase as the only difference, and
// must not serve a file outside the build folder.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { headersForPath, parseHeadersFile } from '../../scripts/headers-file.ts'
import { fileFor, headersFor } from '../e2e-csp/site.ts'

const text = readFileSync(fileURLToPath(new URL('../../public/_headers', import.meta.url)), 'utf8')
const LOCAL = 'http://127.0.0.1:54321'

describe('headersFor', () => {
  it('is public/_headers with the local Supabase added to connect-src, and nothing else', () => {
    for (const path of ['/', '/login', '/t/x', '/r/x', '/assets/a.js']) {
      const shipped = headersForPath(parseHeadersFile(text).rules, path)
      const sent = headersFor(text, path, LOCAL)
      const added = ` http://127.0.0.1:54321 ws://127.0.0.1:54321`
      expect(sent.get('content-security-policy')).toContain(added)
      sent.set('content-security-policy', (sent.get('content-security-policy') as string).replace(added, ''))
      expect([...sent]).toEqual([...shipped])
      const connect = (headersFor(text, path, LOCAL).get('content-security-policy') as string).split(';').find((d) => d.includes(added))
      expect(connect?.trim()).toMatch(/^connect-src /)
    }
  })

  it('refuses a Supabase that is not local', () => {
    for (const url of ['https://example.supabase.co', 'http://example.com:54321', 'https://127.0.0.1.example.com']) {
      expect(() => headersFor(text, '/', url)).toThrow(/not local/)
    }
  })

  it('refuses a file that only reports', () => {
    const reportOnly = text.replace('Content-Security-Policy:', 'Content-Security-Policy-Report-Only:')
    expect(() => headersFor(reportOnly, '/', LOCAL)).toThrow(/no enforced/)
  })
})

describe('fileFor', () => {
  let base = ''
  let dir = ''
  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'csp-site-')))
    dir = join(base, 'site')
    mkdirSync(join(dir, 'assets'), { recursive: true })
    mkdirSync(join(base, 'site-other'))
    for (const f of ['site/index.html', 'site/_headers', 'site/assets/a.js', 'secret.txt', 'site-other/b.js']) writeFileSync(join(base, f), 'x')
  })
  afterAll(() => rmSync(base, { recursive: true, force: true }))

  it('serves a file of the folder, and index.html for the paths of the app', () => {
    expect(fileFor(dir, '/assets/a.js')).toBe(join(dir, 'assets', 'a.js'))
    for (const path of ['/', '/login', '/t/x/cart', '/assets', '/_headers']) expect(fileFor(dir, path), path).toBe(join(dir, 'index.html'))
  })

  it('never a file outside it', () => {
    for (const path of ['/../secret.txt', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/..%5csecret.txt', '/assets/../../secret.txt', '/../site-other/b.js', '/%00', '/%']) {
      const file = fileFor(dir, path)
      // on Linux a backslash is an ordinary character of a name: index.html
      expect(file === null || file === join(dir, 'index.html'), path).toBe(true)
    }
    expect(fileFor(dir, '/../secret.txt')).toBeNull()
  })
})
