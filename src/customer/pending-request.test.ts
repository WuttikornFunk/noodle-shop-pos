import { describe, expect, it } from 'vitest'
import type { OrderLine } from './cart'
import type { StorageLike } from './cart-storage'
import {
  PENDING_TTL_MS,
  cartSignature,
  chooseRequestId,
  clearPending,
  newRequestId,
  pendingStorageKey,
  readPending,
  savePending,
} from './pending-request'

// T5.4b: the request id of customer_place_order (T5.4a). A retry of the
// same cart must reuse the same id (the server then answers with the order
// it already made); a different cart must never reuse it (the server would
// answer with the OLD order). The id waits in localStorage per table_id
// (never the token), 3 hours like the cart.

const NOW = Date.UTC(2026, 10, 15, 8, 0, 0)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const ID_A = '6f1c2a5e-8b3d-4c7a-9e21-0d4b5a6c7e8f'
const ID_B = '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d'
const TOKEN = '0123456789abcdef0123456789abcdef'

const NOODLE: OrderLine = {
  item_id: 1,
  variant_id: 11,
  options: [
    { option_id: 103, quantity: 1 },
    { option_id: 101, quantity: 2 },
  ],
  quantity: 2,
  dining: 'dine_in',
  note: null,
}
const TEA: OrderLine = { item_id: 9, variant_id: 91, options: [], quantity: 1, dining: 'takeaway', note: 'หวานน้อย' }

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
    throw new Error('SecurityError')
  }
  return { getItem: fail, setItem: fail, removeItem: fail }
}

describe('cartSignature', () => {
  it('the same cart gives the same signature', () => {
    expect(cartSignature([NOODLE, TEA])).toBe(cartSignature([structuredClone(NOODLE), structuredClone(TEA)]))
  })

  it('does not depend on the order of lines, of options, or of keys in an object', () => {
    const reordered: OrderLine = {
      note: null,
      dining: 'dine_in',
      quantity: 2,
      options: [
        { quantity: 2, option_id: 101 },
        { quantity: 1, option_id: 103 },
      ],
      variant_id: 11,
      item_id: 1,
    }
    expect(cartSignature([TEA, reordered])).toBe(cartSignature([NOODLE, TEA]))
  })

  it.each<[string, OrderLine]>([
    ['quantity', { ...NOODLE, quantity: 3 }],
    ['variant', { ...NOODLE, variant_id: 12 }],
    ['item', { ...NOODLE, item_id: 2 }],
    ['option quantity', { ...NOODLE, options: [{ option_id: 103, quantity: 1 }, { option_id: 101, quantity: 1 }] }],
    ['one option less', { ...NOODLE, options: [{ option_id: 101, quantity: 2 }] }],
    ['dining', { ...NOODLE, dining: 'takeaway' }],
    ['note', { ...NOODLE, note: 'ไม่ใส่ผัก' }],
  ])('a different %s gives a different signature', (_label, changed) => {
    expect(cartSignature([changed, TEA])).not.toBe(cartSignature([NOODLE, TEA]))
  })

  it('one line more or less gives a different signature', () => {
    expect(cartSignature([NOODLE])).not.toBe(cartSignature([NOODLE, TEA]))
    expect(cartSignature([NOODLE, NOODLE])).not.toBe(cartSignature([NOODLE]))
  })

  it('note null and note "" are different (the server sees them differently)', () => {
    expect(cartSignature([{ ...TEA, note: '' }])).not.toBe(cartSignature([{ ...TEA, note: null }]))
  })

  it('has no money in it (the lines carry none)', () => {
    expect(cartSignature([NOODLE, TEA])).not.toMatch(/price|total/)
  })
})

describe('newRequestId', () => {
  it('uses crypto.randomUUID when there is one', () => {
    expect(newRequestId({ randomUUID: () => ID_A })).toBe(ID_A)
  })

  it('without randomUUID (plain http on the shop network) builds a v4 uuid from getRandomValues', () => {
    let calls = 0
    const id = newRequestId({
      getRandomValues: <T extends ArrayBufferView | null>(a: T): T => {
        calls++
        const bytes = a as unknown as Uint8Array
        for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 11) & 0xff
        return a
      },
    })
    expect(calls).toBe(1)
    expect(id).toMatch(UUID)
  })

  it('gives a v4 uuid with the real crypto, and a new one each time', () => {
    const a = newRequestId()
    const b = newRequestId()
    expect(a).toMatch(UUID)
    expect(b).toMatch(UUID)
    expect(a).not.toBe(b)
  })

  it('a randomUUID that throws falls back to getRandomValues', () => {
    const id = newRequestId({
      randomUUID: () => {
        throw new Error('insecure context')
      },
      getRandomValues: <T extends ArrayBufferView | null>(a: T): T => a,
    })
    expect(id).toMatch(UUID)
  })
})

