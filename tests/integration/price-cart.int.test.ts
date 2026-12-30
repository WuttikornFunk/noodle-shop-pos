// T5.3b: the customer's cart priced by price_cart, against the LOCAL
// Supabase stack. Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// The cart is built with the page's own code: loadCustomerSession (real anon
// client, a real table token read by manager1 as in customer-menu.int.test),
// the dish-page functions (dish-model.ts), the cart (cart.ts) and its
// payload builder toOrderLines. Expected money values are literals from
// SPEC.md 6.7, never computed here.
//
// One dish is switched off for a moment through a direct Postgres
// connection (SUPABASE_DB_URL, local only, as in order-payment-race) and
// switched back in afterAll.

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { addLine, toOrderLines, type CartLine } from '../../src/customer/cart.ts'
import {
  buildOrderLine,
  initialSelection,
  lineDisplay,
  selectVariant,
  setOptionQuantity,
  toggleOption,
  type Dish,
  type Selection,
} from '../../src/customer/dish-model.ts'
import { loadCustomerSession, type CustomerSession } from '../../src/customer/load-menu.ts'
import { priceCart } from '../../src/customer/price-cart.ts'
import { reasonText } from '../../src/customer/reason-text.ts'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''
const dbUrl = process.env.SUPABASE_DB_URL ?? ''

const MANAGER1 = 'noodle-shop+manager1@example.com'
const CLOSED_ITEM = 'ชาไทย'

function newClient(): SupabaseClient {
  return createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
}

function isLocal(u: string): boolean {
  const host = new URL(u).hostname
  return host === 'localhost' || host === '127.0.0.1'
}

let anon: SupabaseClient
let session: CustomerSession
let db: pg.Client
let closedItemWas: boolean | null = null

beforeAll(async () => {
  const missing = [
    ['VITE_SUPABASE_URL', url],
    ['VITE_SUPABASE_PUBLISHABLE_KEY', publishableKey],
    ['DEV_USER_PASSWORD', password],
    ['SUPABASE_DB_URL', dbUrl],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name)
  if (missing.length > 0) throw new Error(`Missing in .env: ${missing.join(', ')} (see .env.example)`)
  if (!isLocal(url) || !isLocal(dbUrl)) throw new Error('Refusing to run: Supabase URL or DB URL is not local')

  const manager = newClient()
  const login = await manager.auth.signInWithPassword({ email: MANAGER1, password })
  if (login.error) throw new Error(`manager1 sign-in failed: ${login.error.code ?? login.error.message}`)
  const tokens = await manager.rpc('manager_get_table_tokens')
  await manager.auth.signOut({ scope: 'local' })
  if (tokens.error) throw new Error(`manager_get_table_tokens failed: ${tokens.error.message}`)
  const rows = tokens.data as { token: string }[]
  if (rows.length === 0) throw new Error('no dine-in table has a token')

  anon = newClient()
  const loaded = await loadCustomerSession(anon, rows[0].token)
  if (loaded.kind !== 'ready') throw new Error(`loadCustomerSession: ${loaded.kind}`)
  session = loaded.session

  db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
})

afterAll(async () => {
  if (db) {
    if (closedItemWas !== null) {
      await db.query('update public.menu_items set is_available = $1 where name = $2', [closedItemWas, CLOSED_ITEM])
    }
    await db.end()
  }
})

function dishNamed(name: string): Dish {
  const found = [...session.dishes.values()].filter((d) => d.name === name)
  if (found.length !== 1) throw new Error(`dish "${name}" found ${found.length} times`)
  return found[0]
}

function variantId(dish: Dish, name: string): number {
  const found = dish.variants.filter((x) => x.name === name)
  if (found.length !== 1) throw new Error(`variant "${name}" of "${dish.name}" found ${found.length} times`)
  return found[0].id
}

function optionId(dish: Dish, group: string, name: string): number {
  const found = dish.groups.filter((x) => x.name === group).flatMap((x) => x.options.filter((op) => op.name === name))
  if (found.length !== 1) throw new Error(`option "${group}/${name}" of "${dish.name}" found ${found.length} times`)
  return found[0].id
}

