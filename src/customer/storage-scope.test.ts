import { describe, expect, it } from 'vitest'
import type { CartLine } from './cart'
import {
  CART_TTL_MS,
  cartStorageKey,
  clearSavedCart,
  CUSTOMER_SCOPE,
  readSavedCart,
  saveCart,
  staffScope,
  type StorageLike,
  type StorageScope,
} from './cart-storage'
import { clearPending, PENDING_TTL_MS, pendingStorageKey, readPending, savePending } from './pending-request'

// T7.2 part 2 (Q6ก, docs/design/waiter-ui.md 9.4): the "scope" of the cart
// and pending-request keys. The default is the customer's key, letter for
// letter; a waiter's cart lives under noodle-shop.staff.v1.user.<user_id>.

const USER_A = '6f1c2a5e-8b3d-4c7a-9e21-0d4b5a6c7e8f'
const USER_B = '0a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d'
const T0 = 1_800_000_000_000

function memoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v)
    },
    removeItem: (k) => {
      data.delete(k)
    },
  }
}

function line(key: string): CartLine {
  return {
    key,
    item_id: 1,
    variant_id: 2,
    options: [],
    quantity: 1,
    dining: 'dine_in',
    note: null,
    display: { itemName: 'ชาไทย', variantName: null, options: [] },
  }
}

function scopeOf(userId: string): StorageScope {
  const s = staffScope(userId)
  if (!s) throw new Error('expected a scope')
  return s
}

