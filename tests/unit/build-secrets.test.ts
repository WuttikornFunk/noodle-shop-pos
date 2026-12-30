// T9.2 part B3: what the production build must NOT carry, and which VITE_*
// variables the code may read.
//
//   1. the web build (vite build, into a throw-away folder, with made-up
//      values for the two allowed VITE_* variables) holds no secret key, no
//      service_role key, no server-side variable name, no PromptPay number but
//      the three fake ones, and no source map
//   2. src/ (and index.html) refer to no VITE_* variable except the ones the
//      owner agreed: VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY. A new
//      variable fails the test until the owner agrees to it and it is added to
//      ALLOWED_VITE below, because every VITE_* value is copied into the
//      browser bundle.
//
// A failure names the file and the rule, never the text it matched.
// Every forbidden thing used to prove the rules work is made up while the test
// runs (parts joined in code), so this file holds none of it as a literal.

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { scanLine } from '../../scripts/secret-scan-core.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))

/** The VITE_* variables the owner agreed. Every value is copied into the bundle. */
const ALLOWED_VITE = ['VITE_SUPABASE_URL', 'VITE_SUPABASE_PUBLISHABLE_KEY']
/** import.meta.env fields Vite itself provides (no value of ours). */
const VITE_BUILTIN = ['MODE', 'DEV', 'PROD', 'SSR', 'BASE_URL']

// ---------------------------------------------------------------------------
// The rules, on text
// ---------------------------------------------------------------------------

const SECRET_PREFIX = 'sb_' + 'secret_'
const FORBIDDEN_NAMES = ['SUPABASE_' + 'SECRET_KEY', 'SUPABASE_' + 'DB_URL', 'DEV_USER_' + 'PASSWORD']
const SERVICE_ROLE = 'service_' + 'role'
// supabase-js tells a secret key from a publishable one by its prefix, so the
// bare prefix sits in the library code. That one idiom is not a key; any other
// appearance is.
const LIBRARY_PREFIX_CHECK = [
  'startsWith(`' + SECRET_PREFIX + '`)',
  'startsWith("' + SECRET_PREFIX + '")',
  "startsWith('" + SECRET_PREFIX + "')",
]
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.(eyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}/g

function jwtRole(payload: string): string | undefined {
  try {
    return (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { role?: string }).role
  } catch {
    return undefined
  }
}

/** The rule names a text breaks. Never the matched text. */
function problems(text: string): string[] {
  const found = new Set<string>()
  let withoutLibraryIdiom = text
  for (const idiom of LIBRARY_PREFIX_CHECK) withoutLibraryIdiom = withoutLibraryIdiom.split(idiom).join('')
  if (withoutLibraryIdiom.includes(SECRET_PREFIX)) found.add('secret-key-prefix')
  if (text.includes(SERVICE_ROLE)) found.add('service-role')
  for (const name of FORBIDDEN_NAMES) if (text.includes(name)) found.add(`server-variable-name:${name.length}`)
  for (const m of text.matchAll(JWT)) if (jwtRole(m[1]) === SERVICE_ROLE) found.add('service-role-jwt')
  // numbers: only the three fake PromptPay numbers (and the forms of them) may appear
  if (scanLine(text).some((f) => f.kind === 'number' && !f.allowed)) found.add('number-not-on-fake-list')
  if (/sourceMappingURL=/.test(text)) found.add('source-map-comment')
  return [...found].sort()
}

// ---------------------------------------------------------------------------
// The rules prove themselves on made-up text (a rule that never fires is no rule)
// ---------------------------------------------------------------------------

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
const fakeJwt = (role: string) => `eyJ${b64({ alg: 'HS256' }).slice(3)}.${b64({ iss: 'x', role })}.${'a'.repeat(20)}`

describe('the rules', () => {
  it.each([
    [`const k = "${SECRET_PREFIX}Zq9Xw8Vu7Ts6Rp5On4Mm"`, 'secret-key-prefix'],
    [`role: "${SERVICE_ROLE}"`, 'service-role'],
    [`x=${FORBIDDEN_NAMES[0]}`, `server-variable-name:${FORBIDDEN_NAMES[0].length}`],
    [`x=${FORBIDDEN_NAMES[1]}`, `server-variable-name:${FORBIDDEN_NAMES[1].length}`],
    [`x=${FORBIDDEN_NAMES[2]}`, `server-variable-name:${FORBIDDEN_NAMES[2].length}`],
    [`token "${fakeJwt(SERVICE_ROLE)}"`, 'service-role-jwt'],
    [`n = "0${'8'.repeat(9)}"`, 'number-not-on-fake-list'],
    [`n = "${'1'.repeat(13)}"`, 'number-not-on-fake-list'],
    ['//# sourceMapping' + 'URL=x.js.map', 'source-map-comment'],
  ])('finds %#: %s', (text, rule) => {
    expect(problems(text)).toContain(rule)
  })

  it('an anon JWT is not a service_role key', () => {
    expect(problems(`token "${fakeJwt('anon')}"`)).not.toContain('service-role-jwt')
  })

  it('the library prefix check is allowed once, a key after it is not', () => {
    const idiom = 'e.startsWith(`' + SECRET_PREFIX + '`)'
    expect(problems(idiom)).toEqual([])
    expect(problems(`${idiom} ${SECRET_PREFIX}Zq9Xw8Vu7Ts6Rp5On4Mm`)).toContain('secret-key-prefix')
  })

  it('the three fake PromptPay numbers are allowed', () => {
    const fake = ['0'.repeat(10), '12345' + '67890' + '123', '0' + '123456789' + '012']
    for (const n of fake) expect(problems(`n = "${n}"`)).toEqual([])
  })

  it('does not echo what it matched', () => {
    const key = SECRET_PREFIX + 'Zq9Xw8Vu7Ts6Rp5On4Mm'
    expect(JSON.stringify(problems(`k ${key} ${'8'.repeat(13)}`))).not.toContain(key)
  })
})

