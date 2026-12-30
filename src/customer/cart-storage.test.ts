import { describe, expect, it } from 'vitest'
import type { CartLine } from './cart'
import {
  CART_TTL_MS,
  cartStorageKey,
  clearSavedCart,
  readSavedCart,
  saveCart,
  type StorageLike,
} from './cart-storage'

// T5.3b: the cart is remembered on the phone (owner's choice 2ก):
// localStorage, one entry per table_id (never the token), forgotten 3 hours
// after the last change. Anything unreadable = an empty cart; the page never
// breaks because of storage.

const TOKEN = '0123456789abcdef0123456789abcdef'
const NOW = Date.UTC(2026, 10, 15, 5, 0, 0)

const LINE: CartLine = {
  key: 'k1',
  item_id: 1,
  variant_id: 11,
  options: [{ option_id: 101, quantity: 2 }],
  quantity: 2,
  dining: 'takeaway',
  note: 'ไม่ใส่ผัก',
  display: {
    itemName: 'ข้าวไก่ตุ๋น',
    variantName: 'พิเศษ',
    options: [{ name: 'ไก่ตุ๋นเพิ่ม', priceDelta: 30, quantity: 2 }],
  },
}

function memoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  }
}

function throwingStorage(): StorageLike {
  const fail = () => {
    throw new DOMException('denied', 'SecurityError')
  }
  return { getItem: fail, setItem: fail, removeItem: fail }
}

describe('cartStorageKey', () => {
  it('is per table_id', () => {
    expect(cartStorageKey(3)).not.toBe(cartStorageKey(4))
    expect(cartStorageKey(3)).toContain('3')
  })
})

describe('save then read', () => {
  it('gives back the same lines', () => {
    const s = memoryStorage()
    saveCart(s, 3, [LINE], NOW)
    expect(readSavedCart(s, 3, NOW + 1000)).toEqual([LINE])
  })

  it('another table does not see it', () => {
    const s = memoryStorage()
    saveCart(s, 3, [LINE], NOW)
    expect(readSavedCart(s, 4, NOW)).toEqual([])
  })

  it('never stores the token (only table_id is used)', () => {
    const s = memoryStorage()
    saveCart(s, 3, [LINE], NOW)
    for (const [k, v] of s.data) {
      expect(k).not.toContain(TOKEN)
      expect(v).not.toContain(TOKEN)
    }
  })

  it('an empty cart removes the entry', () => {
    const s = memoryStorage()
    saveCart(s, 3, [LINE], NOW)
    saveCart(s, 3, [], NOW)
    expect(s.data.size).toBe(0)
  })

  it('clearSavedCart (for T5.4, after the order is sent) forgets it', () => {
    const s = memoryStorage()
    saveCart(s, 3, [LINE], NOW)
    clearSavedCart(s, 3)
    expect(readSavedCart(s, 3, NOW)).toEqual([])
  })
})

describe('3 hours after the last change', () => {
  it('just under 3 hours -> still there', () => {
    const s = memoryStorage()
    saveCart(s, 3, [LINE], NOW)
    expect(readSavedCart(s, 3, NOW + CART_TTL_MS - 1)).toEqual([LINE])
    expect(CART_TTL_MS).toBe(3 * 60 * 60 * 1000)
  })

  it('3 hours -> empty, and the entry is removed', () => {
    const s = memoryStorage()
    saveCart(s, 3, [LINE], NOW)
    expect(readSavedCart(s, 3, NOW + CART_TTL_MS)).toEqual([])
    expect(s.data.size).toBe(0)
  })

  it('counts from the LAST change', () => {
    const s = memoryStorage()
    saveCart(s, 3, [LINE], NOW)
    saveCart(s, 3, [LINE], NOW + 2 * 60 * 60 * 1000)
    expect(readSavedCart(s, 3, NOW + CART_TTL_MS + 1000)).toEqual([LINE])
  })

  it('a time in the future (clock changed) -> treated as broken, empty', () => {
    const s = memoryStorage()
    saveCart(s, 3, [LINE], NOW + CART_TTL_MS * 10)
    expect(readSavedCart(s, 3, NOW)).toEqual([])
  })
})

describe('broken data -> an empty cart, never a crash', () => {
  const key = cartStorageKey(3)
  const good = (lines: unknown) => JSON.stringify({ v: 1, updatedAt: NOW, lines })

  it.each<[string, string]>([
    ['not JSON', '{oops'],
    ['JSON null', 'null'],
    ['an array', '[]'],
    ['wrong version', JSON.stringify({ v: 99, updatedAt: NOW, lines: [LINE] })],
    ['no time', JSON.stringify({ v: 1, lines: [LINE] })],
    ['lines not an array', good({})],
    ['a line without item_id', good([{ ...LINE, item_id: undefined }])],
    ['item_id as a string', good([{ ...LINE, item_id: '1' }])],
    ['a fractional quantity', good([{ ...LINE, quantity: 1.5 }])],
    ['quantity 0', good([{ ...LINE, quantity: 0 }])],
    ['quantity 51', good([{ ...LINE, quantity: 51 }])],
    ['an unknown dining', good([{ ...LINE, dining: 'delivery' }])],
    ['a note that is a number', good([{ ...LINE, note: 5 }])],
    ['options not an array', good([{ ...LINE, options: 'x' }])],
    ['a bad option', good([{ ...LINE, options: [{ option_id: 'x', quantity: 1 }] }])],
    ['no display copy', good([{ ...LINE, display: undefined }])],
    ['no key', good([{ ...LINE, key: 5 }])],
    ['more than 50 lines', good(Array.from({ length: 51 }, (_, i) => ({ ...LINE, key: `k${i}` })))],
  ])('%s', (_label, raw) => {
    const s = memoryStorage()
    s.data.set(key, raw)
    expect(readSavedCart(s, 3, NOW)).toEqual([])
  })

  it('a storage that throws on every call', () => {
    const s = throwingStorage()
    expect(readSavedCart(s, 3, NOW)).toEqual([])
    expect(() => saveCart(s, 3, [LINE], NOW)).not.toThrow()
    expect(() => clearSavedCart(s, 3)).not.toThrow()
  })

  it('no storage at all (null)', () => {
    expect(readSavedCart(null, 3, NOW)).toEqual([])
    expect(() => saveCart(null, 3, [LINE], NOW)).not.toThrow()
    expect(() => clearSavedCart(null, 3)).not.toThrow()
  })
})
