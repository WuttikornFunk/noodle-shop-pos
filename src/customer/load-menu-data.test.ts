import { describe, expect, it } from 'vitest'
import { loadCustomerSession, loadMenuData, type MenuClient } from './load-menu'

// T7.2 part 2 (Q5ก): the menu load without a token, shared by the customer
// pages (after resolve_table_token) and the waiter's order pages (part 3,
// which know the table from waiter_get_table instead).

const TOKEN = '0123456789abcdef0123456789abcdef'

type Result = { data: unknown; error: unknown }

function fakeClient(tables: Record<string, Result>, rpc: Result | (() => Promise<Result>)) {
  const calls = { rpc: [] as unknown[][], tables: [] as string[], filters: [] as string[] }
  const client = {
    rpc: (...args: unknown[]) => {
      calls.rpc.push(args)
      return typeof rpc === 'function' ? rpc() : Promise.resolve(rpc)
    },
    from: (table: string) => {
      calls.tables.push(table)
      const result = tables[table] ?? { data: [], error: null }
      const builder = {
        select: () => builder,
        eq: (column: string, value: unknown) => {
          calls.filters.push(`${table}.${column}=${String(value)}`)
          return builder
        },
        order: () => builder,
        then: (resolve: (r: Result) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve(result).then(resolve, reject),
      }
      return builder
    },
  }
  return { client: client as unknown as MenuClient, calls }
}

const TABLES: Record<string, Result> = {
  menu_categories: { data: [{ id: 1, name: 'ก๋วยเตี๋ยว', sort_order: 1 }], error: null },
  menu_items: {
    data: [{ id: 10, category_id: 1, name: 'ก๋วยเตี๋ยวไก่ตุ๋น', sort_order: 1, is_available: true, image_path: null }],
    error: null,
  },
  menu_variants: {
    data: [
      { id: 100, item_id: 10, name: 'ธรรมดา', price: 50, sort_order: 1, is_available: true },
      { id: 101, item_id: 10, name: 'พิเศษ', price: 60, sort_order: 2, is_available: true },
    ],
    error: null,
  },
  option_groups: { data: [{ id: 8, name: 'เส้น', min_select: 1, max_select: 1 }], error: null },
  options: {
    data: [
      {
        id: 81,
        group_id: 8,
        name: 'เส้นเล็ก',
        price_delta: 0,
        max_quantity: 1,
        is_default: false,
        sort_order: 1,
        is_available: true,
      },
    ],
    error: null,
  },
  menu_item_option_groups: { data: [{ item_id: 10, group_id: 8, sort_order: 1 }], error: null },
}

const RESOLVED = { data: [{ table_id: 3, table_name: 'โต๊ะ 3' }], error: null }

describe('loadMenuData (no token)', () => {
  it('reads the menu and never calls resolve_table_token (or any rpc)', async () => {
    const { client, calls } = fakeClient(TABLES, RESOLVED)
    const result = await loadMenuData(client)
    expect(calls.rpc).toEqual([])
    expect(result.kind).toBe('ready')
    if (result.kind !== 'ready') return
    expect(result.menu.sections.map((s) => s.name)).toEqual(['ก๋วยเตี๋ยว'])
    expect(result.menu.dishes.get(10)?.groups.map((g) => g.name)).toEqual(['เส้น'])
    expect(Object.keys(result.menu).sort()).toEqual(['dishes', 'sections'])
  })

  it('reads the same six tables with needs_confirm = false, as the customer load does', async () => {
    const { client, calls } = fakeClient(TABLES, RESOLVED)
    await loadMenuData(client)
    expect([...calls.tables].sort()).toEqual(
      ['menu_categories', 'menu_item_option_groups', 'menu_items', 'menu_variants', 'option_groups', 'options'].sort(),
    )
    expect([...calls.filters].sort()).toEqual(
      [
        'menu_items.needs_confirm=false',
        'menu_variants.needs_confirm=false',
        'option_groups.needs_confirm=false',
        'options.needs_confirm=false',
      ].sort(),
    )
  })

  it('a read error -> failed', async () => {
    const { client } = fakeClient({ ...TABLES, options: { data: null, error: { code: '42501', message: 'x' } } }, RESOLVED)
    expect(await loadMenuData(client)).toEqual({ kind: 'failed' })
  })

  it('a client that throws -> failed (never a crash)', async () => {
    const client = {
      rpc: () => Promise.reject(new Error('no')),
      from: () => {
        throw new TypeError('Failed to fetch')
      },
    } as unknown as MenuClient
    expect(await loadMenuData(client)).toEqual({ kind: 'failed' })
  })
})

describe('loadCustomerSession = resolve_table_token, then loadMenuData', () => {
  it('resolves the token once, first, then reads the menu', async () => {
    const order: string[] = []
    const { client, calls } = fakeClient(TABLES, () => {
      order.push('rpc')
      return Promise.resolve(RESOLVED)
    })
    const from = client.from.bind(client)
    ;(client as unknown as { from: (t: string) => unknown }).from = (t: string) => {
      order.push(t)
      return from(t)
    }
    const result = await loadCustomerSession(client, TOKEN)
    expect(calls.rpc).toEqual([['resolve_table_token', { p_token: TOKEN }]])
    expect(order[0]).toBe('rpc')
    expect(order).toHaveLength(7)
    expect(result.kind).toBe('ready')
    if (result.kind !== 'ready') return
    const data = await loadMenuData(fakeClient(TABLES, RESOLVED).client)
    if (data.kind !== 'ready') throw new Error('expected ready')
    expect(result.session).toEqual({ tableId: 3, tableName: 'โต๊ะ 3', sections: data.menu.sections, dishes: data.menu.dishes })
  })

  it('a refused token reads no menu', async () => {
    const { client, calls } = fakeClient(TABLES, { data: null, error: { code: 'P0001', message: 'invalid_token' } })
    expect(await loadCustomerSession(client, TOKEN)).toEqual({ kind: 'invalid' })
    expect(calls.tables).toEqual([])
  })
})
