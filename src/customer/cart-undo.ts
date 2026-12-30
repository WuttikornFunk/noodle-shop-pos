// Removing a cart line, with undo. Pure functions, no I/O.
//
// The cart page keeps ONE `Removed` at a time (the latest removal), so
// "เลิกทำ" only ever brings back the line removed last. The line comes back
// exactly as it was (options, quantity, note, dining, key) at its old place.
// No money here: its price is asked from price_cart again like any change.

import { MAX_CART_LINES, MAX_LINE_QUANTITY, sameOrder, type CartLine, type LineDisplay } from './cart.ts'

export type Removed = { line: CartLine; index: number }

export function removeForUndo(cart: readonly CartLine[], key: string): { cart: CartLine[]; removed: Removed | null } {
  const index = cart.findIndex((l) => l.key === key)
  if (index < 0) return { cart: cart as CartLine[], removed: null }
  return { cart: cart.filter((_, i) => i !== index), removed: { line: cart[index], index } }
}

/**
 * Puts the removed line back at its old place (or at the end if the cart
 * got shorter). If the same dish was added again meanwhile, the quantities
 * join (up to 50) instead of making a second line. Already back, or the
 * cart is full: unchanged.
 */
export function restoreRemoved(cart: readonly CartLine[], removed: Removed): CartLine[] {
  const { line, index } = removed
  if (cart.some((l) => l.key === line.key)) return cart as CartLine[]

  const twin = cart.findIndex((l) => sameOrder(l, line))
  if (twin >= 0) {
    return cart.map((l, i) =>
      i === twin ? { ...l, quantity: Math.min(MAX_LINE_QUANTITY, l.quantity + line.quantity) } : l,
    )
  }

  if (cart.length >= MAX_CART_LINES) return cart as CartLine[]
  const at = Math.min(index, cart.length)
  return [...cart.slice(0, at), line, ...cart.slice(at)]
}

/** "กะเพรา หมูกรอบ" / "ชาไทย": for button labels and the "ลบ…แล้ว" message. */
export function lineName(display: LineDisplay): string {
  return display.variantName ? `${display.itemName} ${display.variantName}` : display.itemName
}
