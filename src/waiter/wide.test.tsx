// The wide screen (docs/design/waiter-ui.md section 16), rendered with
// useWide() = true. The real browser part is tests/e2e/waiter-wide.e2e.ts.

import type { ReactNode } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CartLine } from '../customer/cart'
import { CartPage } from '../customer/CartPage'
import { OrderContext, type OrderContextValue } from '../customer/customer-context'
import { CustomerMenuScreen } from '../customer/CustomerMenuPage'
import { parsePriceCart } from '../customer/price-cart'
import { managerNav, type NavItem } from '../pages/manager-nav'
import { OrderLayout } from './OrderLayout'
import { parseTable } from './table'
import { WAITER_TEXT as T } from './texts'
import { WaiterScreen } from './WaiterScreen'

const state = vi.hoisted(() => ({ wide: true, data: {} as Record<string, unknown>, asked: [] as string[] }))

vi.mock('./use-wide', () => ({ useWide: () => state.wide }))
vi.mock('../lib/supabase', () => ({ supabase: {} }))
vi.mock('../auth/auth-context', () => ({ useAuth: () => ({ userId: null }) }))
vi.mock('./use-waiter-data', () => ({
  FETCH_TIMEOUT_MS: 1,
  rpcData: () => Promise.reject(new Error('not used')),
  useWaiterData: (name: string, key: string) => {
    state.asked.push(`${name} ${key}`)
    return {
      screen: { kind: 'board', stale: false },
      data: state.data[name] ?? null,
      notFound: false,
      updatedAt: 0,
      reload: () => {},
      onLoad: () => () => {},
    }
  },
}))

const AT = '2026-12-17T05:00:00+00:00'
const SENT = 999
const UNSENT = 777

beforeEach(() => {
  state.wide = true
  state.asked = []
  state.data = { 'waiter-tables': { serverNow: 0, tables: [] }, 'waiter-table': tableDoc() }
})

function tableDoc() {
  const doc = parseTable(
    {
      server_now: AT,
      table: { table_id: 2, name: 'โต๊ะ 2', kind: 'dine_in' },
      bill: {
        bill_id: 9,
        customer_label: null,
        opened_at: AT,
        total: SENT,
        rounds: [],
        payments: [],
      },
    },
    2,
  )
  if (!doc) throw new Error('the table answer was not accepted')
  return doc
}

function html(node: ReactNode, path: string, route: string): string {
  return renderToString(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={route} element={node} />
      </Routes>
    </MemoryRouter>,
  ).replace(/<!-- -->/g, '')
}

const words = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const screen = (links: NavItem[]) => (
  <WaiterScreen displayName="เด็กเสิร์ฟ 1" links={links} onSignOut={() => {}} signingOut={false} />
)

const LINES: CartLine[] = [
  {
    key: 'a',
    item_id: 1,
    variant_id: 1,
    options: [],
    quantity: 3,
    dining: 'dine_in',
    note: null,
    display: { itemName: 'ชาไทย', variantName: null, options: [] },
  },
]

function order(over: Partial<OrderContextValue> = {}): OrderContextValue {
  const lines = [{ item_id: 1, variant_id: 1, options: [], quantity: 3, dining: 'dine_in' as const, note: null }]
  const price = parsePriceCart(
    { lines: [{ index: 0, ok: true, unit_price: 25, line_total: 75, reason: null }], total: UNSENT, can_submit: true },
    1,
  )
  return {
    session: { tableId: 2, tableName: 'โต๊ะ 2', sections: [], dishes: new Map() },
    cart: LINES,
    cartOrderLines: lines,
    updateCart: () => {},
    cartPrice: { status: 'ready', price },
    repriceCart: () => {},
    refreshCartPrice: () => {},
    sent: null,
    setSent: () => {},
    announce: () => {},
    menuScroll: { current: null },
    paths: { menu: '/o', item: (id) => `/o/item/${id}`, cart: '/o/cart', afterSend: '/o/sent', bill: null },
    sender: () => Promise.resolve({ kind: 'unsure' }),
    header: { menu: () => <p>HEAD</p>, cartSeat: () => null },
    storageScope: { kind: 'customer' },
    sendUi: null,
    defaultDining: 'dine_in',
    ...over,
  } as OrderContextValue
}

describe('the left part', () => {
  it('has "โต๊ะ", only the links it was given, the name and sign out', () => {
    const waiter = html(screen([]), '/waiter', '/waiter')
    expect(waiter).toContain('data-wide')
    const nav = waiter.match(/<nav[\s\S]*?<\/nav>/)?.[0] ?? ''
    expect(nav.match(/<a /g)).toHaveLength(1)
    expect(words(nav)).toContain(T.navTables)
    expect(words(nav)).toContain('เด็กเสิร์ฟ 1')
    expect(words(nav)).toContain(T.signOut)
    expect(nav).not.toMatch(/\/manager|\/kitchen/)

    const manager = html(screen(managerNav('manager')!), '/waiter', '/waiter')
    const links = manager.match(/<nav[\s\S]*?<\/nav>/)?.[0].match(/href="[^"]+"/g)
    expect(links).toEqual(['/manager', '/manager/menu', '/manager/export', '/kitchen', '/waiter'].map((to) => `href="${to}"`))
  })
})

