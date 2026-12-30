// The demo site's host: Cloudflare Workers static assets (wrangler.jsonc).
//
// Agreed with the owner (28 Dec 2026, D2 changed from Pages to Workers):
//   - static files only: no Worker script, no binding, no variable
//   - unknown paths (/login, /t/..., /r/...) get index.html with 200
//   - no preview URLs: old versions and branches are not open to the public
//   - no key and no account id in the file
//   - wrangler is a dev dependency with an exact version
//   - public/_headers reaches the build output, where Workers reads it
//
// What this cannot show (the headers a request really gets) is checked with
// `wrangler dev` and again after deploy: docs/deploy-demo.md, 4.1.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { scanLine } from '../../scripts/secret-scan-core.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const CONFIG_PATH = join(root, 'wrangler.jsonc')

function configText(): string {
  expect(existsSync(CONFIG_PATH), 'wrangler.jsonc must exist').toBe(true)
  return readFileSync(CONFIG_PATH, 'utf8')
}

/** Comments are allowed on lines of their own only, so this stays a real parse. */
function config(): Record<string, unknown> {
  const json = configText()
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n')
  return JSON.parse(json) as Record<string, unknown>
}

describe('wrangler.jsonc', () => {
  it('holds exactly the agreed settings: no script, binding, variable, route or account', () => {
    const { compatibility_date: date, ...rest } = config()
    expect(rest).toEqual({
      $schema: './node_modules/wrangler/config-schema.json',
      name: 'noodle-pos-demo',
      assets: { directory: './dist', not_found_handling: 'single-page-application' },
      preview_urls: false,
    })
    expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(Date.parse(date as string)).toBeLessThanOrEqual(Date.now())
  })

  it('is the only wrangler config (another file name could win over it)', () => {
    for (const name of ['wrangler.json', 'wrangler.toml']) {
      expect(existsSync(join(root, name)), name).toBe(false)
    }
  })

  it('holds no secret and no id, in comments either', () => {
    // counts only: a failure must not print the matched text
    const lines = configText().split(/\r?\n/)
    expect(lines.filter((line) => scanLine(line).some((f) => !f.allowed)).length).toBe(0)
    expect(lines.filter((line) => /[0-9a-f]{32}|sb_[a-z]+_|eyJ/i.test(line)).length).toBe(0)
  })

  it('serves the folder that vite build writes', async () => {
    const vite = await resolveConfig({ root, logLevel: 'silent' }, 'build')
    expect(config().assets).toMatchObject({ directory: `./${vite.build.outDir}` })
  })
})

describe('package.json', () => {
  it('has wrangler as a dev dependency with an exact version', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(pkg.devDependencies.wrangler).toMatch(/^\d+\.\d+\.\d+$/)
    expect(pkg.dependencies).not.toHaveProperty('wrangler')
  })
})

describe('the build output', () => {
  let outDir = ''

  beforeAll(() => {
    outDir = mkdtempSync(join(tmpdir(), 'noodle-shop-workers-'))
    const run = spawnSync(
      process.execPath,
      [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'error'],
      {
        cwd: root,
        encoding: 'utf8',
        // made-up values: nothing from a local .env
        env: {
          ...process.env,
          VITE_SUPABASE_URL: 'http://localhost:54321',
          VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_' + 'publishable_' + 'x'.repeat(24),
        },
      },
    )
    if (run.status !== 0) throw new Error(`vite build failed (exit ${run.status})`)
  }, 60_000)

  afterAll(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true })
  })

  it('has _headers next to index.html, the same as public/_headers', () => {
    expect(existsSync(join(outDir, 'index.html'))).toBe(true)
    expect(existsSync(join(outDir, '_headers'))).toBe(true)
    expect(readFileSync(join(outDir, '_headers'), 'utf8')).toBe(readFileSync(join(root, 'public', '_headers'), 'utf8'))
  })
})
