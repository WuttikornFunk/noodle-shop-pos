// "+" and "−" on a menu card. Pure functions, no I/O, no money.
//
// Owner (28 Dec 2026): a tap on "+" adds at once only when there is nothing
// to choose: one price and no option group at all, not even an optional one.
// Other dishes are in the cart in several versions, so "−" would not know
// which to take away: their card opens the dish page.

import { addLine, removeLine, sameOrder, setLineQuantity, type AddResult, type CartLine, type Dining } from './cart.ts'
import { buildOrderLine, canOrderDish, initialSelection, lineDisplay, type Dish } from './dish-model.ts'

export function canQuickAdd(dish: Dish | undefined): dish is Dish {
  return dish !== undefined && canOrderDish(dish) && dish.variants.length === 1 && dish.groups.length === 0
}

/** One more of the dish: the line its page would make, untouched. */
export function quickAdd(
  cart: readonly CartLine[],
  dish: Dish,
  dining: Dining,
  key: string,
): { cart: CartLine[]; result: AddResult } {
  const sel = initialSelection(dish, dining)
  const line = buildOrderLine(dish, sel)
  if (!line) throw new Error('quickAdd: this dish has something to choose')
  return addLine(cart, line, lineDisplay(dish, sel), key)
}

/** The cart line that "+" makes, if it is there (not one with a note, or the other dining). */
export function quickLineOf(cart: readonly CartLine[], dish: Dish, dining: Dining): CartLine | undefined {
  const line = buildOrderLine(dish, initialSelection(dish, dining))
  return line ? cart.find((l) => sameOrder(l, line)) : undefined
}

/** The number on the card's stepper; 0 takes the line out. */
export function quickSet(cart: readonly CartLine[], key: string, quantity: number): CartLine[] {
  return quantity <= 0 ? removeLine(cart, key) : setLineQuantity(cart, key, quantity)
}
