import { describe, expect, it } from 'vitest'
import { addLine, type CartLine } from './cart'
import { buildOrderLine, initialSelection, lineDisplay, type Dish, type DishGroup } from './dish-model'
import type { VariantRow } from './menu-model'
import { canQuickAdd, quickAdd, quickLineOf, quickSet } from './quick-add'

// Owner (28 Dec 2026): "+" on the card adds at once only for a dish with one
// price and no option group at all. Every other dish opens its page.

const variant = (id: number, name: string, is_available = true): VariantRow => ({
  id,
  item_id: 1,
  name,
  price: 10,
  sort_order: id,
  is_available,
})
const GROUP: DishGroup = { id: 1, name: 'แยกน้ำแข็ง', min: 0, max: 1, options: [] }
const dish = (over: Partial<Dish> = {}): Dish => ({
  id: 1,
  name: 'น้ำเปล่าขวด',
  imageUrl: null,
  icon: 'glass',
  available: true,
  variants: [variant(11, 'ราคาเดียว')],
  groups: [],
  ...over,
})

describe('canQuickAdd', () => {
  it('one price, no group -> yes', () => {
    expect(canQuickAdd(dish())).toBe(true)
  })
  it('any group, even an optional one -> no', () => {
    expect(canQuickAdd(dish({ groups: [GROUP] }))).toBe(false)
  })
  it('two variants, even with one sold out -> no', () => {
    expect(canQuickAdd(dish({ variants: [variant(11, 'ธรรมดา'), variant(12, 'พิเศษ', false)] }))).toBe(false)
  })
  it('sold out, or not in the menu -> no', () => {
    expect(canQuickAdd(dish({ available: false }))).toBe(false)
    expect(canQuickAdd(dish({ variants: [variant(11, 'ราคาเดียว', false)] }))).toBe(false)
    expect(canQuickAdd(undefined)).toBe(false)
  })
})

describe('quickAdd / quickSet: the same line as the dish page makes', () => {
  it('adds the line of the untouched dish page, then raises it', () => {
    const sel = initialSelection(dish(), 'takeaway')
    const byPage = addLine([], buildOrderLine(dish(), sel)!, lineDisplay(dish(), sel), 'k')
    const once = quickAdd([], dish(), 'takeaway', 'k')
    expect(once).toEqual(byPage)
    const twice = quickAdd(once.cart, dish(), 'takeaway', 'other')
    expect(twice.cart).toHaveLength(1)
    expect(twice.cart[0]).toMatchObject({ key: 'k', quantity: 2, dining: 'takeaway' })
  })

  it('finds its own line only: not one with a note or the other dining', () => {
    const { cart } = quickAdd([], dish(), 'dine_in', 'k')
    expect(quickLineOf(cart, dish(), 'dine_in')?.key).toBe('k')
    expect(quickLineOf(cart, dish(), 'takeaway')).toBeUndefined()
    expect(quickLineOf([{ ...cart[0], note: 'เย็นๆ' }], dish(), 'dine_in')).toBeUndefined()
  })

  it('0 removes the line, and leaves the others', () => {
    const other: CartLine = { ...quickAdd([], dish({ id: 2 }), 'dine_in', 'b').cart[0] }
    const { cart } = quickAdd([other], dish(), 'dine_in', 'k')
    expect(quickSet(cart, 'k', 3).find((l) => l.key === 'k')?.quantity).toBe(3)
    expect(quickSet(cart, 'k', 0)).toEqual([other])
  })
})
