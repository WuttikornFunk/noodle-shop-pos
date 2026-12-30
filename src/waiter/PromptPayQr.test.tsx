import jsQR from 'jsqr'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { encode } from 'uqr'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { promptPayPayload, type PromptPayRecipient } from '../lib/promptpay'
import { PromptPayQr } from './PromptPayQr'
import componentSource from './PromptPayQr.tsx?raw'

// T7.6 (part 3): the PromptPay QR on the waiter's transfer sheet. Design:
// docs/design/waiter-ui.md 13.5 and 13.7 (approved 29 Nov 2026).
//
// <PromptPayQr payload amount /> draws the QR of `payload` (the text from
// promptPayPayload) as an <svg> of <rect>s in JSX, from uqr's
// encode(payload, { ecc: 'M', border: 4 }): no renderSVG, no innerHTML.
// Black on white (its own white background, so a dark theme does not
// matter), 240 x 240 CSS px, square at any width (viewBox, crispEdges).
// role="img", aria-label "QR พร้อมเพย์ {amount} บาท" and nothing else: the
// payload, the recipient and the PromptPay AID are nowhere in the markup.
// It keeps nothing: no hooks, no storage, no console. A payload that is not
// a non-empty string (or an amount that is not a whole number of baht)
// renders nothing.
//
// The .wt-qr rule of waiter.css is checked in tests/unit/waiter-qr-css.test.ts
// (vitest does not load CSS text here).
//
// renderToString gives the exact markup the browser gets. It runs no
// effects, so "keeps nothing" is checked twice: spies during the render, and
// the component's own source has no hook, storage, history or console.
//
// The decode tests are the proof that the picture scans: the <rect>s are read
// back from the markup, painted into a bitmap and decoded with jsQR (an
// independent decoder, devDependency 1.4.0, Apache-2.0). The result must be
// the payload, character for character.
//
// Recipients: ONLY the fake numbers (T3.7-T3.8).

const MOBILE: PromptPayRecipient = { kind: 'mobile', value: '0000000000' }
const NATIONAL_ID: PromptPayRecipient = { kind: 'nationalId', value: '1234567890123' }
const TAX_ID: PromptPayRecipient = { kind: 'nationalId', value: '0123456789012' }
const AID = 'A000000677010111'

function payloadOf(recipient: PromptPayRecipient, amount: number): string {
  const r = promptPayPayload(recipient, amount)
  if (!r.ok) throw new Error(`test data: ${r.error}`)
  return r.payload
}

function render(payload: unknown, amount: unknown): string {
  return renderToString(createElement(PromptPayQr, { payload, amount } as unknown as Parameters<typeof PromptPayQr>[0]))
}

type Rect = { x: number; y: number; width: number; height: number; fill: string }

