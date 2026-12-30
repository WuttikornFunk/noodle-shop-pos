// Point A guard (rule D3: the browser never computes money): the screens show the total
// the database answered, even when it is NOT the sum of the lines beside it.
// Every answer below is deliberately inconsistent (lines 120 + 25 = 145,
// total 999), so a screen that adds the lines itself goes red.
//
// Each test runs the raw rpc answer through the real parser and renders the
// real screen. The receipt (customer/receipt.test.ts) and the voided box
// (waiter/table.test.ts) already have such a test.

import type { ReactNode } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter, Route, Routes } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { parseBill } from './customer/bill'
import { BillPage } from './customer/BillPage'
import { CartPage } from './customer/CartPage'
import { CustomerTokenContext, OrderContext, type OrderContextValue } from './customer/customer-context'
import { parsePriceCart } from './customer/price-cart'
import { parsePlaceOrder, sentRows } from './customer/send-order'
import { SentPage } from './customer/SentPage'
import { parseBillDoc } from './waiter/bill'
import { parseTable } from './waiter/table'
import { parseTables } from './waiter/tables'
import { WaiterScreen } from './waiter/WaiterScreen'

/** What the mocked loaders hand to the screens (set by each test). */
const loaded = vi.hoisted(() => ({ waiter: null as unknown, bill: null as unknown }))

vi.mock('./lib/supabase', () => ({ supabase: {} }))
vi.mock('./auth/auth-context', () => ({ useAuth: () => ({ session: null, staff: null }) }))
vi.mock('./customer/use-bill', () => ({
  useBill: () => ({
    state: { phase: 'ready', answer: loaded.bill, updatedAt: 0, stale: false, refreshing: false },
    refresh: () => {},
  }),
}))
vi.mock('./waiter/use-waiter-data', () => ({
  rpcData: () => Promise.reject(new Error('not used')),
  useWaiterData: () => ({
    screen: { kind: 'board', stale: false },
    data: loaded.waiter,
    notFound: false,
    updatedAt: 0,
    reload: () => {},
    onLoad: () => () => {},
  }),
}))

const TOKEN = '0123456789abcdef0123456789abcdef'
const AT = '2026-12-17T05:00:00+00:00'
const TOTAL = 999

