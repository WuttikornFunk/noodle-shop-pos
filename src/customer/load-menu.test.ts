import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyLoadError,
  isTokenFormat,
  loadCustomerMenu,
  SCREEN_TEXT,
  type MenuClient,
} from './load-menu'

// T5.2: loading /t/:token. The token is a secret (anyone with it can order
// for that table): it must never appear on screen or in the console.

const TOKEN = '0123456789abcdef0123456789abcdef'

describe('isTokenFormat (checked before any request)', () => {
  it.each([TOKEN, 'a'.repeat(64)])('accepts lower-case hex, 32-64 characters: %s', (t) => {
    expect(isTokenFormat(t)).toBe(true)
  })

  it.each([undefined, '', 'abc', TOKEN.toUpperCase(), `${TOKEN} `, 'g'.repeat(32), 'a'.repeat(65)])(
    'rejects %j',
    (t) => {
      expect(isTokenFormat(t)).toBe(false)
    },
  )
})

describe('classifyLoadError: rpc / read error -> which screen', () => {
  it('invalid_token (P0001) -> "QR นี้ใช้ไม่ได้"', () => {
    expect(classifyLoadError({ code: 'P0001', message: 'invalid_token' })).toBe('invalid')
  })

  it('invalid_token_format (22023) -> "QR นี้ใช้ไม่ได้"', () => {
    expect(classifyLoadError({ code: '22023', message: 'invalid_token_format' })).toBe('invalid')
  })

  it.each([
    [{ code: '', message: 'TypeError: Failed to fetch' }],
    [{ code: 'PGRST301', message: 'JWT expired' }],
    [{ code: 'P0001', message: 'staff_not_allowed' }],
    [{ message: 'NetworkError when attempting to fetch resource.' }],
    [new TypeError('Failed to fetch')],
    [null],
    [undefined],
  ])('anything else (%j) -> "load failed, try again"', (error) => {
    expect(classifyLoadError(error)).toBe('failed')
  })
})

