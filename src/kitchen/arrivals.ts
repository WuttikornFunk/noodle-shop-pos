// T6.1: which orders are new (the bell) and which cards had a dish cancelled
// since the last board (the flash). Pure functions.

import { cancelledCount, type Board } from './board'

/**
 * The orders not seen before. `seen` null = the first load: nothing rings
 * (the cook opened the screen, those orders are not news). Every order ever
 * seen stays seen, so a reload, or an order that leaves the board and comes
 * back (done -> cooking), never rings twice. A new set is returned.
 */
export function arrivals(seen: ReadonlySet<number> | null, board: Board): { fresh: number[]; seen: Set<number> } {
  const next = new Set(seen ?? [])
  const fresh: number[] = []
  for (const o of board.orders) {
    if (!next.has(o.orderId)) {
      next.add(o.orderId)
      if (seen !== null) fresh.push(o.orderId)
    }
  }
  return { fresh, seen: next }
}

/** Orders on both boards with more cancelled dishes now than before. */
export function newlyCancelled(prev: Board | null, next: Board): number[] {
  if (!prev) return []
  const before = new Map(prev.orders.map((o) => [o.orderId, cancelledCount(o)]))
  return next.orders
    .filter((o) => before.has(o.orderId) && cancelledCount(o) > (before.get(o.orderId) ?? 0))
    .map((o) => o.orderId)
}
