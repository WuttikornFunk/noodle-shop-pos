// The orders that have waited LONG_WAIT_MINUTES or more. One rule for the red
// ring, the "รอนาน N ออเดอร์" badge and the shake.

import { waitMinutes } from './clock'
import { LONG_WAIT_MINUTES } from './texts'

export function lateOrders(
  orders: readonly { orderId: number; orderedAt: number }[],
  localNow: number,
  offset: number,
): number[] {
  return orders.filter((o) => waitMinutes(o.orderedAt, localNow, offset) >= LONG_WAIT_MINUTES).map((o) => o.orderId)
}
