import { describe, expect, it } from 'vitest'
import type { CartLine, OrderLine } from './cart'
import { lineName, removeForUndo, restoreRemoved } from './cart-undo'
import { UNDO_TOAST_MS } from './toast'

// Removing a cart line can be undone: the line comes back at the same place
// with every choice (options, quantity, note, dining). Only the latest
// removal can be undone (the page keeps one `removed` at a time).

function line(key: string, over: Partial<OrderLine> = {}, variantName: string | null = null): CartLine {
  return {
    key,
    item_id: 1,
    variant_id: 11,
    options: [{ option_id: 51, quantity: 1 }],
    quantity: 1,
    dining: 'dine_in',
    note: null,
    display: { itemName: `dish-${key}`, variantName, options: [] },
    ...over,
  }
}

const A = line('a', { item_id: 1 })
const B = line('b', { item_id: 2, quantity: 3, note: 'ไม่เผ็ด', dining: 'takeaway', options: [{ option_id: 61, quantity: 2 }] })
const C = line('c', { item_id: 3 })
const D = line('d', { item_id: 4 })

describe('removeForUndo / restoreRemoved', () => {
  it('removes the line and remembers it with its place', () => {
    const { cart, removed } = removeForUndo([A, B, C], 'b')
    expect(cart).toEqual([A, C])
    expect(removed).toEqual({ line: B, index: 1 })
  })

  it('undo puts it back at the same place, exactly as it was', () => {
    const { cart, removed } = removeForUndo([A, B, C], 'b')
    const back = restoreRemoved(cart, removed!)
    expect(back).toEqual([A, B, C])
    expect(back[1]).toEqual(B) // options, quantity, note, dining
  })

  it('an unknown key removes nothing and remembers nothing', () => {
    const start = [A, B]
    const { cart, removed } = removeForUndo(start, 'zzz')
    expect(cart).toBe(start)
    expect(removed).toBeNull()
  })

  it('two removals in a row: undo brings back only the latest', () => {
    const first = removeForUndo([A, B, C, D], 'b')
    const second = removeForUndo(first.cart, 'd')
    // the page keeps only `second.removed`
    expect(restoreRemoved(second.cart, second.removed!)).toEqual([A, C, D])
  })

  it('the cart got shorter meanwhile: the line goes back at the end, never past it', () => {
    const { removed } = removeForUndo([A, B, C, D], 'd')
    expect(restoreRemoved([A], removed!)).toEqual([A, D])
  })

  it('the last line removed (empty cart) comes back', () => {
    const { cart, removed } = removeForUndo([A], 'a')
    expect(cart).toEqual([])
    expect(restoreRemoved(cart, removed!)).toEqual([A])
  })

  it('the same dish was added again meanwhile: quantities join (up to 50), no second line', () => {
    const { removed } = removeForUndo([A, B], 'b')
    const again = line('b2', { item_id: 2, quantity: 49, note: 'ไม่เผ็ด', dining: 'takeaway', options: [{ option_id: 61, quantity: 2 }] })
    const back = restoreRemoved([A, again], removed!)
    expect(back).toHaveLength(2)
    expect(back[1]).toMatchObject({ key: 'b2', quantity: 50 })
  })

  it('its key is already back (undo pressed twice): nothing changes', () => {
    const { cart, removed } = removeForUndo([A, B], 'b')
    const once = restoreRemoved(cart, removed!)
    expect(restoreRemoved(once, removed!)).toBe(once)
  })

  it('a full cart (50 lines) does not take it back', () => {
    const { removed } = removeForUndo([A, B], 'b')
    const full = Array.from({ length: 50 }, (_, i) => line(`k${i}`, { item_id: 100 + i }))
    expect(restoreRemoved(full, removed!)).toBe(full)
  })
})

describe('lineName (button labels and the "ลบ…แล้ว" message)', () => {
  it('dish + variant', () => {
    expect(lineName(line('x', {}, 'หมูกรอบ').display)).toBe('dish-x หมูกรอบ')
    expect(lineName({ itemName: 'กะเพรา', variantName: 'หมูกรอบ', options: [] })).toBe('กะเพรา หมูกรอบ')
  })

  it('a one-price dish: the dish name only', () => {
    expect(lineName({ itemName: 'ชาไทย', variantName: null, options: [] })).toBe('ชาไทย')
  })
})

describe('the undo message', () => {
  it('stays about 5 seconds', () => {
    expect(UNDO_TOAST_MS).toBeGreaterThanOrEqual(4500)
    expect(UNDO_TOAST_MS).toBeLessThanOrEqual(5500)
  })
})