/** The text a person reads: no tags, no React markers. */
function textOf(node: ReactNode, path = '/', route = '*'): string {
  return renderToString(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={route} element={node} />
      </Routes>
    </MemoryRouter>,
  )
    .replace(/<!-- -->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
}

function expectAnsweredTotal(text: string, shown: string) {
  expect(text).toContain(shown)
  expect(text).not.toContain('145')
}

function order(over: Partial<OrderContextValue>): OrderContextValue {
  return {
    session: { tableName: 'โต๊ะ 2', dishes: new Map() },
    cart: [],
    cartOrderLines: [],
    updateCart: () => {},
    cartPrice: { status: 'idle' },
    repriceCart: () => {},
    refreshCartPrice: () => {},
    sent: null,
    setSent: () => {},
    announce: () => {},
    menuScroll: { current: null },
    paths: { menu: '/m', item: () => '/i', cart: '/c', afterSend: '/s', bill: '/b' },
    sender: () => Promise.reject(new Error('not used')),
    header: { cartSeat: () => null },
    storageScope: 'test',
    sendUi: null,
    defaultDining: 'dine_in',
    ...over,
  } as unknown as OrderContextValue
}

function customer(node: ReactNode, value: OrderContextValue): ReactNode {
  return (
    <CustomerTokenContext value={TOKEN}>
      <OrderContext value={value}>{node}</OrderContext>
    </CustomerTokenContext>
  )
}

function cartLine(key: string, itemName: string) {
  return {
    key,
    item_id: 1,
    variant_id: 1,
    options: [],
    quantity: 1,
    dining: 'dine_in' as const,
    note: null,
    display: { itemName, variantName: null, options: [] },
  }
}

describe('customer screens show the answered total, not a sum of the lines', () => {
  it('the cart (price_cart)', () => {
    const price = parsePriceCart(
      {
        lines: [
          { index: 0, ok: true, unit_price: 120, line_total: 120, reason: null },
          { index: 1, ok: true, unit_price: 25, line_total: 25, reason: null },
        ],
        total: TOTAL,
        can_submit: true,
      },
      2,
    )
    const value = order({
      cart: [cartLine('a', 'ข้าวไก่ตุ๋น'), cartLine('b', 'ชาไทย')],
      cartPrice: { status: 'ready', price },
    })
    const text = textOf(customer(<CartPage />, value))
    expect(text).toContain('120 บาท')
    expect(text).toContain('25 บาท')
    expectAnsweredTotal(text, '999 บาท')
  })

  it('"ส่งออเดอร์แล้ว" (customer_place_order)', () => {
    const placed = parsePlaceOrder({
      order_id: 41,
      replayed: false,
      items: [
        { item_name: 'ข้าวไก่ตุ๋น', variant_name: 'พิเศษ', quantity: 1, line_total: 120 },
        { item_name: 'ชาไทย', variant_name: 'ราคาเดียว', quantity: 1, line_total: 25 },
      ],
      order_total: TOTAL,
    })!
    const value = order({
      sent: { rows: sentRows(placed.items, []), orderTotal: placed.orderTotal, shownTotal: placed.orderTotal },
    } as Partial<OrderContextValue>)
    const text = textOf(customer(<SentPage />, value))
    expect(text).toContain('120 บาท')
    expect(text).toContain('25 บาท')
    expectAnsweredTotal(text, '999 บาท')
  })

  it('the bill (customer_get_bill)', () => {
    const dish = (item_name: string, line_total: number) => ({
      item_name,
      variant_name: 'ราคาเดียว',
      options: [],
      quantity: 1,
      dining: 'dine_in',
      note: null,
      line_total,
      cancelled: false,
    })
    loaded.bill = parseBill({
      bill: {
        opened_at: AT,
        total: TOTAL,
        rounds: [{ round: 1, ordered_at: AT, items: [dish('ข้าวไก่ตุ๋น', 120), dish('ชาไทย', 25)] }],
      },
      receipt: null,
    })
    const text = textOf(customer(<BillPage />, order({})))
    expect(text).toContain('120 บาท')
    expect(text).toContain('25 บาท')
    expectAnsweredTotal(text, '999 บาท')
  })
})

const item = (order_item_id: number, item_name: string, line_total: number) => ({
  order_item_id,
  item_name,
  variant_name: 'ราคาเดียว',
  options: [],
  quantity: 1,
  dining: 'dine_in',
  note: null,
  line_total,
  cancelled: null,
})

const ROUND = {
  round: 1,
  order_id: 31,
  ordered_at: AT,
  source: 'customer',
  ordered_by_name: null,
  kitchen_status: 'done',
  items: [item(1, 'ข้าวไก่ตุ๋น', 120), item(2, 'ชาไทย', 25)],
}

const TABLE = { table_id: 2, name: 'โต๊ะ 2', kind: 'dine_in' }

const waiterScreen = (
  <WaiterScreen displayName="เด็กเสิร์ฟ 1" links={[]} onSignOut={() => {}} signingOut={false} />
)

describe('staff screens show the answered total, not a sum of the lines', () => {
  it('the table page: the total and the pay button (waiter_get_table)', () => {
    loaded.waiter = parseTable(
      {
        server_now: AT,
        table: TABLE,
        bill: { bill_id: 10, customer_label: null, opened_at: AT, total: TOTAL, rounds: [ROUND], payments: [] },
      },
      2,
    )
    const text = textOf(waiterScreen, '/waiter/table/2', '/waiter/table/:tableId')
    expect(text).toContain('ยอดรวม 999 บาท')
    expect(text).toContain('เก็บเงิน 999 บาท')
    expect(text).not.toContain('145')
  })

  it('the bill page: the amount of the payment (waiter_get_bill)', () => {
    loaded.waiter = parseBillDoc(
      {
        server_now: AT,
        table: TABLE,
        bill: {
          bill_id: 9,
          status: 'paid',
          customer_label: null,
          opened_at: AT,
          closed_at: AT,
          total: TOTAL,
          rounds: [ROUND],
          payments: [
            {
              method: 'cash',
              amount_due: TOTAL,
              cash_received: 1000,
              change_given: 7,
              received_by_name: 'เด็กเสิร์ฟ 1',
              received_at: AT,
              voided: null,
            },
          ],
          received_by_me: true,
        },
      },
      9,
    )
    const text = textOf(waiterScreen, '/waiter/bill/9', '/waiter/bill/:billId')
    // the change is the answer's too (1000 - 999 would be 1, the answer says 7)
    expectAnsweredTotal(text, 'เงินสด 999 บาท · รับ 1000 · ทอน 7')
    expect(text).toContain('7 บาท')
  })

  // The cards carry no lines (nothing to add up per card); what could go
  // wrong is a card showing another figure than its own bill's total.
  it('the table cards: each its own answered total, no grand total (waiter_get_tables)', () => {
    const card = (table_id: number, total: number) => ({
      table_id,
      name: `โต๊ะ ${table_id}`,
      kind: 'dine_in',
      bill: {
        bill_id: table_id,
        customer_label: null,
        opened_at: AT,
        total,
        active_dishes: 2,
        cancelled_dishes: 0,
        orders: { pending: 0, cooking: 0, done: 1 },
        last_ordered_at: AT,
      },
    })
    loaded.waiter = parseTables({ server_now: AT, tables: [card(2, TOTAL), card(3, 888)] })
    const text = textOf(waiterScreen, '/waiter', '/waiter')
    expect(text).toContain('999 บาท')
    expect(text).toContain('888 บาท')
    expect(text).not.toContain('1887')
  })
})
