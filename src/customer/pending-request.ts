// T5.4b: the request id sent with customer_place_order (T5.4a).
//
// The server keeps every request id: the same id again answers with the
// order it already made (replayed), so a retry after a lost answer cannot
// order twice. The same id with OTHER lines would also answer with that old
// order, so an id is only reused for exactly the same cart (its signature).
//
// * localStorage, one entry per table_id, like the cart (cart-storage.ts).
//   Never keyed by the token, and the token is never stored.
// * Forgotten 3 hours after it was saved (like the cart).
// * Anything unreadable = nothing pending (a new id). Every storage call is
//   inside try/catch: without storage the order still goes out, only the
//   guard against a double order across a page reload is lost.
// * T7.2: the key takes the same scope as the cart (StorageScope in
//   cart-storage.ts); the default is the customer's key, unchanged.

import type { OrderLine } from './cart.ts'
import { CART_TTL_MS, CUSTOMER_SCOPE, scopePrefix, type StorageLike, type StorageScope } from './cart-storage.ts'

export type PendingRequest = { requestId: string; signature: string }

export const PENDING_TTL_MS = CART_TTL_MS

const VERSION = 1
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function pendingStorageKey(tableId: number, scope: StorageScope = CUSTOMER_SCOPE): string {
  return `${scopePrefix(scope, 'order-request', 'order-request')}.table.${tableId}`
}

/**
 * The cart as sent, in one string: the six fields of every line in a fixed
 * key order, options sorted by option_id, lines sorted. Two carts with the
 * same signature place the same order.
 */
export function cartSignature(lines: readonly OrderLine[]): string {
  const canonical = lines.map((l) =>
    JSON.stringify([
      l.item_id,
      l.variant_id,
      [...l.options].sort((a, b) => a.option_id - b.option_id).map((o) => [o.option_id, o.quantity]),
      l.quantity,
      l.dining,
      l.note,
    ]),
  )
  canonical.sort()
  return `[${canonical.join(',')}]`
}

type CryptoLike = {
  randomUUID?: () => string
  getRandomValues?: (array: Uint8Array<ArrayBuffer>) => unknown
}

function browserCrypto(): CryptoLike | undefined {
  return typeof globalThis.crypto === 'object' ? globalThis.crypto : undefined
}

/**
 * A v4 uuid. crypto.randomUUID only exists on https / localhost, so a phone
 * on plain http (the shop network) gets one built from getRandomValues.
 */
export function newRequestId(c: CryptoLike | undefined = browserCrypto()): string {
  try {
    if (c?.randomUUID) return c.randomUUID()
  } catch {
    // fall through
  }
  const bytes = new Uint8Array(16)
  if (c?.getRandomValues) c.getRandomValues(bytes)
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

/** The request waiting for this table, or null (none / expired / unreadable). */
export function readPending(
  storage: StorageLike | null,
  tableId: number,
  now: number,
  scope: StorageScope = CUSTOMER_SCOPE,
): PendingRequest | null {
  if (!storage) return null
  try {
    const key = pendingStorageKey(tableId, scope)
    const raw = storage.getItem(key)
    if (raw === null) return null
    let saved: unknown = null
    try {
      saved = JSON.parse(raw)
    } catch {
      // not JSON: broken, removed below
    }
    if (
      isObject(saved) &&
      saved.v === VERSION &&
      typeof saved.savedAt === 'number' &&
      Number.isSafeInteger(saved.savedAt) &&
      saved.savedAt <= now &&
      now - saved.savedAt < PENDING_TTL_MS &&
      typeof saved.requestId === 'string' &&
      UUID.test(saved.requestId) &&
      typeof saved.signature === 'string' &&
      saved.signature !== ''
    ) {
      return { requestId: saved.requestId, signature: saved.signature }
    }
    storage.removeItem(key)
    return null
  } catch {
    return null
  }
}

export function savePending(
  storage: StorageLike | null,
  tableId: number,
  pending: PendingRequest,
  now: number,
  scope: StorageScope = CUSTOMER_SCOPE,
): void {
  if (!storage) return
  try {
    storage.setItem(
      pendingStorageKey(tableId, scope),
      JSON.stringify({ v: VERSION, savedAt: now, requestId: pending.requestId, signature: pending.signature }),
    )
  } catch {
    // Full or blocked: the order still goes out.
  }
}

export function clearPending(storage: StorageLike | null, tableId: number, scope: StorageScope = CUSTOMER_SCOPE): void {
  if (!storage) return
  try {
    storage.removeItem(pendingStorageKey(tableId, scope))
  } catch {
    // nothing to do
  }
}

/** The pending id when the cart is exactly the same, otherwise a new one. */
export function chooseRequestId(
  pending: PendingRequest | null,
  signature: string,
  makeId: () => string,
): PendingRequest & { reused: boolean } {
  if (pending && pending.signature === signature) return { requestId: pending.requestId, signature, reused: true }
  return { requestId: makeId(), signature, reused: false }
}
