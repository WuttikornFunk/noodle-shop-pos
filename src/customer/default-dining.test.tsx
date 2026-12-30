import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { CUSTOMER_SCOPE } from './cart-storage'
import { useOrder, type OrderHeader, type OrderPaths, type OrderSender } from './customer-context'
import { initialSelection, type Dish } from './dish-model'
import { OrderProvider } from './OrderProvider'

// T7.3 part 2 (Q9ข, docs/design/waiter-ui.md 10.10 ข้อ 6): the default
// "ทานที่ร้าน / ห่อกลับ" of each new dish is an option of the shared order
// context. Not given = "ทานที่ร้าน", as before (the customer's pages and the
// waiter's dine-in order pages give nothing). The new-takeaway pages and
// "สั่งเพิ่ม" of a takeaway slot give "ห่อกลับ".

vi.mock('../lib/supabase', () => ({ supabase: {} }))

const DISH: Dish = {
  id: 1,
  name: 'ชาไทย',
  imageUrl: null,
  icon: 'bowl',
  available: true,
  variants: [{ id: 11, item_id: 1, name: 'ราคาเดียว', price: 25, is_available: true, sort_order: 1 }],
  groups: [],
}

describe('initialSelection: the default dining of a new dish', () => {
  it('not given -> "dine_in" (unchanged)', () => {
    expect(initialSelection(DISH).dining).toBe('dine_in')
  })

  it('given -> that one', () => {
    expect(initialSelection(DISH, 'takeaway').dining).toBe('takeaway')
    expect(initialSelection(DISH, 'dine_in').dining).toBe('dine_in')
  })

  it('only dining changes (variant, options, note, quantity as before)', () => {
    const { dining: _a, ...plain } = initialSelection(DISH)
    const { dining: _b, ...takeaway } = initialSelection(DISH, 'takeaway')
    expect(takeaway).toEqual(plain)
  })
})

const PATHS: OrderPaths = { menu: '/m', item: () => '/i', cart: '/c', afterSend: '/s', bill: null }
const SENDER: OrderSender = async () => ({ kind: 'unsure' })
const HEADER: OrderHeader = { menu: () => null, cartSeat: () => null }
const SESSION = { tableId: 1, tableName: 'โต๊ะ 1', sections: [], dishes: new Map<number, Dish>() }

function Show() {
  return <p>{`dining=${useOrder().defaultDining}`}</p>
}

function render(defaultDining?: 'dine_in' | 'takeaway'): string {
  return renderToString(
    <MemoryRouter>
      <OrderProvider
        session={SESSION}
        paths={PATHS}
        sender={SENDER}
        header={HEADER}
        storageScope={CUSTOMER_SCOPE}
        {...(defaultDining ? { defaultDining } : {})}
      >
        <Show />
      </OrderProvider>
    </MemoryRouter>,
  )
}

describe('OrderProvider: defaultDining in the shared context', () => {
  it('not given (the customer) -> "dine_in"', () => {
    expect(render()).toContain('dining=dine_in')
  })

  it('given "takeaway" (the takeaway order pages) -> "takeaway"', () => {
    expect(render('takeaway')).toContain('dining=takeaway')
  })
})
