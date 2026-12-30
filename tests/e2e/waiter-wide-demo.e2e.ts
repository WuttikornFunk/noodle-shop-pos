// The demo's warning before the QR, from the wide screen: on the table page
// and beside the menu, also when the screen turns narrow with it open.
// Run: npm run test:e2e (local only). The demo mode is made as in
// menu-pager-demo.e2e.ts.

/// <reference lib="dom" />

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import pg from 'pg'
import { loadEnv } from 'vite'
import { DEMO_TEXT as T } from '../../src/demo/texts.ts'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))

const dbUrl = process.env.SUPABASE_DB_URL ?? ''
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? ''
const PORT = 5183
const SITE = `http://localhost:${PORT}`
const OUT = 'out/waiter-wide-shots'

let server: ChildProcess
let db: pg.Client
let table: number

test.beforeAll(async () => {
  for (const u of [dbUrl, supabaseUrl]) {
    if (!['localhost', '127.0.0.1'].includes(new URL(u).hostname)) throw new Error('Refusing to run: Supabase is not local')
  }
  mkdirSync(OUT, { recursive: true })
  const demoUrl = new URL(supabaseUrl)
  demoUrl.hostname = 'demo.localhost'
  server = spawn(process.execPath, [join('node_modules', 'vite', 'bin', 'vite.js'), '--port', String(PORT), '--strictPort'], {
    env: { ...process.env, VITE_SUPABASE_URL: demoUrl.origin },
    stdio: 'ignore',
  })
  await expect.poll(() => fetch(SITE).then((r) => r.ok, () => false), { timeout: 30_000 }).toBe(true)
  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  // A made-up number, the same as demo-mode.e2e.ts leaves behind.
  await db.query(
    `insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000')
     on conflict (id) do update set promptpay_kind = excluded.promptpay_kind, promptpay_id = excluded.promptpay_id`,
  )
  const made = await db.query<{ id: string }>(
    `insert into public.tables (name, kind, sort_order) values ($1, 'dine_in', 9700) returning id`,
    [`โต๊ะ Q${Date.now().toString(36).slice(-4)}`],
  )
  table = Number(made.rows[0].id)
  const token = await db.query<{ token: string }>('select token from public.table_tokens where table_id = $1', [table])
  const dish = await db.query<{ item_id: string; variant_id: string }>(
    `select i.id as item_id, v.id as variant_id from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name = 'ชาไทย'`,
  )
  const lines = [{ item_id: Number(dish.rows[0].item_id), variant_id: Number(dish.rows[0].variant_id), options: [], quantity: 1, dining: 'dine_in', note: null }]
  await db.query('select public.customer_place_order($1, $2::jsonb, $3::uuid)', [token.rows[0].token, JSON.stringify(lines), randomUUID()])
})

test.afterAll(async () => {
  server?.kill()
  if (!db) return
  if (table) {
    await db.query(
      `select public.cancel_bill(b.id, 'e2e: left by waiter-wide-demo', (select id from auth.users where email = 'noodle-shop+manager1@example.com'))
         from public.bills b where b.table_id = $1 and b.status = 'open'`,
      [table],
    )
    await db.query('update public.tables set is_active = false where id = $1', [table])
  }
  await db.end()
})

for (const where of ['', '/order']) {
  test(`the warning, then the QR (/waiter/table/:id${where})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(`${SITE}/login`)
    await page.getByLabel('อีเมล').fill('noodle-shop+waiter1@example.com')
    await page.getByLabel('รหัสผ่าน').fill(process.env.DEV_USER_PASSWORD ?? '')
    await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
    await expect(page).toHaveURL(/\/waiter$/)
    await page.goto(`${SITE}/waiter/table/${table}${where}`)
    await page.locator('.wt-paybar-go').click({ timeout: 30_000 })
    await page.getByRole('button', { name: 'โอน (พร้อมเพย์)' }).click()
    await expect(page.getByRole('heading', { name: T.warnTitle })).toBeVisible()
    await expect(page.locator('.wt-qr')).toHaveCount(0)
    if (where) {
      for (const width of [1080, 1280]) {
        await page.setViewportSize({ width, height: 800 })
        await page.waitForTimeout(300)
        await page.screenshot({ path: `${OUT}/${width}-qr-warning.png` })
      }
    }
    // Still the warning after the screen turns; accepted once, it stays accepted.
    await page.setViewportSize({ width: 700, height: 800 })
    await expect(page.getByText(T.warnText)).toBeVisible()
    await expect(page.locator('.wt-qr')).toHaveCount(0)
    await page.getByRole('button', { name: T.warnAccept, exact: true }).click()
    await expect(page.locator('.wt-qr')).toBeVisible()
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect(page.locator('.wt-qr')).toBeVisible()
    await expect(page.getByText(T.warnText)).toHaveCount(0)
  })
}
