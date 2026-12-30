// T5.3b: the customer's cart. Pure functions, no I/O.
//
// A line is exactly one line of place_order / price_cart p_lines (item_id,
// variant_id, options [{option_id, quantity}], quantity, dining, note), plus
// a key (to edit or remove it) and a copy of the names to show, kept in case
// the dish later leaves the menu.
//
// Money rule D3: there is no money here at all. Line prices and the total
// come from price_cart only. Counting dishes (totalDishes) is not money.

export type Dining = 'dine_in' | 'takeaway'

export type OrderOption = { option_id: number; quantity: number }

/** One line of p_lines, the format of place_order and price_cart. */
export type OrderLine = {
  item_id: number
  variant_id: number
  options: OrderOption[]
  quantity: number
  dining: Dining
  note: string | null
}

/** Names copied when the line was made. priceDelta is shown as read ("+10"), never computed with. */
export type LineDisplay = {
  itemName: string
  /** null = a one-price dish: no variant name is shown. */
  variantName: string | null
  options: { name: string; priceDelta: number; quantity: number }[]
}

export type CartLine = OrderLine & { key: string; display: LineDisplay }

/** price_line's limit (quantity_over_max). */
export const MAX_LINE_QUANTITY = 50
/** price_cart's limit (invalid_lines above 50 lines). */
export const MAX_CART_LINES = 50

export type AddResult = 'added' | 'merged' | 'capped' | 'full'
export type ReplaceResult = 'replaced' | 'merged' | 'capped' | 'missing'

function sortedOptions(options: readonly OrderOption[]): OrderOption[] {
  return [...options]
    .map((o) => ({ option_id: o.option_id, quantity: o.quantity }))
    .sort((a, b) => a.option_id - b.option_id)
}

function clampQuantity(n: number): number {
  return Math.min(MAX_LINE_QUANTITY, Math.max(1, Math.trunc(n)))
}

/** Same dish for the kitchen: everything but the number of dishes. */
export function sameOrder(a: OrderLine, b: OrderLine): boolean {
  if (a.item_id !== b.item_id || a.variant_id !== b.variant_id) return false
  if (a.dining !== b.dining || a.note !== b.note) return false
  const x = sortedOptions(a.options)
  const y = sortedOptions(b.options)
  return x.length === y.length && x.every((o, i) => o.option_id === y[i].option_id && o.quantity === y[i].quantity)
}

function makeLine(line: OrderLine, display: LineDisplay, key: string, quantity: number): CartLine {
  return {
    key,
    item_id: line.item_id,
    variant_id: line.variant_id,
    options: sortedOptions(line.options),
    quantity,
    dining: line.dining,
    note: line.note,
    display,
  }
}

/** Adds a dish. The same dish already in the cart gets its quantity raised instead (up to 50). */
export function addLine(
  cart: readonly CartLine[],
  line: OrderLine,
  display: LineDisplay,
  key: string,
): { cart: CartLine[]; result: AddResult } {
  const at = cart.findIndex((l) => sameOrder(l, line))
  if (at >= 0) {
    const wanted = cart[at].quantity + line.quantity
    const next = [...cart]
    next[at] = { ...cart[at], quantity: clampQuantity(wanted) }
    return { cart: next, result: wanted > MAX_LINE_QUANTITY ? 'capped' : 'merged' }
  }
  if (cart.length >= MAX_CART_LINES) return { cart: cart as CartLine[], result: 'full' }
  return {
    cart: [...cart, makeLine(line, display, key, clampQuantity(line.quantity))],
    result: line.quantity > MAX_LINE_QUANTITY ? 'capped' : 'added',
  }
}

/**
 * Edit: the line with this key becomes `line`, in the same place. If it is
 * now the same dish as another line, the two become one (up to 50).
 */
export function replaceLine(
  cart: readonly CartLine[],
  key: string,
  line: OrderLine,
  display: LineDisplay,
): { cart: CartLine[]; result: ReplaceResult } {
  const at = cart.findIndex((l) => l.key === key)
  if (at < 0) return { cart: cart as CartLine[], result: 'missing' }

  const twin = cart.findIndex((l, i) => i !== at && sameOrder(l, line))
  if (twin >= 0) {
    const wanted = cart[twin].quantity + line.quantity
    const next = cart.map((l, i) => (i === twin ? { ...l, quantity: clampQuantity(wanted) } : l))
    next.splice(at, 1)
    return { cart: next, result: wanted > MAX_LINE_QUANTITY ? 'capped' : 'merged' }
  }

  const next = [...cart]
  next[at] = makeLine(line, display, key, clampQuantity(line.quantity))
  return { cart: next, result: line.quantity > MAX_LINE_QUANTITY ? 'capped' : 'replaced' }
}

export function setLineQuantity(cart: readonly CartLine[], key: string, quantity: number): CartLine[] {
  return cart.map((l) => (l.key === key ? { ...l, quantity: clampQuantity(quantity) } : l))
}

export function removeLine(cart: readonly CartLine[], key: string): CartLine[] {
  return cart.filter((l) => l.key !== key)
}

/** Number of dishes (a count, not money). */
export function totalDishes(cart: readonly CartLine[]): number {
  return cart.reduce((n, l) => n + l.quantity, 0)
}

/** p_lines for price_cart now and place_order in T5.4: the six fields only. */
export function toOrderLines(cart: readonly CartLine[]): OrderLine[] {
  return cart.map((l) => ({
    item_id: l.item_id,
    variant_id: l.variant_id,
    options: sortedOptions(l.options),
    quantity: l.quantity,
    dining: l.dining,
    note: l.note,
  }))
}
