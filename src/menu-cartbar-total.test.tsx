// Point A guard (rule D3: the browser never computes money), the one screen
// inconsistent-totals.test.tsx does not render: the cart bar on the menu
// shows the total price_cart answered, even when it is NOT the sum of the
// lines (120 + 25 = 145, total 999).

import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { OrderContext, type OrderContextValue } from './customer/customer-context'
import { CustomerMenuScreen } from './customer/CustomerMenuPage'
import { parsePriceCart } from './customer/price-cart'

vi.mock('./lib/supabase', () => ({ supabase: {} }))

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

describe('the menu shows the answered total, not a sum of the lines', () => {
  it('the cart bar (price_cart)', () => {
    const price = parsePriceCart(
      {
        lines: [
          { index: 0, ok: true, unit_price: 120, line_total: 120, reason: null },
          { index: 1, ok: true, unit_price: 25, line_total: 25, reason: null },
        ],
        total: 999,
        can_submit: true,
      },
      2,
    )
    const value = {
      session: { tableName: 'โต๊ะ 2', sections: [] },
      cart: [cartLine('a', 'ข้าวไก่ตุ๋น'), cartLine('b', 'ชาไทย')],
      cartPrice: { status: 'ready', price },
      menuScroll: { current: null },
      paths: { menu: '/m', item: () => '/i', cart: '/c', bill: '/b' },
      header: { menu: () => null },
    } as unknown as OrderContextValue

    const text = renderToString(
      <MemoryRouter>
        <OrderContext value={value}>
          <CustomerMenuScreen />
        </OrderContext>
      </MemoryRouter>,
    )
      .replace(/<!-- -->/g, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')

    expect(text).toContain('ตะกร้า · 2 ชิ้น')
    expect(text).toContain('999 บาท')
    expect(text).not.toContain('145')
  })
})
