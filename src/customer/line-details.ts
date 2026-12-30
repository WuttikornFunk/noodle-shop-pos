// T5.3b: the option rows under a dish in the cart. Pure function.
//
// Options with price_delta 0 share ONE row, joined by " · ", in the order
// of the dish page ("เส้นเล็ก · คะน้า · ถั่วงอก · มะระ"). Options with a
// price get a row each, the price on the right.
//
// Money rule D3: the price text is price_delta as read ("+10"; with more
// than one piece "+30/ชิ้น"). Nothing is added or multiplied.

import type { LineDisplay } from './cart.ts'

export type DetailRow = { text: string; price: string | null }

function label(o: LineDisplay['options'][number]): string {
  return o.quantity > 1 ? `${o.name} × ${o.quantity}` : o.name
}

export function lineDetails(options: LineDisplay['options']): DetailRow[] {
  const free = options.filter((o) => o.priceDelta === 0).map(label)
  const priced = options
    .filter((o) => o.priceDelta > 0)
    .map((o): DetailRow => ({ text: label(o), price: `+${o.priceDelta}${o.quantity > 1 ? '/ชิ้น' : ''}` }))
  return free.length > 0 ? [{ text: free.join(' · '), price: null }, ...priced] : priced
}
