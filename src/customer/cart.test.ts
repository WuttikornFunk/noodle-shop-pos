import { describe, expect, it } from 'vitest'
import {
  addLine,
  MAX_CART_LINES,
  MAX_LINE_QUANTITY,
  removeLine,
  replaceLine,
  sameOrder,
  setLineQuantity,
  toOrderLines,
  totalDishes,
  type CartLine,
  type LineDisplay,
  type OrderLine,
} from './cart'

// T5.3b: the customer's cart. Pure functions, no money: a line holds what
// was chosen (the place_order / price_cart p_lines format) plus a copy of
// the names to show. Prices always come from price_cart.

const DISPLAY: LineDisplay = { itemName: 'ก๋วยเตี๋ยวไก่ตุ๋น', variantName: 'ธรรมดา', options: [] }

function order(over: Partial<OrderLine> = {}): OrderLine {
  return {
    item_id: 1,
    variant_id: 11,
    options: [{ option_id: 101, quantity: 1 }],
    quantity: 1,
    dining: 'dine_in',
    note: null,
    ...over,
  }
}

function line(key: string, over: Partial<OrderLine> = {}): CartLine {
  return { ...order(over), key, display: DISPLAY }
}

describe('sameOrder: every field the kitchen sees must match', () => {
  it('the same dish, options in another order -> same', () => {
    const a = order({ options: [{ option_id: 1, quantity: 1 }, { option_id: 2, quantity: 2 }] })
    const b = order({ options: [{ option_id: 2, quantity: 2 }, { option_id: 1, quantity: 1 }] })
    expect(sameOrder(a, b)).toBe(true)
  })

  it.each<[string, Partial<OrderLine>]>([
    ['item', { item_id: 2 }],
    ['variant', { variant_id: 12 }],
    ['an option', { options: [{ option_id: 102, quantity: 1 }] }],
    ['an option quantity', { options: [{ option_id: 101, quantity: 2 }] }],
    ['one option more', { options: [{ option_id: 101, quantity: 1 }, { option_id: 102, quantity: 1 }] }],
    ['dining', { dining: 'takeaway' }],
    ['note', { note: 'ไม่ใส่ผัก' }],
  ])('a different %s -> not the same', (_label, over) => {
    expect(sameOrder(order(), order(over))).toBe(false)
  })

  it('the quantity of dishes does not matter', () => {
    expect(sameOrder(order({ quantity: 1 }), order({ quantity: 3 }))).toBe(true)
  })
})

describe('addLine', () => {
  it('adds a new line at the end, with its key and display copy', () => {
    const { cart, result } = addLine([line('a')], order({ item_id: 2 }), DISPLAY, 'b')
    expect(result).toBe('added')
    expect(cart.map((l) => l.key)).toEqual(['a', 'b'])
    expect(cart[1]).toMatchObject({ item_id: 2, key: 'b', display: DISPLAY })
  })

  it('stores options sorted by option_id', () => {
    const { cart } = addLine(
      [],
      order({ options: [{ option_id: 9, quantity: 1 }, { option_id: 3, quantity: 2 }] }),
      DISPLAY,
      'a',
    )
    expect(cart[0].options).toEqual([
      { option_id: 3, quantity: 2 },
      { option_id: 9, quantity: 1 },
    ])
  })

  it('the same dish again -> one line, quantities added', () => {
    const start = [line('a', { quantity: 2 })]
    const { cart, result } = addLine(start, order({ quantity: 3 }), DISPLAY, 'b')
    expect(result).toBe('merged')
    expect(cart).toHaveLength(1)
    expect(cart[0]).toMatchObject({ key: 'a', quantity: 5 })
  })

  it('merging stops at 50 and says so', () => {
    const { cart, result } = addLine([line('a', { quantity: 48 })], order({ quantity: 5 }), DISPLAY, 'b')
    expect(result).toBe('capped')
    expect(cart[0].quantity).toBe(MAX_LINE_QUANTITY)
    expect(MAX_LINE_QUANTITY).toBe(50)
  })

  it('a new line above 50 is cut to 50', () => {
    const { cart, result } = addLine([], order({ quantity: 70 }), DISPLAY, 'a')
    expect(result).toBe('capped')
    expect(cart[0].quantity).toBe(50)
  })

  it('does not change the cart it was given', () => {
    const start = [line('a', { quantity: 2 })]
    addLine(start, order({ quantity: 3 }), DISPLAY, 'b')
    expect(start[0].quantity).toBe(2)
  })

  it('a full cart (50 lines, the price_cart limit) takes no new line', () => {
    const full = Array.from({ length: MAX_CART_LINES }, (_, i) => line(`k${i}`, { item_id: 1000 + i }))
    const { cart, result } = addLine(full, order({ item_id: 1 }), DISPLAY, 'new')
    expect(result).toBe('full')
    expect(cart).toBe(full)
  })

  it('a full cart still merges a dish it already has', () => {
    const full = Array.from({ length: MAX_CART_LINES }, (_, i) => line(`k${i}`, { item_id: 1000 + i }))
    const { cart, result } = addLine(full, order({ item_id: 1000 }), DISPLAY, 'new')
    expect(result).toBe('merged')
    expect(cart[0].quantity).toBe(2)
  })
})

