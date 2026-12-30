// T5.2 customer menu page against the LOCAL Supabase stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users
//
// A customer has no login: the page uses the Publishable key with no
// session (anon). The token is a real one, read from the database by
// manager1 through manager_get_table_tokens (as npm run qr:print does);
// no token value is written in this file, and none is printed.
//
// The loading code is the page's own (src/customer/load-menu.ts) with a real
// anon client.

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadCustomerMenu } from '../../src/customer/load-menu.ts'
import type { MenuCard } from '../../src/customer/menu-model.ts'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''

const MANAGER1 = 'noodle-shop+manager1@example.com'

function newClient(): SupabaseClient {
  return createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
}

let anon: SupabaseClient
let manager: SupabaseClient
let firstTable: { table_name: string; token: string }

beforeAll(async () => {
  const missing = [
    ['VITE_SUPABASE_URL', url],
    ['VITE_SUPABASE_PUBLISHABLE_KEY', publishableKey],
    ['DEV_USER_PASSWORD', password],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name)
  if (missing.length > 0) {
    throw new Error(`Missing in .env: ${missing.join(', ')} (see .env.example)`)
  }
  const host = new URL(url).hostname
  if (host !== 'localhost' && host !== '127.0.0.1') {
    throw new Error(`Refusing to run: VITE_SUPABASE_URL host "${host}" is not local`)
  }

  manager = newClient()
  const login = await manager.auth.signInWithPassword({ email: MANAGER1, password })
  if (login.error) throw new Error(`manager1 sign-in failed: ${login.error.code ?? login.error.message}`)
  const tokens = await manager.rpc('manager_get_table_tokens')
  if (tokens.error) throw new Error(`manager_get_table_tokens failed: ${tokens.error.message}`)
  const rows = tokens.data as { table_name: string; token: string }[]
  if (rows.length === 0) throw new Error('no dine-in table has a token')
  firstTable = rows[0]

  anon = newClient()
  const session = await anon.auth.getSession()
  if (session.data.session !== null) throw new Error('the anon client must have no session')
})

afterAll(async () => {
  await manager?.auth.signOut({ scope: 'local' })
})

describe('anon with a real table token', () => {
  it('resolve_table_token gives the table name', async () => {
    const { data, error } = await anon.rpc('resolve_table_token', { p_token: firstTable.token })
    expect(error).toBeNull()
    expect((data as { table_name: string }[])[0].table_name).toBe(firstTable.table_name)
  })

  it('reads the whole menu: 5 categories, 33 items, image_path of the 18 pictures', async () => {
    const result = await loadCustomerMenu(anon, firstTable.token)
    expect(result.kind).toBe('ready')
    if (result.kind !== 'ready') return

    expect(result.menu.tableName).toBe(firstTable.table_name)
    expect(result.menu.sections.map((s) => s.name)).toEqual([
      'ก๋วยเตี๋ยว',
      'เกาเหลา',
      'ข้าว',
      'เครื่องดื่ม',
      'อาหารตามสั่ง',
    ])
    const cards = result.menu.sections.flatMap((s) => s.cards)
    expect(cards).toHaveLength(33)

    const photos = Object.fromEntries(cards.filter((c) => c.imageUrl).map((c) => [c.name, c.imageUrl]))
    expect(photos).toEqual({
      'ก๋วยเตี๋ยวไก่ตุ๋น': '/menu/noodle-soup.webp',
      'ก๋วยเตี๋ยวไก่ตุ๋นแห้ง': '/menu/noodle-dry.webp',
      'ข้าวไก่ตุ๋น': '/menu/rice-chicken.webp',
      'กะเพรา': '/menu/kaprao.webp',
      'น้ำลำไย': '/menu/longan.webp',
      'ชาไทย': '/menu/thai-tea.webp',
      'ก๋วยเตี๋ยวไก่ฉีก': '/menu/noodle-shred.webp',
      'ก๋วยเตี๋ยวน่องไก่': '/menu/noodle-drum.webp',
      'เกาเหลาไก่ตุ๋น': '/menu/kaolao-tun.webp',
      'เกาเหลาไก่ฉีก': '/menu/kaolao-shred.webp',
      'เกาเหลาน่องไก่': '/menu/kaolao-drum.webp',
      'ข้าวเปล่า': '/menu/rice-plain.webp',
      'น้ำเปล่าขวด': '/menu/water.webp',
      'ผัดคะน้า': '/menu/kana.webp',
      'ผัดผักบุ้ง': '/menu/pakboong.webp',
      'ข้าวผัด': '/menu/fried-rice.webp',
      'ข้าวไข่เจียวหมูสับ': '/menu/omelet-rice.webp',
      'ข้าวไก่กระเทียม': '/menu/garlic-chicken.webp',
    })
  })

  it('price tags are the board prices as stored (SPEC 6)', async () => {
    const result = await loadCustomerMenu(anon, firstTable.token)
    if (result.kind !== 'ready') throw new Error(`not ready: ${result.kind}`)
    const cards: MenuCard[] = result.menu.sections.flatMap((s) => s.cards)
    const byName = new Map(cards.map((c): [string, MenuCard] => [c.name, c]))
    expect(byName.get('ก๋วยเตี๋ยวไก่ตุ๋น')?.price).toEqual({ main: '50 บาท', badge: 'พิเศษ 60' })
    expect(byName.get('เกาเหลาไก่ตุ๋น')?.price).toEqual({ main: '55 บาท', badge: 'พิเศษ 65' })
    expect(byName.get('ชาไทย')?.price).toEqual({ main: '25 บาท', badge: null })
    expect(byName.get('กะเพรา')?.price).toEqual({ main: 'เริ่ม 60 บาท', badge: null })
    expect(byName.get('ต้มยำรวมมิตร')?.price).toEqual({ main: '70 บาท', badge: null })
  })

  it('reads image_path directly from menu_items as anon', async () => {
    const { data, error } = await anon.from('menu_items').select('name, image_path').eq('name', 'กะเพรา')
    expect(error).toBeNull()
    expect(data).toEqual([{ name: 'กะเพรา', image_path: 'kaprao.webp' }])
  })
})

describe('anon with a bad token', () => {
  it('an unknown well-formed token -> invalid', async () => {
    // Same shape as a real token, but it is the real one reversed: never a
    // stored token value (and practically never another table's).
    const unknown = [...firstTable.token].reverse().join('')
    expect(await loadCustomerMenu(anon, unknown)).toEqual({ kind: 'invalid' })
  })

  it('the real token in upper case -> invalid (no normalising)', async () => {
    expect(await loadCustomerMenu(anon, firstTable.token.toUpperCase())).toEqual({ kind: 'invalid' })
  })

  it('the rpc itself answers invalid_token for an unknown token', async () => {
    const unknown = [...firstTable.token].reverse().join('')
    const { error } = await anon.rpc('resolve_table_token', { p_token: unknown })
    expect(error?.code).toBe('P0001')
    expect(error?.message).toBe('invalid_token')
  })
})