describe('pending request storage', () => {
  it('one entry per table_id, never the token', () => {
    expect(pendingStorageKey(7)).toBe('noodle-shop.order-request.v1.table.7')
    const s = memoryStorage()
    savePending(s, 7, { requestId: ID_A, signature: 'sig' }, NOW)
    expect([...s.data.keys()]).toEqual([pendingStorageKey(7)])
    expect([...s.data.values()].join()).not.toContain(TOKEN)
    expect(readPending(s, 8, NOW)).toBeNull()
  })

  it('reads back what was saved', () => {
    const s = memoryStorage()
    savePending(s, 7, { requestId: ID_A, signature: 'sig' }, NOW)
    expect(readPending(s, 7, NOW + 1000)).toEqual({ requestId: ID_A, signature: 'sig' })
  })

  it('nothing saved = null', () => {
    expect(readPending(memoryStorage(), 7, NOW)).toBeNull()
  })

  it('is forgotten 3 hours after it was saved (and removed)', () => {
    expect(PENDING_TTL_MS).toBe(3 * 60 * 60 * 1000)
    const s = memoryStorage()
    savePending(s, 7, { requestId: ID_A, signature: 'sig' }, NOW)
    expect(readPending(s, 7, NOW + PENDING_TTL_MS - 1)).not.toBeNull()
    expect(readPending(s, 7, NOW + PENDING_TTL_MS)).toBeNull()
    expect(s.data.size).toBe(0)
  })

  it('a time in the future = broken', () => {
    const s = memoryStorage()
    savePending(s, 7, { requestId: ID_A, signature: 'sig' }, NOW + 60_000)
    expect(readPending(s, 7, NOW)).toBeNull()
  })

  it.each([
    ['not JSON', '{oops'],
    ['null', 'null'],
    ['an array', '[]'],
    ['another version', JSON.stringify({ v: 2, savedAt: NOW, requestId: ID_A, signature: 's' })],
    ['no time', JSON.stringify({ v: 1, requestId: ID_A, signature: 's' })],
    ['id not a uuid', JSON.stringify({ v: 1, savedAt: NOW, requestId: 'abc', signature: 's' })],
    ['id a number', JSON.stringify({ v: 1, savedAt: NOW, requestId: 5, signature: 's' })],
    ['no signature', JSON.stringify({ v: 1, savedAt: NOW, requestId: ID_A })],
    ['empty signature', JSON.stringify({ v: 1, savedAt: NOW, requestId: ID_A, signature: '' })],
  ])('broken data (%s) = null, and it is removed', (_label, raw) => {
    const s = memoryStorage()
    s.data.set(pendingStorageKey(7), raw)
    expect(readPending(s, 7, NOW)).toBeNull()
    expect(s.data.size).toBe(0)
  })

  it('storage that throws or is missing never breaks anything', () => {
    const s = throwingStorage()
    expect(readPending(s, 7, NOW)).toBeNull()
    expect(() => savePending(s, 7, { requestId: ID_A, signature: 'sig' }, NOW)).not.toThrow()
    expect(() => clearPending(s, 7)).not.toThrow()
    expect(readPending(null, 7, NOW)).toBeNull()
    expect(() => savePending(null, 7, { requestId: ID_A, signature: 'sig' }, NOW)).not.toThrow()
    expect(() => clearPending(null, 7)).not.toThrow()
  })

  it('clearPending removes only this table', () => {
    const s = memoryStorage()
    savePending(s, 7, { requestId: ID_A, signature: 'sig' }, NOW)
    savePending(s, 8, { requestId: ID_B, signature: 'sig' }, NOW)
    clearPending(s, 7)
    expect(readPending(s, 7, NOW)).toBeNull()
    expect(readPending(s, 8, NOW)).toEqual({ requestId: ID_B, signature: 'sig' })
  })
})

describe('chooseRequestId', () => {
  const makeB = () => ID_B

  it('the same cart as the pending request = the same id', () => {
    expect(chooseRequestId({ requestId: ID_A, signature: 'sig-1' }, 'sig-1', makeB)).toEqual({
      requestId: ID_A,
      signature: 'sig-1',
      reused: true,
    })
  })

  it('a changed cart = a new id (never the old id with other lines)', () => {
    expect(chooseRequestId({ requestId: ID_A, signature: 'sig-1' }, 'sig-2', makeB)).toEqual({
      requestId: ID_B,
      signature: 'sig-2',
      reused: false,
    })
  })

  it('nothing pending (none, expired, broken storage: all read as null) = a new id', () => {
    expect(chooseRequestId(null, 'sig-1', makeB)).toEqual({ requestId: ID_B, signature: 'sig-1', reused: false })
  })

  it('end to end: same cart again after a lost answer reuses the id; after a change it does not', () => {
    const s = memoryStorage()
    const lines = [NOODLE, TEA]
    const first = chooseRequestId(readPending(s, 7, NOW), cartSignature(lines), newRequestId)
    savePending(s, 7, first, NOW)
    const again = chooseRequestId(readPending(s, 7, NOW + 5000), cartSignature([TEA, NOODLE]), newRequestId)
    expect(again.requestId).toBe(first.requestId)
    const changed = chooseRequestId(
      readPending(s, 7, NOW + 5000),
      cartSignature([{ ...NOODLE, quantity: 3 }, TEA]),
      newRequestId,
    )
    expect(changed.requestId).not.toBe(first.requestId)
    // expired: a new id
    const late = chooseRequestId(readPending(s, 7, NOW + PENDING_TTL_MS), cartSignature(lines), newRequestId)
    expect(late.requestId).not.toBe(first.requestId)
  })
})
