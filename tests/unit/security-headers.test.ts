// T9.2 part C1: the web security headers in public/_headers (Cloudflare Pages).
//
// These tests read the REAL file, not a copy. They check the rules we agreed
// with the owner:
//   - CSP is enforced (Content-Security-Policy), after a report-only round on
//     the test project. The built site runs under it in npm run test:csp.
//   - connect-src names exactly the two Supabase hosts (https and wss), no
//     wildcard, no localhost; no 'unsafe-inline' / 'unsafe-eval' anywhere.
//   - Referrer-Policy no-referrer, nosniff, noindex, frame-ancestors 'none'.
//   - Permissions-Policy never turns off wake lock or clipboard write (the
//     kitchen screen and the waiter's copy button use them).
//   - Cache-Control: no-store only on /t/* and /r/*.
//
// What a unit test cannot show (does Cloudflare apply these rules to the
// index.html fallback, does it join our value with its own default) is in the
// after-deploy checklist, not here.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { headersForPath, parseHeadersFile } from '../../scripts/headers-file.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HEADERS_PATH = join(ROOT, 'public', '_headers')

// Project URLs (not secrets): the test project and the real project.
const TEST_HOST = 'demoprojectref000000.supabase.co'
const PROD_HOST = 'realprojectref000000.supabase.co'

// Enforced. Going back to report-only: docs/deploy-demo.md, 4.4.
const CSP_HEADER_NAME = 'Content-Security-Policy'
const OTHER_CSP_HEADER_NAME = 'Content-Security-Policy-Report-Only'

function readText(): string {
  expect(existsSync(HEADERS_PATH), 'public/_headers must exist').toBe(true)
  return readFileSync(HEADERS_PATH, 'utf8')
}

function parsed() {
  const result = parseHeadersFile(readText())
  expect(result.problems).toEqual([])
  return result.rules
}

function onAnyPath(): Map<string, string> {
  return headersForPath(parsed(), '/')
}

function cspDirectives(): Map<string, string[]> {
  const value = onAnyPath().get(CSP_HEADER_NAME.toLowerCase())
  expect(value, `${CSP_HEADER_NAME} must be set on /*`).toBeTypeOf('string')
  const map = new Map<string, string[]>()
  for (const part of (value as string).split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    const [name, ...sources] = tokens as [string, ...string[]]
    expect(map.has(name), `CSP directive ${name} appears twice`).toBe(false)
    map.set(name, sources)
  }
  return map
}

describe('public/_headers: the file itself', () => {
  it('parses without problems and stays inside the Cloudflare limits', () => {
    const text = readText()
    const { rules, problems } = parseHeadersFile(text)
    expect(problems).toEqual([])
    expect(rules.length).toBeGreaterThan(0)
    expect(rules.length).toBeLessThanOrEqual(100)
    for (const line of text.split(/\r?\n/)) expect(line.length).toBeLessThanOrEqual(2000)
    const patterns = rules.map((r) => r.pattern)
    expect(new Set(patterns).size).toBe(patterns.length)
    for (const p of patterns) expect(p.split('*').length - 1).toBeLessThanOrEqual(1)
  })

  it('holds no local address and no wildcard host anywhere', () => {
    const text = readText()
    expect(text).not.toMatch(/localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]/i)
    expect(text).not.toMatch(/\*\.supabase\.co/i)
  })
})

