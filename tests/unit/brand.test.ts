// Demo P1: the app wears an invented shop name, kept in src/brand.ts alone.
//
//   1. the real shop's name is nowhere in src/, index.html, public/ or the
//      web build. This file must not name it either, so it holds only a
//      sha256 of the name's distinctive part and hashes every stretch of
//      Thai text of that length. In this repository the hash is of a
//      made-up name: put in the length and hash of your own shop's name.
//   2. the brand name is written in src/brand.ts and nowhere else in the app;
//      the page <title> gets it at build time
//   3. the logo and the cartoon src/brand.ts names are the only files in
//      public/brand/ and plain drawings (no script, no outside reference);
//      the logo reaches the build
//
// Not covered: pictures and migrations.
// When the real shop goes live its own brand returns: change src/brand.ts and
// the expected values here together.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../..', import.meta.url))

const NAME = 'เส้นอ้วนข้าวอ้วน'
const SHORT_NAME = 'เส้นอ้วน'
const LOGO = '/brand/logo.svg'
const MASCOT = '/brand/mascot.svg'

const REAL_LENGTH = 11
const REAL_SHA256 = 'fe1e1b2762cb839ca946b2f1c0f62f63fdd38f199be4de4e3141d8e88d1fdee2'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** Does the text hold a stretch of Thai letters with this length and hash? */
function holds(text: string, length: number, hash: string): boolean {
  // a bundler may write Thai as \uXXXX, a page as &#NNNN;
  const plain = text
    .replace(/\\u\{?([0-9a-fA-F]{4})\}?/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
  const seen = new Set<string>()
  for (const [run] of plain.matchAll(/[\u0e00-\u0e7f]+/g)) {
    for (let i = 0; i + length <= run.length; i++) seen.add(run.slice(i, i + length))
  }
  return [...seen].some((piece) => sha256(piece) === hash)
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

const BINARY = new Set(['.webp', '.png', '.jpg', '.jpeg', '.ico', '.woff', '.woff2'])
const textFiles = (dir: string) => walk(dir).filter((f) => !BINARY.has(extname(f).toLowerCase()))
const read = (path: string) => readFileSync(path, 'utf8')
const shown = (base: string, path: string) => relative(base, path).replaceAll('\\', '/')

describe('the search for a name by its hash', () => {
  const hash = sha256('ทดสอบ')
  it.each([
    ['plain text', 'ร้านทดสอบครับ'],
    ['\\u escapes', 'x="\\u0e17\\u0e14\\u0e2a\\u0e2d\\u0e1a"'],
    ['html entities', '&#x0e17;&#3604;&#x0e2a;&#x0e2d;&#x0e1a;'],
  ])('finds it in %s', (_, text) => {
    expect(holds(text, 5, hash)).toBe(true)
  })
  it('does not find it where it is not', () => {
    expect(holds('ทดลองสอบ', 5, hash)).toBe(false)
  })
})

describe('the brand in the source', () => {
  it('the real shop name is not in src/, index.html or public/', () => {
    const files = [...textFiles(join(root, 'src')), ...textFiles(join(root, 'public')), join(root, 'index.html')]
    expect(files.filter((f) => holds(read(f), REAL_LENGTH, REAL_SHA256)).map((f) => shown(root, f))).toEqual([])
  })

  it('the brand name is written in src/brand.ts only', () => {
    const files = [...textFiles(join(root, 'src')), join(root, 'index.html'), join(root, 'vite.config.ts')]
    expect(files.filter((f) => read(f).includes(SHORT_NAME)).map((f) => shown(root, f))).toEqual(['src/brand.ts'])
  })

  it('src/brand.ts holds the name, the short name and the logo', () => {
    const path = join(root, 'src', 'brand.ts')
    const brand = existsSync(path) ? read(path) : ''
    expect(brand).toContain(`SHOP_NAME = '${NAME}'`)
    expect(brand).toContain(`SHOP_SHORT_NAME = '${SHORT_NAME}'`)
    expect(brand).toContain(`src: '${LOGO}'`)
  })

  it('public/brand/ holds the logo and the cartoon, and nothing else', () => {
    expect(walk(join(root, 'public', 'brand')).map((f) => `/${shown(join(root, 'public'), f)}`).sort()).toEqual([LOGO, MASCOT])
  })

  it('SHOP_MASCOT is the file of the cartoon, not a part of the logo', () => {
    expect(read(join(root, 'src', 'brand.ts'))).toContain(`SHOP_MASCOT = '${MASCOT}'`)
  })

  it.each([LOGO, MASCOT])('%s is a plain drawing: no script, style, text, embedded picture or outside reference', (file) => {
    const path = join(root, 'public', file)
    const svg = existsSync(path) ? read(path) : ''
    expect(svg).toMatch(/^<svg [^>]*viewBox=/)
    expect(svg).not.toMatch(/<(script|style|text|image|use|foreignObject)\b|\bon\w+=|href=|style=|url\(/i)
  })
})

describe('the brand in the web build (vite build)', () => {
  let outDir = ''

  beforeAll(() => {
    outDir = mkdtempSync(join(tmpdir(), 'noodle-shop-brand-'))
    const run = spawnSync(
      process.execPath,
      [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'error'],
      {
        cwd: root,
        encoding: 'utf8',
        // made-up values, as in build-secrets.test.ts
        env: {
          ...process.env,
          VITE_SUPABASE_URL: 'http://localhost:54321',
          VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_' + 'publishable_' + 'x'.repeat(24),
        },
      },
    )
    if (run.status !== 0) throw new Error(`vite build failed (exit ${run.status})`)
  }, 120_000)

  afterAll(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true })
  })

  it('does not hold the real shop name', () => {
    const files = textFiles(outDir)
    expect(files.some((f) => extname(f) === '.js')).toBe(true)
    expect(files.filter((f) => holds(read(f), REAL_LENGTH, REAL_SHA256)).map((f) => shown(outDir, f))).toEqual([])
  })

  it('has the brand name as the page title', () => {
    expect(/<title>(.*?)<\/title>/.exec(read(join(outDir, 'index.html')))?.[1]).toBe(NAME)
  })

  it('serves the logo', () => {
    expect(existsSync(join(outDir, LOGO))).toBe(true)
  })
})