/** Every <rect> of the markup, with its numbers; throws on anything unexpected. */
function rectsOf(html: string): Rect[] {
  const out: Rect[] = []
  for (const m of html.matchAll(/<rect\b([^>]*?)\/?>/g)) {
    const attrs = Object.fromEntries([...m[1].matchAll(/([a-zA-Z-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]))
    const num = (k: string, d?: number) => {
      if (attrs[k] === undefined && d !== undefined) return d
      const v = Number(attrs[k])
      if (!Number.isFinite(v)) throw new Error(`rect ${k}=${attrs[k]}`)
      return v
    }
    out.push({ x: num('x', 0), y: num('y', 0), width: num('width'), height: num('height'), fill: attrs.fill ?? '' })
  }
  return out
}

function viewBoxSize(html: string): number {
  const m = /<svg\b[^>]*\bviewBox="0 0 (\d+) (\d+)"/.exec(html)
  if (!m || m[1] !== m[2]) throw new Error('no square viewBox')
  return Number(m[1])
}

/** Paints the dark <rect>s (scale px per module) on white and decodes the bitmap with jsQR. */
function decode(html: string, scale = 4): string | null {
  const n = viewBoxSize(html)
  const w = n * scale
  const px = new Uint8ClampedArray(w * w * 4).fill(255)
  for (const r of rectsOf(html)) {
    if (r.fill !== '#000') continue
    for (let y = r.y * scale; y < (r.y + r.height) * scale; y++) {
      for (let x = r.x * scale; x < (r.x + r.width) * scale; x++) {
        const i = (y * w + x) * 4
        px[i] = px[i + 1] = px[i + 2] = 0
      }
    }
  }
  return jsQR(px, w, w, { inversionAttempts: 'dontInvert' })?.data ?? null
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('PromptPayQr: the picture (13.5)', () => {
  const payload = payloadOf(MOBILE, 205)
  const html = render(payload, 205)

  it('is one <svg> made of <rect>s only: no path, image, foreignObject, script or style', () => {
    expect(html.startsWith('<svg')).toBe(true)
    expect(html.endsWith('</svg>')).toBe(true)
    const tags = [...html.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)/g)].map((m) => m[1])
    expect(new Set(tags)).toEqual(new Set(['svg', 'rect']))
    expect(tags.filter((t) => t === 'svg')).toHaveLength(1)
  })

  it('has a square viewBox the size of encode(payload, { ecc: "M", border: 4 }), 240 x 240, crispEdges', () => {
    const qr = encode(payload, { ecc: 'M', border: 4 })
    expect(viewBoxSize(html)).toBe(qr.size)
    const svg = /<svg\b([^>]*)>/.exec(html)?.[1] ?? ''
    expect(svg).toContain('width="240"')
    expect(svg).toContain('height="240"')
    expect(svg).toContain('shape-rendering="crispEdges"')
    expect(svg).toContain('class="wt-qr"')
  })

  it('is black on its own white background: the first rect is white and covers it all, the rest are black', () => {
    const rects = rectsOf(html)
    const n = viewBoxSize(html)
    expect(rects[0]).toEqual({ x: 0, y: 0, width: n, height: n, fill: '#fff' })
    expect(rects.slice(1).every((r) => r.fill === '#000')).toBe(true)
    expect(rects.length).toBeGreaterThan(50)
  })

  it('paints exactly the dark modules of encode() (one rect per horizontal run, height 1)', () => {
    const qr = encode(payload, { ecc: 'M', border: 4 })
    const n = qr.size
    const painted = Array.from({ length: n }, () => new Array<boolean>(n).fill(false))
    for (const r of rectsOf(html).slice(1)) {
      expect(r.height).toBe(1)
      for (let x = r.x; x < r.x + r.width; x++) {
        expect(painted[r.y][x]).toBe(false) // no overlap
        painted[r.y][x] = true
      }
    }
    expect(painted).toEqual(qr.data)
  })
})

describe('PromptPayQr: it scans (decoded back with jsQR)', () => {
  const cases: [string, PromptPayRecipient, number][] = [
    ['fake mobile, 1 baht', MOBILE, 1],
    ['fake mobile, 205 baht', MOBILE, 205],
    ['fake mobile, 99999 baht', MOBILE, 99999],
    ['fake 13-digit id, 1 baht', NATIONAL_ID, 1],
    ['fake 13-digit id, 205 baht', NATIONAL_ID, 205],
    ['fake 13-digit id, 99999 baht', NATIONAL_ID, 99999],
    ['fake 13-digit id with a leading zero, 205 baht', TAX_ID, 205],
  ]
  it.each(cases)('%s: the decoded text is the payload, character for character', (_label, recipient, amount) => {
    const payload = payloadOf(recipient, amount)
    expect(decode(render(payload, amount))).toBe(payload)
  })

  it('also at 1 px per module (the smallest picture still decodes)', () => {
    const payload = payloadOf(NATIONAL_ID, 99999)
    expect(decode(render(payload, 99999), 1)).toBe(payload)
  })

  it('control: a picture with one finder pattern wiped does not decode (the check can fail)', () => {
    const payload = payloadOf(MOBILE, 205)
    const html = render(payload, 205)
    // drop every dark rect in the top-left finder (modules 4..10 with border 4)
    const broken = html.replace(/<rect\b[^>]*\/?>/g, (tag) => {
      const r = rectsOf(tag)[0]
      return r.fill === '#000' && r.y >= 4 && r.y <= 10 && r.x <= 10 ? '' : tag
    })
    expect(broken).not.toBe(html)
    expect(decode(broken)).toBeNull()
  })
})

describe('PromptPayQr: nothing but the picture and its label (13.7)', () => {
  const cases: [PromptPayRecipient, number][] = [
    [MOBILE, 1],
    [NATIONAL_ID, 205],
    [TAX_ID, 99999],
  ]
  it.each(cases)('%o, %i baht: role img and exactly one aria-label', (recipient, amount) => {
    const html = render(payloadOf(recipient, amount), amount)
    const svg = /<svg\b([^>]*)>/.exec(html)?.[1] ?? ''
    expect(svg).toContain('role="img"')
    expect([...html.matchAll(/aria-label="([^"]*)"/g)].map((m) => m[1])).toEqual([`QR พร้อมเพย์ ${amount} บาท`])
  })

  it.each(cases)('%o, %i baht: no payload, no recipient, no AID anywhere in the markup', (recipient, amount) => {
    const payload = payloadOf(recipient, amount)
    const html = render(payload, amount)
    expect(html).not.toContain(payload)
    expect(html).not.toContain(recipient.value)
    expect(html).not.toContain(AID)
    if (recipient.kind === 'mobile') expect(html).not.toContain(`0066${recipient.value.slice(1)}`)
    // no long digit run at all: the only numbers are coordinates and the amount
    expect(html.match(/[0-9]{6,}/g) ?? []).toEqual([])
  })

  it.each(cases)('%o, %i baht: no title, desc, data-* or id; no text node', (recipient, amount) => {
    const html = render(payloadOf(recipient, amount), amount)
    expect(html).not.toMatch(/<title|<desc|<text|<metadata/i)
    expect(html).not.toMatch(/\sdata-[a-z-]*=/i)
    expect(html).not.toMatch(/\sid=/i)
    expect(html.replace(/<[^>]*>/g, '')).toBe('')
  })

  it('only these attributes appear: viewBox, width, height, class, role, aria-label, shape-rendering, x, y, fill', () => {
    const html = render(payloadOf(MOBILE, 205), 205)
    const names = new Set([...html.matchAll(/\s([a-zA-Z-]+)="/g)].map((m) => m[1]))
    expect([...names].sort()).toEqual(
      ['aria-label', 'class', 'fill', 'height', 'role', 'shape-rendering', 'viewBox', 'width', 'x', 'y'].sort(),
    )
  })
})

describe('PromptPayQr: keeps nothing (13.7)', () => {
  it('rendering writes no storage, no URL, no console', () => {
    const storage = () => ({ getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn(), key: vi.fn(), length: 0 })
    const local = storage()
    const session = storage()
    const history = { pushState: vi.fn(), replaceState: vi.fn() }
    const location = { assign: vi.fn(), replace: vi.fn(), href: 'http://localhost/waiter' }
    vi.stubGlobal('localStorage', local)
    vi.stubGlobal('sessionStorage', session)
    vi.stubGlobal('history', history)
    vi.stubGlobal('location', location)
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    )
    for (const [payload, amount] of [
      [payloadOf(MOBILE, 205), 205],
      ['', 205],
      [undefined, 205],
      [payloadOf(NATIONAL_ID, 1), 1.5],
    ] as const) {
      render(payload, amount)
    }
    for (const s of [local, session]) {
      expect(s.setItem).not.toHaveBeenCalled()
      expect(s.getItem).not.toHaveBeenCalled()
    }
    expect(history.pushState).not.toHaveBeenCalled()
    expect(history.replaceState).not.toHaveBeenCalled()
    expect(location.assign).not.toHaveBeenCalled()
    expect(location.replace).not.toHaveBeenCalled()
    expect(location.href).toBe('http://localhost/waiter')
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled()
  })

  it('its source has no hook, storage, history, location, console or innerHTML (effects do not run in renderToString)', () => {
    const code = componentSource.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    for (const word of [
      'useState',
      'useRef',
      'useEffect',
      'useLayoutEffect',
      'useMemo',
      'useCallback',
      'useContext',
      'localStorage',
      'sessionStorage',
      'history',
      'location',
      'console',
      'dangerouslySetInnerHTML',
      'innerHTML',
      'renderSVG',
      'fetch',
    ]) {
      expect(code, word).not.toContain(word)
    }
    expect(code).toMatch(/import \{ encode \} from 'uqr'/)
  })
})

describe('PromptPayQr: bad input renders nothing', () => {
  it.each([
    ['an empty payload', '', 205],
    ['undefined', undefined, 205],
    ['null', null, 205],
    ['a number', 205, 205],
    ['an object', { payload: 'x' }, 205],
    ['an amount with a fraction', 'x', 1.5],
    ['an amount of 0', 'x', 0],
    ['an amount that is a string', 'x', '205'],
    ['NaN', 'x', Number.NaN],
  ] as const)('%s -> nothing, no throw', (_label, payload, amount) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(render(payload, amount)).toBe('')
    expect(errors).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Import graph: the customer, login and kitchen code never reaches the QR
// code, directly or through other files (13.7). Read from the source files,
// no build: every static import / export-from / dynamic import() /
// side-effect import is followed; a relative path is resolved to its file,
// a package to its name.
// ---------------------------------------------------------------------------
// Every source file under src/, read as text by Vite (no node:fs, so this
// file typechecks with the app's settings), keyed "src/<path>". Test files
// are left out: they are not part of the app. CSS files are listed so their
// imports resolve (vitest gives their text as empty; they import nothing).
const RAW = import.meta.glob(['../**/*.ts', '../**/*.tsx', '../**/*.css', '!../**/*.test.ts', '!../**/*.test.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>
const SOURCES = new Map(Object.entries(RAW).map(([key, code]) => [normalize(`src/waiter/${key}`), code]))
const FORBIDDEN_FILES = ['src/lib/promptpay.ts', 'src/waiter/PromptPayQr.tsx']
const FORBIDDEN_PACKAGES = ['uqr']
const IMPORT = /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g

/** "src/waiter/../customer/./x.ts" -> "src/customer/x.ts" */
function normalize(path: string): string {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return out.join('/')
}

function dirOf(file: string): string {
  return file.slice(0, file.lastIndexOf('/'))
}

function filesIn(dir: string): string[] {
  return [...SOURCES.keys()].filter((f) => f.startsWith(`${dir}/`) && /\.(ts|tsx)$/.test(f)).sort()
}

function resolveImport(from: string, spec: string): { file: string } | { pkg: string } | null {
  const clean = spec.replace(/\?.*$/, '')
  if (!clean.startsWith('.')) {
    const parts = clean.split('/')
    return { pkg: clean.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0] }
  }
  const base = normalize(`${dirOf(from)}/${clean}`)
  for (const p of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (SOURCES.has(p)) return { file: p }
  }
  return null
}

/** Walks the imports from the start files; returns what was reached and the chains to forbidden targets. */
function walk(starts: string[]): { files: Set<string>; packages: Set<string>; unresolved: string[]; hits: string[] } {
  const files = new Set<string>()
  const packages = new Set<string>()
  const unresolved: string[] = []
  const hits: string[] = []
  const queue: [string, string[]][] = starts.map((s) => [s, [s]])
  while (queue.length > 0) {
    const [file, chain] = queue.shift()!
    if (files.has(file)) continue
    files.add(file)
    const code = SOURCES.get(file) ?? ''
    for (const m of code.matchAll(IMPORT)) {
      const spec = m[1] ?? m[2]
      const target = resolveImport(file, spec)
      if (target === null) {
        unresolved.push(`${file} -> ${spec}`)
      } else if ('pkg' in target) {
        packages.add(target.pkg)
        if (FORBIDDEN_PACKAGES.includes(target.pkg)) hits.push([...chain, target.pkg].join(' -> '))
      } else {
        if (FORBIDDEN_FILES.includes(target.file)) hits.push([...chain, target.file].join(' -> '))
        queue.push([target.file, [...chain, target.file]])
      }
    }
  }
  return { files, packages, unresolved, hits }
}

describe('import graph: customer, auth and kitchen never reach the QR code', () => {
  it.each(['customer', 'auth', 'kitchen'])('src/%s/** reaches neither lib/promptpay, waiter/PromptPayQr nor uqr', (dir) => {
    const starts = filesIn(`src/${dir}`)
    expect(starts.length).toBeGreaterThan(0)
    const g = walk(starts)
    expect(g.unresolved).toEqual([])
    expect(g.hits).toEqual([])
  })

  it('control: the walker does find the QR code from the component itself (it is not blind)', () => {
    const g = walk(['src/waiter/PromptPayQr.tsx'])
    expect(g.packages.has('uqr')).toBe(true)
  })

  it('control: the walker follows indirect imports (from the customer shell it reaches files of other folders)', () => {
    const g = walk(filesIn('src/customer'))
    const outside = [...g.files].filter((f) => !f.startsWith('src/customer/'))
    expect(outside.length).toBeGreaterThan(0)
    expect(g.packages.has('react')).toBe(true)
  })

  it('control: a forbidden import two steps away is found (on made-up files)', () => {
    // a -> b -> promptpay, with the same resolver
    expect(normalize('src/customer/../lib/./promptpay.ts')).toBe('src/lib/promptpay.ts')
    expect(resolveImport('src/customer/x.ts', '../lib/promptpay')).toEqual({ file: FORBIDDEN_FILES[0] })
    expect(resolveImport('src/customer/x.ts', '../waiter/PromptPayQr')).toEqual({ file: FORBIDDEN_FILES[1] })
    expect(resolveImport('src/customer/x.ts', 'uqr')).toEqual({ pkg: 'uqr' })
    expect(resolveImport('src/customer/x.ts', '@supabase/supabase-js')).toEqual({ pkg: '@supabase/supabase-js' })
    expect(resolveImport('src/customer/x.ts', './customer.css?inline')).toEqual({ file: 'src/customer/customer.css' })
  })
})