describe('replaceLine (edit)', () => {
  it('replaces the line in place, keeps its key and position', () => {
    const start = [line('a'), line('b', { item_id: 2 }), line('c', { item_id: 3 })]
    const newDisplay = { ...DISPLAY, variantName: 'พิเศษ' }
    const { cart, result } = replaceLine(start, 'b', order({ item_id: 2, variant_id: 22, quantity: 4 }), newDisplay)
    expect(result).toBe('replaced')
    expect(cart.map((l) => l.key)).toEqual(['a', 'b', 'c'])
    expect(cart[1]).toMatchObject({ variant_id: 22, quantity: 4, display: newDisplay })
  })

  it('an edit that makes it the same as another line merges the two (capped at 50)', () => {
    const start = [line('a', { quantity: 30 }), line('b', { item_id: 2, quantity: 30 })]
    const { cart, result } = replaceLine(start, 'b', order({ quantity: 30 }), DISPLAY)
    expect(result).toBe('capped')
    expect(cart).toHaveLength(1)
    expect(cart[0]).toMatchObject({ key: 'a', quantity: 50 })
  })

  it('an unknown key -> missing, cart unchanged', () => {
    const start = [line('a')]
    const { cart, result } = replaceLine(start, 'zzz', order(), DISPLAY)
    expect(result).toBe('missing')
    expect(cart).toBe(start)
  })
})

describe('setLineQuantity / removeLine', () => {
  it('sets the quantity, kept within 1..50', () => {
    const start = [line('a', { quantity: 2 })]
    expect(setLineQuantity(start, 'a', 7)[0].quantity).toBe(7)
    expect(setLineQuantity(start, 'a', 0)[0].quantity).toBe(1)
    expect(setLineQuantity(start, 'a', 51)[0].quantity).toBe(50)
  })

  it('removes a line by key', () => {
    const start = [line('a'), line('b', { item_id: 2 })]
    expect(removeLine(start, 'a').map((l) => l.key)).toEqual(['b'])
  })
})

describe('totalDishes (a count, not money)', () => {
  it('adds up the quantities', () => {
    expect(totalDishes([line('a', { quantity: 2 }), line('b', { item_id: 2, quantity: 3 })])).toBe(5)
    expect(totalDishes([])).toBe(0)
  })
})

describe('toOrderLines: exactly the p_lines format of place_order / price_cart', () => {
  it('keeps the six fields and nothing else (no key, no display copy)', () => {
    const lines = toOrderLines([
      line('a', { note: 'ไม่ใส่ผัก', dining: 'takeaway', quantity: 2 }),
      line('b', { item_id: 2, options: [] }),
    ])
    expect(lines).toEqual([
      {
        item_id: 1,
        variant_id: 11,
        options: [{ option_id: 101, quantity: 1 }],
        quantity: 2,
        dining: 'takeaway',
        note: 'ไม่ใส่ผัก',
      },
      { item_id: 2, variant_id: 11, options: [], quantity: 1, dining: 'dine_in', note: null },
    ])
    for (const l of lines) {
      expect(Object.keys(l).sort()).toEqual(['dining', 'item_id', 'note', 'options', 'quantity', 'variant_id'])
      for (const o of l.options) expect(Object.keys(o).sort()).toEqual(['option_id', 'quantity'])
    }
  })
})
