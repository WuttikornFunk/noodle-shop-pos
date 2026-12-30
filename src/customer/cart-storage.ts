// T5.3b: the cart is remembered on the phone (owner's choice 2ก).
//
// * localStorage, one entry per table_id. Never keyed by the token, and the
//   token is never stored (it is a secret: anyone with it can order).
// * Forgotten 3 hours after the last change.
// * Anything unreadable (bad JSON, wrong shape, storage blocked or throwing)
//   = an empty cart. Every storage call is inside try/catch: the page never
//   breaks because of storage.
// * clearSavedCart is for T5.4, after the order has been sent.

import { MAX_CART_LINES, MAX_LINE_QUANTITY, type CartLine, type LineDisplay, type OrderOption } from './cart.ts'

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export const CART_TTL_MS = 3 * 60 * 60 * 1000

const VERSION = 1

// T7.2 (Q6ก, docs/design/waiter-ui.md 9.4): whose cart this is. The
// customer's keys are unchanged; a waiter's live under their own user id
// (not a secret; no session token is stored), so a customer page on the
// same phone, another waiter, or another table never sees it.
export type StorageScope = { readonly kind: 'customer' } | { readonly kind: 'staff'; readonly userId: string }

export const CUSTOMER_SCOPE: StorageScope = { kind: 'customer' }

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A waiter's scope, or null when userId is not a lower-case uuid. */
export function staffScope(userId: string): StorageScope | null {
  return USER_ID.test(userId) ? { kind: 'staff', userId } : null
}

/**
 * The start of every key of this scope. Throws for a staff scope whose
 * user id is not a uuid (only staffScope should make one).
 */
export function scopePrefix(scope: StorageScope, customerName: string, staffName: string): string {
  if (scope.kind === 'customer') return `noodle-shop.${customerName}.v${VERSION}`
  if (!USER_ID.test(scope.userId)) throw new Error('bad storage scope')
  return `noodle-shop.staff.v${VERSION}.user.${scope.userId}.${staffName}`
}

export function cartStorageKey(tableId: number, scope: StorageScope = CUSTOMER_SCOPE): string {
  return `${scopePrefix(scope, 'cart', 'cart')}.table.${tableId}`
}

/** window.localStorage, or null when it cannot be reached (private mode, blocked). */
export function browserStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

function isWhole(x: unknown, min: number, max = Number.MAX_SAFE_INTEGER): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function isOption(x: unknown): x is OrderOption {
  return isObject(x) && isWhole(x.option_id, 1) && isWhole(x.quantity, 1)
}

function isDisplay(x: unknown): x is LineDisplay {
  return (
    isObject(x) &&
    typeof x.itemName === 'string' &&
    (x.variantName === null || typeof x.variantName === 'string') &&
    Array.isArray(x.options) &&
    x.options.every(
      (o: unknown) => isObject(o) && typeof o.name === 'string' && isWhole(o.priceDelta, 0) && isWhole(o.quantity, 1),
    )
  )
}

function isLine(x: unknown): x is CartLine {
  return (
    isObject(x) &&
    typeof x.key === 'string' &&
    x.key !== '' &&
    isWhole(x.item_id, 1) &&
    isWhole(x.variant_id, 1) &&
    Array.isArray(x.options) &&
    x.options.every(isOption) &&
    isWhole(x.quantity, 1, MAX_LINE_QUANTITY) &&
    (x.dining === 'dine_in' || x.dining === 'takeaway') &&
    (x.note === null || typeof x.note === 'string') &&
    isDisplay(x.display)
  )
}

/** The saved cart of this table, or [] when there is none / it expired / it cannot be read. */
export function readSavedCart(
  storage: StorageLike | null,
  tableId: number,
  now: number,
  scope: StorageScope = CUSTOMER_SCOPE,
): CartLine[] {
  if (!storage) return []
  try {
    const key = cartStorageKey(tableId, scope)
    const raw = storage.getItem(key)
    if (raw === null) return []
    const saved: unknown = JSON.parse(raw)
    const fresh =
      isObject(saved) &&
      saved.v === VERSION &&
      isWhole(saved.updatedAt, 0) &&
      saved.updatedAt <= now &&
      now - saved.updatedAt < CART_TTL_MS
    if (
      fresh &&
      Array.isArray(saved.lines) &&
      saved.lines.length <= MAX_CART_LINES &&
      saved.lines.every(isLine)
    ) {
      return saved.lines
    }
    storage.removeItem(key)
    return []
  } catch {
    return []
  }
}

/** Saves the cart (now = the time of this change). An empty cart removes the entry. */
export function saveCart(
  storage: StorageLike | null,
  tableId: number,
  cart: readonly CartLine[],
  now: number,
  scope: StorageScope = CUSTOMER_SCOPE,
): void {
  if (!storage) return
  try {
    if (cart.length === 0) storage.removeItem(cartStorageKey(tableId, scope))
    else storage.setItem(cartStorageKey(tableId, scope), JSON.stringify({ v: VERSION, updatedAt: now, lines: cart }))
  } catch {
    // Full or blocked: the cart still works for this visit.
  }
}

/** For T5.4: forget the cart once the order has been sent. */
export function clearSavedCart(storage: StorageLike | null, tableId: number, scope: StorageScope = CUSTOMER_SCOPE): void {
  if (!storage) return
  try {
    storage.removeItem(cartStorageKey(tableId, scope))
  } catch {
    // nothing to do
  }
}
