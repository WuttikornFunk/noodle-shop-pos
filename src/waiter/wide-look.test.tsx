// The look of the wide screen: the greeting over the tables and the green
// bill card. What it does is in wide.test.tsx and tests/e2e/waiter-wide.e2e.ts.

import { renderToString } from 'react-dom/server'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseTable } from './table'
import { WAITER_TEXT as T } from './texts'
import { WaiterScreen } from './WaiterScreen'

const state = vi.hoisted(() => ({ wide: true, data: {} as Record<string, unknown> }))

vi.mock('./use-wide', () => ({ useWide: () => state.wide }))
vi.mock('../lib/supabase', () => ({ supabase: {} }))
vi.mock('../auth/auth-context', () => ({ useAuth: () => ({ userId: null }) }))
vi.mock('./use-waiter-data', () => ({
  FETCH_TIMEOUT_MS: 1,
  rpcData: () => Promise.reject(new Error('not used')),
  useWaiterData: (name: string) => ({
    screen: { kind: 'board', stale: false },
    data: state.data[name] ?? null,
    notFound: false,
    updatedAt: 0,
    reload: () => {},
    onLoad: () => () => {},
  }),
}))

const AT = '2026-12-17T05:00:00+00:00'
const item = {
  order_item_id: 5, item_name: 'ชาไทย', variant_name: 'ราคาเดียว', quantity: 2, line_total: 50, dining: 'dine_in',
  note: null, options: [], cancelled: null,
}

beforeEach(() => {
  state.wide = true
  state.data = {
    'waiter-tables': { serverNow: 0, tables: [] },
    'waiter-table': parseTable(
      {
        server_now: AT,
        table: { table_id: 2, name: 'โต๊ะ 2', kind: 'dine_in' },
        bill: { bill_id: 9, customer_label: null, opened_at: AT, total: 50, payments: [], rounds: [
          { order_id: 3, round: 1, ordered_at: AT, source: 'customer', ordered_by_name: null, kitchen_status: 'pending', items: [item] },
        ] },
      },
      2,
    ),
  }
})

const html = (path: string, route: string) =>
  renderToString(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={route} element={<WaiterScreen displayName="ต้นหอม" links={[]} onSignOut={() => {}} signingOut={false} />} />
      </Routes>
    </MemoryRouter>,
  ).replace(/<!-- -->/g, '')

describe('the greeting', () => {
  it('is over the tables of a wide screen, with the number of open bills', () => {
    const page = html('/waiter', '/waiter')
    expect(page).toContain(T.greeting('ต้นหอม'))
    expect(page).toContain(T.greetingCount(0))
  })
  it('is not on a narrow screen', () => {
    state.wide = false
    expect(html('/waiter', '/waiter')).not.toContain('wt-hello')
  })
})

describe('the bill card', () => {
  const at = () => html('/waiter/table/2', '/waiter/table/:tableId')
  it('wide: the name, the total and "เก็บเงิน" are one card before the rounds; nothing is lost', () => {
    expect(state.data['waiter-table']).not.toBeNull()
    const page = at()
    const card = page.indexOf('wt-billcard')
    const pay = page.indexOf('wt-paybar-go')
    const round = page.indexOf('data-order-id="3"')
    expect(card).toBeGreaterThan(0)
    expect(pay).toBeGreaterThan(card)
    expect(round).toBeGreaterThan(pay)
    expect(page.match(/wt-paybar-go/g)).toHaveLength(1)
    expect(page).toContain(T.total(50))
    expect(page.slice(round)).toContain(`>${T.cancel}</button>`)
    expect(page).toContain(T.orderMore)
  })
  it('narrow: the pay bar stays after the rounds, and there is no card', () => {
    state.wide = false
    const page = at()
    expect(page).not.toContain('wt-billcard')
    expect(page.indexOf('wt-paybar-go')).toBeGreaterThan(page.indexOf('data-order-id="3"'))
  })
})