describe('public/_headers: Content-Security-Policy', () => {
  it('is enforced, and not also sent as report-only', () => {
    const headers = onAnyPath()
    expect(headers.has(CSP_HEADER_NAME.toLowerCase())).toBe(true)
    expect(headers.has(OTHER_CSP_HEADER_NAME.toLowerCase())).toBe(false)
  })

  it('denies by default and has no unsafe-inline / unsafe-eval / wildcard source', () => {
    const csp = cspDirectives()
    expect(csp.get('default-src')).toEqual(["'none'"])
    expect(csp.get('script-src')).toEqual(["'self'"])
    expect(csp.get('style-src')).toEqual(["'self'"])
    for (const [name, sources] of csp) {
      for (const s of sources) {
        expect(s, `${name} source`).not.toMatch(/unsafe-inline|unsafe-eval|unsafe-hashes/)
        expect(s, `${name} source`).not.toContain('*')
        expect(s, `${name} source`).not.toMatch(/^(https?|wss?):$/)
        expect(s, `${name} source`).not.toMatch(/^http:|^ws:/)
      }
    }
  })

  it('locks framing, plugins, base URL and form targets', () => {
    const csp = cspDirectives()
    expect(csp.get('frame-ancestors')).toEqual(["'none'"])
    expect(csp.get('object-src')).toEqual(["'none'"])
    expect(csp.get('base-uri')).toEqual(["'none'"])
    expect(csp.get('form-action')).toEqual(["'self'"])
  })

  it('allows only what the app loads: own files, data: images, own manifest', () => {
    const csp = cspDirectives()
    expect(csp.get('font-src')).toEqual(["'self'"])
    expect(csp.get('img-src')).toEqual(["'self'", 'data:'])
    expect(csp.get('manifest-src')).toEqual(["'self'"])
  })

  it('connect-src names both Supabase hosts, https and wss, and nothing else', () => {
    const sources = cspDirectives().get('connect-src')
    expect(sources).toBeDefined()
    expect([...(sources as string[])].sort()).toEqual(
      [
        `https://${PROD_HOST}`,
        `https://${TEST_HOST}`,
        `wss://${PROD_HOST}`,
        `wss://${TEST_HOST}`,
      ].sort(),
    )
  })
})

describe('public/_headers: the other security headers', () => {
  it('sends no Referer, no sniffing, noindex', () => {
    const h = onAnyPath()
    expect(h.get('referrer-policy')).toBe('no-referrer')
    expect(h.get('x-content-type-options')).toBe('nosniff')
    expect(h.get('x-robots-tag')).toMatch(/\bnoindex\b/)
    expect(h.get('x-robots-tag')).toMatch(/\bnofollow\b/)
  })

  it('Permissions-Policy turns off what the app does not use, never wake lock or clipboard write', () => {
    const value = onAnyPath().get('permissions-policy')
    expect(value).toBeTypeOf('string')
    const policy = new Map<string, string>()
    for (const part of (value as string).split(',')) {
      const m = /^\s*([a-z-]+)\s*=\s*(.*?)\s*$/.exec(part)
      expect(m, `bad Permissions-Policy item: ${part}`).not.toBeNull()
      policy.set((m as RegExpExecArray)[1] as string, (m as RegExpExecArray)[2] as string)
    }
    for (const name of ['camera', 'microphone', 'geolocation', 'payment', 'usb']) {
      expect(policy.get(name), name).toBe('()')
    }
    // Turning these off breaks the kitchen screen (wake lock) and the copy button.
    for (const name of ['wake-lock', 'screen-wake-lock', 'clipboard-write']) {
      const allow = policy.get(name)
      expect(allow === undefined || allow !== '()', `${name} must not be turned off`).toBe(true)
    }
  })

  it('X-Frame-Options is DENY on every path (the same as CSP frame-ancestors, for old browsers)', () => {
    for (const path of ['/', '/login', '/waiter', '/kitchen', '/manager/menu', '/t/abc', '/t/abc/cart', '/r/abc', '/assets/index-abc.js', '/menu/noodle-soup.webp', '/manifest.webmanifest']) {
      expect(headersForPath(parsed(), path).get('x-frame-options'), path).toBe('DENY')
    }
  })

  it('the same security headers reach the token pages too', () => {
    for (const path of ['/t/abc', '/t/abc/cart', '/r/abc']) {
      const h = headersForPath(parsed(), path)
      expect(h.get('referrer-policy'), path).toBe('no-referrer')
      expect(h.has(CSP_HEADER_NAME.toLowerCase()), path).toBe(true)
    }
  })
})

