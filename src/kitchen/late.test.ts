import { describe, expect, it } from 'vitest'
import { lateOrders } from './late'
import { KITCHEN_TEXT, LONG_WAIT_MINUTES } from './texts'

// Which orders have waited LONG_WAIT_MINUTES or more: the red ring, the
// "รอนาน N ออเดอร์" badge and the shake all ask this one function.

const NOW = Date.UTC(2026, 11, 29, 5, 0, 0)
const MINUTE = 60_000
const order = (orderId: number, minutesAgo: number) => ({ orderId, orderedAt: NOW - minutesAgo * MINUTE })

describe('lateOrders', () => {
  it('is late from exactly LONG_WAIT_MINUTES, in the order given', () => {
    const orders = [order(7, 40), order(3, LONG_WAIT_MINUTES), order(4, LONG_WAIT_MINUTES - 0.01), order(5, 0)]
    expect(lateOrders(orders, NOW, 0)).toEqual([7, 3])
  })

  it("counts on the server's clock, not the phone's", () => {
    const slowPhone = NOW - 10 * MINUTE
    expect(lateOrders([order(1, 16)], slowPhone, 10 * MINUTE)).toEqual([1])
    expect(lateOrders([order(1, 16)], slowPhone, 0)).toEqual([])
  })

  it('no orders, none late', () => {
    expect(lateOrders([], NOW, 0)).toEqual([])
  })

  it('the badge says how many', () => {
    expect(KITCHEN_TEXT.lateCount(2)).toBe('รอนาน 2 ออเดอร์')
  })
})
