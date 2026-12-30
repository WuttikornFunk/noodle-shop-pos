// The demo notice after the first dish, when the dish is added with "+" on
// its card: it must not cover the menu's cart bar, at any phone width.
// Run: npm run test:e2e (local only). The demo mode is made as in
// demo-mode.e2e.ts: an own Vite server that names the local stack
// demo.localhost.

/// <reference lib="dom" />

import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import pg from 'pg'
import { DEMO_TEXT as T } from '../../src/demo/texts.ts'

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const PORT = 5182
const SITE = `http://localhost:${PORT}`

let server: ChildProcess
let db: pg.Client
let table: { id: string; token: string }

test.beforeAll(async () => {
  for (const u of [dbUrl, supabaseUrl]) {
    if (!['localhost', '127.0.0.1'].includes(new URL(u).hostname)) throw new Error('Refusing to run: Supabase is not local')
  }
  const demoUrl = new URL(supabaseUrl)
  demoUrl.hostname = 'demo.localhost'
  server = spawn(process.execPath, [join('node_modules', 'vite', 'bin', 'vite.js'), '--port', String(PORT), '--strictPort'], {
    env: { ...process.env, VITE_SUPABASE_URL: demoUrl.origin },
    stdio: 'ignore',
  })
  await expect.poll(() => fetch(SITE).then((r) => r.ok, () => false), { timeout: 30_000 }).toBe(true)
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  const made = await db.query<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9700) returning id`,
    [`โต๊ะ N${Date.now().toString(36).slice(-4)}`],
  )
  const token = await db.query<{ token: string }>('select token from public.table_tokens where table_id = $1', [made.rows[0].id])
  table = { id: made.rows[0].id, token: token.rows[0].token }
})

test.afterAll(async () => {
  server?.kill()
  if (!db) return
  if (table) await db.query('update public.tables set is_active = false where id = $1', [table.id])
  await db.end()
})

for (const width of [320, 390, 430]) {
  test(`the first-dish notice is clear of the cart bar at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 })
    await page.goto(`${SITE}/t/${table.token}`)
    await page.getByRole('searchbox', { name: 'ค้นหาเมนู' }).fill('น้ำเปล่า')
    await page.getByRole('button', { name: 'เพิ่มน้ำเปล่าขวด' }).click()
    const notice = page.locator('.demo-notice')
    await expect(notice).toContainText(T.about)
    await expect(page.locator('.cm-cartbar-total')).toHaveText('10 บาท')
    const go = page.getByRole('link', { name: 'ดูตะกร้า' })
    const [n, bar, b] = [(await notice.boundingBox())!, (await page.locator('.cm-cartbar').boundingBox())!, (await go.boundingBox())!]
    expect(n.y + n.height).toBeLessThanOrEqual(bar.y)
    const onTop = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.textContent, [b.x + b.width / 2, b.y + b.height / 2])
    expect(onTop).toBe('ดูตะกร้า')
    await go.click()
    await expect(page.locator('.cc-total')).toHaveText('10 บาท')
  })
}