describe('keys', () => {
  it('the default and the customer scope are the customer keys, letter for letter', () => {
    expect(cartStorageKey(7)).toBe('noodle-shop.cart.v1.table.7')
    expect(cartStorageKey(7, CUSTOMER_SCOPE)).toBe('noodle-shop.cart.v1.table.7')
    expect(pendingStorageKey(7)).toBe('noodle-shop.order-request.v1.table.7')
    expect(pendingStorageKey(7, CUSTOMER_SCOPE)).toBe('noodle-shop.order-request.v1.table.7')
  })

  it('a staff scope: noodle-shop.staff.v1.user.<user_id>.cart|order-request.table.<table_id>', () => {
    const a = scopeOf(USER_A)
    expect(cartStorageKey(7, a)).toBe(`noodle-shop.staff.v1.user.${USER_A}.cart.table.7`)
    expect(pendingStorageKey(7, a)).toBe(`noodle-shop.staff.v1.user.${USER_A}.order-request.table.7`)
  })

  it('customer, user A, user B and two tables: eight different keys', () => {
    const scopes = [CUSTOMER_SCOPE, scopeOf(USER_A), scopeOf(USER_B)]
    const keys = scopes.flatMap((s) => [7, 8].flatMap((t) => [cartStorageKey(t, s), pendingStorageKey(t, s)]))
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('staffScope refuses a user_id that is not a uuid', () => {
  it.each([
    '',
    'abc',
    USER_A.toUpperCase(),
    ` ${USER_A}`,
    `${USER_A}.cart.table.1`,
    '../../noodle-shop.cart.v1',
    USER_A.replace(/-/g, ''),
    `${USER_A}0`,
  ])('%j -> null', (id) => {
    expect(staffScope(id)).toBeNull()
  })

  it('accepts a lower-case uuid', () => {
    expect(staffScope(USER_A)).not.toBeNull()
  })

  it('a hand-made scope with a bad user_id is never used as a key', () => {
    const forged = { kind: 'staff', userId: 'not-a-uuid' } as unknown as StorageScope
    expect(() => cartStorageKey(7, forged)).toThrow()
    expect(() => pendingStorageKey(7, forged)).toThrow()
    const storage = memoryStorage()
    saveCart(storage, 7, [line('a')], T0, forged)
    savePending(storage, 7, { requestId: USER_A, signature: '[x]' }, T0, forged)
    expect(storage.data.size).toBe(0)
    expect(readSavedCart(storage, 7, T0, forged)).toEqual([])
    expect(readPending(storage, 7, T0, forged)).toBeNull()
  })
})

describe('carts never mix', () => {
  it('customer and staff on the same phone and table', () => {
    const storage = memoryStorage()
    saveCart(storage, 7, [line('customer')], T0)
    saveCart(storage, 7, [line('staff')], T0, scopeOf(USER_A))
    expect(readSavedCart(storage, 7, T0).map((l) => l.key)).toEqual(['customer'])
    expect(readSavedCart(storage, 7, T0, CUSTOMER_SCOPE).map((l) => l.key)).toEqual(['customer'])
    expect(readSavedCart(storage, 7, T0, scopeOf(USER_A)).map((l) => l.key)).toEqual(['staff'])
  })

  it('two waiters on the same phone and table', () => {
    const storage = memoryStorage()
    saveCart(storage, 7, [line('a')], T0, scopeOf(USER_A))
    expect(readSavedCart(storage, 7, T0, scopeOf(USER_B))).toEqual([])
    saveCart(storage, 7, [line('b')], T0, scopeOf(USER_B))
    expect(readSavedCart(storage, 7, T0, scopeOf(USER_A)).map((l) => l.key)).toEqual(['a'])
  })

  it('one waiter, two tables', () => {
    const storage = memoryStorage()
    saveCart(storage, 7, [line('t7')], T0, scopeOf(USER_A))
    expect(readSavedCart(storage, 8, T0, scopeOf(USER_A))).toEqual([])
  })

  it('clearing / emptying one scope leaves the others', () => {
    const storage = memoryStorage()
    saveCart(storage, 7, [line('customer')], T0)
    saveCart(storage, 7, [line('a')], T0, scopeOf(USER_A))
    saveCart(storage, 7, [line('b')], T0, scopeOf(USER_B))
    clearSavedCart(storage, 7, scopeOf(USER_A))
    saveCart(storage, 7, [], T0, scopeOf(USER_B))
    expect(readSavedCart(storage, 7, T0).map((l) => l.key)).toEqual(['customer'])
    expect(readSavedCart(storage, 7, T0, scopeOf(USER_A))).toEqual([])
    expect(readSavedCart(storage, 7, T0, scopeOf(USER_B))).toEqual([])
    clearSavedCart(storage, 7)
    expect(storage.data.size).toBe(0)
  })

  it('nothing but the user id and table id goes into a staff key (no token)', () => {
    const storage = memoryStorage()
    saveCart(storage, 7, [line('a')], T0, scopeOf(USER_A))
    expect([...storage.data.keys()]).toEqual([`noodle-shop.staff.v1.user.${USER_A}.cart.table.7`])
  })
})

describe('pending requests never mix', () => {
  const P = { requestId: '11111111-2222-4333-8444-555555555555', signature: '[1]' }
  const Q = { requestId: '99999999-8888-4777-8666-555555555555', signature: '[2]' }

  it('customer / user A / user B keep their own', () => {
    const storage = memoryStorage()
    savePending(storage, 7, P, T0)
    savePending(storage, 7, Q, T0, scopeOf(USER_A))
    expect(readPending(storage, 7, T0)).toEqual(P)
    expect(readPending(storage, 7, T0, scopeOf(USER_A))).toEqual(Q)
    expect(readPending(storage, 7, T0, scopeOf(USER_B))).toBeNull()
    clearPending(storage, 7, scopeOf(USER_A))
    expect(readPending(storage, 7, T0)).toEqual(P)
    expect(readPending(storage, 7, T0, scopeOf(USER_A))).toBeNull()
  })
})

describe('3 hours, as for the customer', () => {
  it('the TTLs are unchanged', () => {
    expect(CART_TTL_MS).toBe(3 * 60 * 60 * 1000)
    expect(PENDING_TTL_MS).toBe(3 * 60 * 60 * 1000)
  })

  it('a staff cart: just under 3 hours is there; 3 hours is gone and removed', () => {
    const storage = memoryStorage()
    const a = scopeOf(USER_A)
    saveCart(storage, 7, [line('a')], T0, a)
    expect(readSavedCart(storage, 7, T0 + CART_TTL_MS - 1, a)).toHaveLength(1)
    expect(readSavedCart(storage, 7, T0 + CART_TTL_MS, a)).toEqual([])
    expect(storage.data.size).toBe(0)
  })

  it('a staff pending request: same 3 hours', () => {
    const storage = memoryStorage()
    const a = scopeOf(USER_A)
    const P = { requestId: '11111111-2222-4333-8444-555555555555', signature: '[1]' }
    savePending(storage, 7, P, T0, a)
    expect(readPending(storage, 7, T0 + PENDING_TTL_MS - 1, a)).toEqual(P)
    expect(readPending(storage, 7, T0 + PENDING_TTL_MS, a)).toBeNull()
    expect(storage.data.size).toBe(0)
  })
})