describe('the parts for each address', () => {
  it('/waiter: the tables and "เลือกโต๊ะ", no bill asked for', () => {
    const text = words(html(screen([]), '/waiter', '/waiter'))
    expect(text).toContain(T.tablesHeading(0))
    expect(text).toContain(T.chooseTable)
    expect(state.asked).toEqual(['waiter-tables all'])
  })

  it('/waiter/table/2: the tables and the bill, each asked for once', () => {
    const text = words(html(screen([]), '/waiter/table/2', '/waiter/table/:tableId'))
    expect(text).toContain(T.tablesHeading(0))
    expect(text).toContain(T.payButton(SENT))
    expect(state.asked.toSorted()).toEqual(['waiter-table 2', 'waiter-tables all'])
  })

  it('narrow: the table page alone, as before', () => {
    state.wide = false
    const page = html(screen([]), '/waiter/table/2', '/waiter/table/:tableId')
    expect(page).not.toContain('<nav')
    expect(page).not.toContain('data-wide')
    expect(words(page)).toContain(T.back)
    expect(state.asked).toEqual(['waiter-table 2'])
  })
})

describe('ordering: "ยังไม่ส่ง" and "ส่งแล้ว"', () => {
  const layout = (wide: boolean, tableId: number | null) => {
    const value = order(wide ? { header: { ...order().header, aside: <i>CART</i> } } : {})
    return (
      <OrderContext.Provider value={value}>
        <OrderLayout wide={wide} nav={<nav>NAV</nav>} tableId={tableId}>
          <CustomerMenuScreen />
        </OrderLayout>
      </OrderContext.Provider>
    )
  }

  it('the bill part shows the total of the bill; no figure is the two added up', () => {
    const text = words(html(layout(true, 2), '/o', '/o'))
    expect(text).toContain('CART')
    expect(text).toContain(T.sentHeading)
    expect(text).toContain(T.total(SENT))
    expect(text).toContain(T.payButton(SENT))
    expect(text).not.toContain(String(SENT + UNSENT))
    expect(state.asked).toEqual(['waiter-table 2'])
  })

  it('narrow: no left part, no cart beside, and the bill is not asked for', () => {
    const text = words(html(layout(false, 2), '/o', '/o'))
    expect(text).not.toMatch(/NAV|CART/)
    expect(text).toContain('ตะกร้า · 3 ชิ้น')
    expect(state.asked).toEqual([])
  })

  it('a new takeaway has no bill part', () => {
    const text = words(html(layout(true, null), '/o', '/o'))
    expect(text).toContain('CART')
    expect(text).not.toContain(T.sentHeading)
    expect(state.asked).toEqual([])
  })
})

describe('the shared pages', () => {
  const at = (node: ReactNode, value: OrderContextValue) => (
    <OrderContext.Provider value={value}>{node}</OrderContext.Provider>
  )
  const beside = () => order({ header: { ...order().header, aside: <i>CART</i> } })

  it('with a cart beside them: no cart bar, and the cart address shows the menu', () => {
    expect(words(html(at(<CustomerMenuScreen />, order()), '/o', '/o'))).toContain('ดูตะกร้า')
    expect(words(html(at(<CustomerMenuScreen />, beside()), '/o', '/o'))).not.toContain('ดูตะกร้า')
    const cart = words(html(at(<CartPage />, beside()), '/o/cart', '/o/cart'))
    expect(cart).toContain('HEAD')
    expect(cart).not.toContain('ส่งออเดอร์')
  })

  it('no file of the customer asks who is using it', () => {
    const files = import.meta.glob<string>('../customer/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true })
    const code = Object.entries(files).filter(([name]) => !name.includes('.test.'))
    expect(code.length).toBeGreaterThan(30)
    for (const [name, text] of code) expect(text, name).not.toMatch(/isWaiter|from '\.\.\/waiter/)
  })
})

describe('texts', () => {
  it("the owner's words", () => {
    expect(T.unsentHeading).toBe('ยังไม่ส่ง')
    expect(T.sentHeading).toBe('ส่งแล้ว')
    expect(T.chooseTable).toBe('เลือกโต๊ะ')
    expect(T.unsentWarning(3)).toBe('มีรายการที่ยังไม่ส่ง 3 ชิ้น')
    expect(T.sendFirst).toBe('กลับไปส่งก่อน')
    expect(T.payOnlySent).toBe('เก็บเงินเฉพาะที่ส่งแล้ว')
  })
})