describe('SCREEN_TEXT', () => {
  it('the polite message for a bad QR', () => {
    expect(SCREEN_TEXT.invalid).toBe('QR นี้ใช้ไม่ได้ กรุณาเรียกพนักงาน')
  })

  it('has a load-failed message', () => {
    expect(SCREEN_TEXT.failed.length).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// loadCustomerMenu with a fake client
// ---------------------------------------------------------------------------

type Result = { data: unknown; error: unknown }

type Calls = { rpc: unknown[][]; tables: string[]; filters: string[] }

function fakeClient(opts: {
  rpc: Result | (() => Promise<Result>)
  tables?: Record<string, Result>
}): { client: MenuClient; calls: Calls } {
  const calls: Calls = { rpc: [], tables: [], filters: [] }
  const client = {
    rpc: (...args: unknown[]) => {
      calls.rpc.push(args)
      return typeof opts.rpc === 'function' ? opts.rpc() : Promise.resolve(opts.rpc)
    },
    from: (table: string) => {
      calls.tables.push(table)
      const result = opts.tables?.[table] ?? { data: [], error: null }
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

const MENU_TABLES: Record<string, Result> = {
  menu_categories: { data: [{ id: 1, name: 'เครื่องดื่ม', sort_order: 4 }], error: null },
  menu_items: {
    data: [
      { id: 10, category_id: 1, name: 'น้ำลำไย', sort_order: 1, is_available: true, image_path: 'longan.webp' },
    ],
    error: null,
  },
  menu_variants: {
    data: [{ id: 100, item_id: 10, name: 'ราคาเดียว', price: 25, sort_order: 1, is_available: true }],
    error: null,
  },
}

const consoleSpies: ReturnType<typeof vi.spyOn>[] = []
function spyConsole() {
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    consoleSpies.push(vi.spyOn(console, method).mockImplementation(() => {}))
  }
}
function consoleOutput(): string {
  return consoleSpies.flatMap((s) => s.mock.calls.map((c: unknown[]) => JSON.stringify(c))).join('\n')
}

afterEach(() => {
  consoleSpies.splice(0).forEach((s) => s.mockRestore())
})

describe('loadCustomerMenu', () => {
  it('ready: resolves the table name, then the menu', async () => {
    const { client, calls } = fakeClient({
      rpc: { data: [{ table_id: 1, table_name: 'โต๊ะ 3' }], error: null },
      tables: MENU_TABLES,
    })
    const result = await loadCustomerMenu(client, TOKEN)
    expect(calls.rpc).toEqual([['resolve_table_token', { p_token: TOKEN }]])
    expect(result).toEqual({
      kind: 'ready',
      menu: {
        tableName: 'โต๊ะ 3',
        sections: [
          {
            id: 1,
            name: 'เครื่องดื่ม',
            cards: [
              {
                id: 10,
                name: 'น้ำลำไย',
                imageUrl: '/menu/longan.webp',
                icon: 'glass',
                soldOut: false,
                price: { main: '25 บาท', badge: null },
              },
            ],
          },
        ],
      },
    })
  })

  it('asks only for confirmed items and variants (a staff login in the same browser sees more rows)', async () => {
    const { client, calls } = fakeClient({
      rpc: { data: [{ table_id: 1, table_name: 'โต๊ะ 3' }], error: null },
      tables: MENU_TABLES,
    })
    await loadCustomerMenu(client, TOKEN)
    expect(calls.filters).toEqual(
      expect.arrayContaining(['menu_items.needs_confirm=false', 'menu_variants.needs_confirm=false']),
    )
  })

  it('a malformed token -> invalid, and nothing is sent', async () => {
    const { client, calls } = fakeClient({ rpc: { data: null, error: null } })
    expect(await loadCustomerMenu(client, 'not-a-token')).toEqual({ kind: 'invalid' })
    expect(calls.rpc).toEqual([])
    expect(calls.tables).toEqual([])
  })

  it('invalid_token from the rpc -> invalid, menu not read', async () => {
    const { client, calls } = fakeClient({
      rpc: { data: null, error: { code: 'P0001', message: 'invalid_token', details: null, hint: null } },
    })
    expect(await loadCustomerMenu(client, TOKEN)).toEqual({ kind: 'invalid' })
    expect(calls.tables).toEqual([])
  })

  it('rpc returns no row -> invalid', async () => {
    const { client } = fakeClient({ rpc: { data: [], error: null } })
    expect(await loadCustomerMenu(client, TOKEN)).toEqual({ kind: 'invalid' })
  })

  it('network error on the rpc -> failed', async () => {
    const { client } = fakeClient({ rpc: { data: null, error: { code: '', message: 'TypeError: Failed to fetch' } } })
    expect(await loadCustomerMenu(client, TOKEN)).toEqual({ kind: 'failed' })
  })

  it('the request throws -> failed', async () => {
    const { client } = fakeClient({ rpc: () => Promise.reject(new TypeError('Failed to fetch')) })
    expect(await loadCustomerMenu(client, TOKEN)).toEqual({ kind: 'failed' })
  })

  it('reading a menu table fails -> failed', async () => {
    const { client } = fakeClient({
      rpc: { data: [{ table_id: 1, table_name: 'โต๊ะ 3' }], error: null },
      tables: { ...MENU_TABLES, menu_variants: { data: null, error: { code: '', message: 'Failed to fetch' } } },
    })
    expect(await loadCustomerMenu(client, TOKEN)).toEqual({ kind: 'failed' })
  })

  it('never writes the token to the console, and no result carries it', async () => {
    spyConsole()
    const cases = [
      fakeClient({ rpc: { data: null, error: { code: 'P0001', message: `invalid_token ${TOKEN}` } } }),
      fakeClient({ rpc: () => Promise.reject(new Error(`boom ${TOKEN}`)) }),
      fakeClient({ rpc: { data: [{ table_id: 1, table_name: 'โต๊ะ 3' }], error: null }, tables: MENU_TABLES }),
    ]
    const results = await Promise.all(cases.map(({ client }) => loadCustomerMenu(client, TOKEN)))
    expect(JSON.stringify(results)).not.toContain(TOKEN)
    expect(consoleOutput()).not.toContain(TOKEN)
  })
})
