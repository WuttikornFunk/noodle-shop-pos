// T6.3 (part 3a, review): entering a table page acknowledges its orders only
// once the page has loaded and is showing them with the tab visible. A
// loading, dropped, "ลองใหม่" or "ไม่พบ" screen acknowledges nothing.

import { describe, expect, it } from 'vitest'
import type { KitchenScreen } from '../kitchen/connection'
import { nextAlerts, seenTable, shownTable, type NewOrder } from './new-orders'

const bill = { rounds: [{ orderId: 4 }, { orderId: 9 }] }
const loaded: KitchenScreen = { kind: 'board', stale: false }

const order = (orderId: number, tableId: number): NewOrder => ({
  orderId,
  tableId,
  tableName: `โต๊ะ ${tableId}`,
  takeaway: false,
  label: null,
  mine: false,
})

describe('shownTable: what a table page has on screen', () => {
  it('a loaded page shows the orders of its rounds', () => {
    expect(shownTable(7, loaded, false, bill)).toEqual({ tableId: 7, orderIds: [4, 9] })
  })

  it.each<[string, KitchenScreen]>([
    ['loading', { kind: 'connecting' }],
    ['cannot connect ("ลองใหม่")', { kind: 'cannotConnect' }],
    ['dropped: the old data under the banner', { kind: 'board', stale: true }],
  ])('%s -> nothing', (_name, screen) => {
    expect(shownTable(7, screen, false, bill)).toBeNull()
  })

  it('"ไม่พบโต๊ะนี้" or no open bill -> nothing', () => {
    expect(shownTable(7, loaded, true, bill)).toBeNull()
    expect(shownTable(7, loaded, false, null)).toBeNull()
  })
})

describe('seenTable: on screen, on its own page, tab visible', () => {
  const shown = { tableId: 7, orderIds: [4] }

  it('seen', () => {
    expect(seenTable(shown, '/waiter/table/7', true)).toEqual(shown)
  })

  it.each<[string, string, boolean]>([
    ['the tab is hidden', '/waiter/table/7', false],
    ['another table\'s page', '/waiter/table/8', true],
    ['the order pages', '/waiter/table/7/order', true],
    ['the cards', '/waiter', true],
  ])('%s -> not seen', (_name, path, visible) => {
    expect(seenTable(shown, path, visible)).toBeNull()
  })

  it('nothing shown -> not seen', () => {
    expect(seenTable(null, '/waiter/table/7', true)).toBeNull()
  })
})

describe('nextAlerts: only the orders the page shows are acknowledged', () => {
  const orders = [order(4, 7), order(5, 8), order(11, 7)]

  it('an order the page does not show yet stays unread', () => {
    const next = nextAlerts([], orders, 7, [4, 9])
    expect(next.unread.map((o) => o.orderId)).toEqual([5, 11])
    expect(next.acked).toEqual([4])
  })

  it('a page that shows nothing acknowledges nothing', () => {
    expect(nextAlerts([], orders, null, []).unread).toHaveLength(3)
  })
})