describe('public/_headers: Cache-Control', () => {
  it('is no-store on /t/* and /r/*', () => {
    for (const path of ['/t/abc', '/t/abc/cart', '/t/abc/item/3', '/r/abc']) {
      expect(headersForPath(parsed(), path).get('cache-control'), path).toBe('no-store')
    }
  })

  it('is not set by us anywhere else (Cloudflare default stays)', () => {
    for (const path of ['/', '/login', '/waiter', '/kitchen', '/manager/menu', '/assets/index-abc.js', '/menu/noodle-soup.webp']) {
      expect(headersForPath(parsed(), path).has('cache-control'), path).toBe(false)
    }
  })
})

describe('agrees with index.html and robots.txt', () => {
  it('meta robots and meta referrer say the same as the headers', () => {
    const html = readFileSync(join(ROOT, 'index.html'), 'utf8')
    expect(html).toMatch(/<meta\s+name="robots"\s+content="[^"]*noindex[^"]*"/)
    expect(html).toMatch(/<meta\s+name="referrer"\s+content="no-referrer"/)
  })

  it('robots.txt still blocks every crawler', () => {
    const txt = readFileSync(join(ROOT, 'public', 'robots.txt'), 'utf8')
    expect(txt).toMatch(/^User-agent:\s*\*\s*$/m)
    expect(txt).toMatch(/^Disallow:\s*\/\s*$/m)
  })
})

describe('parseHeadersFile / headersForPath (made-up input)', () => {
  it('reads patterns, headers, comments, detach lines', () => {
    const { rules, problems } = parseHeadersFile(
      ['# comment', '/*', '  X-A: one', '  X-B: two: three', '', '/p/*', '  ! X-A', '  X-A: two'].join('\n'),
    )
    expect(problems).toEqual([])
    expect(rules).toEqual([
      {
        pattern: '/*',
        headers: [
          { name: 'X-A', value: 'one', detach: false },
          { name: 'X-B', value: 'two: three', detach: false },
        ],
      },
      {
        pattern: '/p/*',
        headers: [
          { name: 'X-A', value: '', detach: true },
          { name: 'X-A', value: 'two', detach: false },
        ],
      },
    ])
  })

  it('joins repeated headers with a comma, in file order, and a detach clears earlier ones', () => {
    const { rules } = parseHeadersFile(['/*', '  X-A: one', '/p/*', '  X-A: two', '/q/*', '  ! X-A', '  X-A: three'].join('\n'))
    expect(headersForPath(rules, '/p/x').get('x-a')).toBe('one, two')
    expect(headersForPath(rules, '/q/x').get('x-a')).toBe('three')
    expect(headersForPath(rules, '/z').get('x-a')).toBe('one')
  })

  it('matches a splat greedily and a plain path exactly', () => {
    const { rules } = parseHeadersFile(['/t/*', '  X-T: 1', '/exact', '  X-E: 1'].join('\n'))
    expect(headersForPath(rules, '/t/a/b/c').has('x-t')).toBe(true)
    expect(headersForPath(rules, '/t/').has('x-t')).toBe(true)
    expect(headersForPath(rules, '/tt/a').has('x-t')).toBe(false)
    expect(headersForPath(rules, '/exact').has('x-e')).toBe(true)
    expect(headersForPath(rules, '/exact/more').has('x-e')).toBe(false)
  })

  it('reports lines it cannot read instead of ignoring them', () => {
    const bad = parseHeadersFile(['  X-Orphan: before any pattern', '/ok', '  no-colon-line', 'not-a-path-line'].join('\n'))
    expect(bad.problems.length).toBe(3)
  })

  it('reports an absolute URL that is not https, and two splats', () => {
    const bad = parseHeadersFile(['http://example.com/*', '  X-A: 1', '/a/*/b/*', '  X-B: 1'].join('\n'))
    expect(bad.problems.length).toBe(2)
  })
})
