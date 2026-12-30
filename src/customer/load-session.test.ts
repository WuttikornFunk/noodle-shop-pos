import { describe, expect, it } from 'vitest'
import { loadCustomerSession, type MenuClient } from './load-menu'

// T5.3b: one load for every customer page (/t/:token, /item/:id, /cart):
// the table (id + name) and the menu WITH the option groups, options and
// item-group links. needs_confirm = false is asked for on every table that
// has it, as in T5.2 (a staff login on the same browser would see more).

const TOKEN = '0123456789abcdef0123456789abcdef'

type Result = { data: unknown; error: unknown }

function fakeClient(tables: Record<string, Result>, rpc: Result) {
  const calls = { tables: [] as string[], filters: [] as string[] }
  const client = {
    rpc: () => Promise.resolve(rpc),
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

describe('loadCustomerSession', () => {
  it('ready: table id + name, the menu sections and every dish with its groups', async () => {
    const { client, calls } = fakeClient(TABLES, RESOLVED)
    const result = await loadCustomerSession(client, TOKEN)
    expect(result.kind).toBe('ready')
    if (result.kind !== 'ready') return
    expect(result.session.tableId).toBe(3)
    expect(result.session.tableName).toBe('โต๊ะ 3')
    expect(result.session.sections[0].cards[0]).toMatchObject({ id: 10, price: { main: '50 บาท', badge: 'พิเศษ 60' } })
    const dish = result.session.dishes.get(10)!
    expect(dish.variants.map((x) => x.id)).toEqual([100, 101])
    expect(dish.groups).toEqual([
      { id: 8, name: 'เส้น', min: 1, max: 1, options: [expect.objectContaining({ id: 81, name: 'เส้นเล็ก' })] },
    ])
    expect(calls.tables).toEqual(
      expect.arrayContaining(['option_groups', 'options', 'menu_item_option_groups']),
    )
  })

  it('asks only for confirmed groups and options', async () => {
    const { client, calls } = fakeClient(TABLES, RESOLVED)
    await loadCustomerSession(client, TOKEN)
    expect(calls.filters).toEqual(
      expect.arrayContaining([
        'menu_items.needs_confirm=false',
        'menu_variants.needs_confirm=false',
        'option_groups.needs_confirm=false',
        'options.needs_confirm=false',
      ]),
    )
  })

  it.each(['option_groups', 'options', 'menu_item_option_groups'])('reading %s fails -> failed', async (table) => {
    const { client } = fakeClient(
      { ...TABLES, [table]: { data: null, error: { code: '', message: 'Failed to fetch' } } },
      RESOLVED,
    )
    expect(await loadCustomerSession(client, TOKEN)).toEqual({ kind: 'failed' })
  })

  it('a bad token -> invalid, nothing read', async () => {
    const { client, calls } = fakeClient(TABLES, RESOLVED)
    expect(await loadCustomerSession(client, 'nope')).toEqual({ kind: 'invalid' })
    expect(calls.tables).toEqual([])
  })

  it('the session carries no token', async () => {
    const { client } = fakeClient(TABLES, RESOLVED)
    const result = await loadCustomerSession(client, TOKEN)
    const flat = JSON.stringify(result, (_k, value: unknown) =>
      value instanceof Map ? Object.fromEntries(value) : value,
    )
    expect(flat).not.toContain(TOKEN)
  })
})