let keyCounter = 0
function add(cart: CartLine[], dish: Dish, sel: Selection): CartLine[] {
  const line = buildOrderLine(dish, sel)
  if (line === null) throw new Error(`"${dish.name}" is not complete`)
  const next = addLine(cart, line, lineDisplay(dish, sel), `k${++keyCounter}`)
  expect(next.result).toBe('added')
  return next.cart
}

// SPEC 6.7, in this order.
function spec67Dishes(): [Dish, Selection][] {
  const chickenRice = dishNamed('ข้าวไก่ตุ๋น')
  let a = selectVariant(chickenRice, initialSelection(chickenRice), variantId(chickenRice, 'พิเศษ'))
  a = setOptionQuantity(chickenRice, a, optionId(chickenRice, 'ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม'), 2)
  a = toggleOption(chickenRice, a, optionId(chickenRice, 'ไข่', 'ไข่ดาว'))

  const kaprao = dishNamed('กะเพรา')
  let b = selectVariant(kaprao, initialSelection(kaprao), variantId(kaprao, 'ตับ'))
  b = toggleOption(kaprao, b, optionId(kaprao, 'พิเศษ', 'พิเศษ'))

  const congee = dishNamed('ข้าวต้มหมูสับ')
  const c = toggleOption(congee, initialSelection(congee), optionId(congee, 'ไข่ต้ม', 'ไข่ต้ม'))

  const rice = dishNamed('ข้าวเปล่า')
  const d = toggleOption(rice, initialSelection(rice), optionId(rice, 'ไข่ต้ม', 'ไข่ต้ม'))

  return [
    [chickenRice, a],
    [kaprao, b],
    [congee, c],
    [rice, d],
  ]
}

describe('price_cart with a cart built by the page code (anon)', () => {
  it('SPEC 6.7: 135, 70, 70, 20; total 295; can submit', async () => {
    let cart: CartLine[] = []
    for (const [dish, sel] of spec67Dishes()) cart = add(cart, dish, sel)

    const price = await priceCart(anon, toOrderLines(cart))
    expect(price.lines).toEqual([
      { index: 0, ok: true, unitPrice: 135, lineTotal: 135 },
      { index: 1, ok: true, unitPrice: 70, lineTotal: 70 },
      { index: 2, ok: true, unitPrice: 70, lineTotal: 70 },
      { index: 3, ok: true, unitPrice: 20, lineTotal: 20 },
    ])
    expect(price.total).toBe(295)
    expect(price.canSubmit).toBe(true)
  })

  it('a line switched off -> its own index gets item_unavailable ("หมดแล้ว"), the rest still priced', async () => {
    const drink = dishNamed(CLOSED_ITEM)
    const [first, ...rest] = spec67Dishes()
    let cart: CartLine[] = add([], first[0], first[1])
    cart = add(cart, drink, initialSelection(drink))
    for (const [dish, sel] of rest) cart = add(cart, dish, sel)

    const before = await db.query<{ is_available: boolean }>(
      'select is_available from public.menu_items where name = $1',
      [CLOSED_ITEM],
    )
    expect(before.rows).toHaveLength(1)
    closedItemWas = before.rows[0].is_available
    await db.query('update public.menu_items set is_available = false where name = $1', [CLOSED_ITEM])

    const price = await priceCart(anon, toOrderLines(cart))
    expect(price.lines.map((l) => [l.index, l.ok])).toEqual([
      [0, true],
      [1, false],
      [2, true],
      [3, true],
      [4, true],
    ])
    const closed = price.lines[1]
    expect(closed.ok ? null : closed.reason).toBe('item_unavailable')
    expect(reasonText(closed.ok ? null : closed.reason)).toBe('หมดแล้ว')
    expect(price.total).toBe(295)
    expect(price.canSubmit).toBe(false)
  })
})