// ---------------------------------------------------------------------------
// The real build
// ---------------------------------------------------------------------------

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.css', '.html', '.json', '.txt', '.svg', '.webmanifest', '.map'])

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

describe('the production build (vite build)', () => {
  let outDir = ''
  let files: string[] = []

  beforeAll(() => {
    outDir = mkdtempSync(join(tmpdir(), 'noodle-shop-b3-'))
    const run = spawnSync(
      process.execPath,
      [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'error'],
      {
        cwd: root,
        encoding: 'utf8',
        // made-up values: the test must not depend on, or copy, anything from a local .env
        env: {
          ...process.env,
          VITE_SUPABASE_URL: 'http://localhost:54321',
          VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_' + 'publishable_' + 'x'.repeat(24),
        },
      },
    )
    if (run.status !== 0) throw new Error(`vite build failed (exit ${run.status})`)
    files = walk(outDir)
  }, 120_000)

  afterAll(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true })
  })

  it('built something to look at', () => {
    expect(files.filter((f) => extname(f) === '.js').length).toBeGreaterThan(0)
    expect(files.some((f) => f.endsWith('index.html'))).toBe(true)
  })

  it('no text file of the build breaks a rule (secret key, service_role, server variable names, JWT, numbers)', () => {
    const report: string[] = []
    for (const file of files) {
      if (!TEXT_EXTENSIONS.has(extname(file).toLowerCase())) continue
      for (const rule of problems(readFileSync(file, 'utf8'))) report.push(`${relative(outDir, file)}: ${rule}`)
    }
    expect(report).toEqual([])
  })

  it('has no source map files', () => {
    expect(files.filter((f) => extname(f).toLowerCase() === '.map').map((f) => relative(outDir, f))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// VITE_* variables
// ---------------------------------------------------------------------------

function sourceFiles(): string[] {
  const out = walk(join(root, 'src')).filter((f) => ['.ts', '.tsx', '.js', '.jsx', '.css', '.html'].includes(extname(f)))
  return [...out, join(root, 'index.html')]
}

describe('VITE_* variables', () => {
  it('src/ and index.html refer only to the variables the owner agreed', () => {
    const used = new Map<string, string[]>()
    for (const file of sourceFiles()) {
      for (const m of readFileSync(file, 'utf8').matchAll(/VITE_[A-Z0-9]+(?:_[A-Z0-9]+)*/g)) {
        used.set(m[0], [...(used.get(m[0]) ?? []), relative(root, file).replaceAll('\\', '/')])
      }
    }
    const unknown = [...used.entries()].filter(([name]) => !ALLOWED_VITE.includes(name)).map(([name, where]) => `${name} in ${[...new Set(where)].join(', ')}`)
    expect(unknown).toEqual([])
  })

  it('import.meta.env is read only for the agreed variables and the ones Vite provides', () => {
    const bad: string[] = []
    for (const file of sourceFiles()) {
      for (const m of readFileSync(file, 'utf8').matchAll(/import\.meta\.env\.([A-Za-z0-9_]+)/g)) {
        if (!ALLOWED_VITE.includes(m[1]) && !VITE_BUILTIN.includes(m[1])) bad.push(`${m[1]} in ${relative(root, file).replaceAll('\\', '/')}`)
      }
    }
    expect(bad).toEqual([])
  })

  it('.env.example lists no VITE_* variable that is not agreed', () => {
    const names = [...readFileSync(join(root, '.env.example'), 'utf8').matchAll(/^\s*(VITE_[A-Z0-9_]+)\s*=/gm)].map((m) => m[1])
    expect(names.filter((n) => !ALLOWED_VITE.includes(n))).toEqual([])
  })

  it('vite.config does not widen what is exposed to the browser (no envPrefix, no define of process.env)', () => {
    const config = readFileSync(join(root, 'vite.config.ts'), 'utf8')
    expect(config).not.toMatch(/envPrefix/)
    expect(config).not.toMatch(/process\.env/)
  })
})
