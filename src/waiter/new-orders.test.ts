// T6.3 (part 3a): the pure part of the new-order alerts: the strict reading of
// rpc('waiter_get_new_orders'), which orders are announced, the remembered
// order ids (numbers only), and the texts.

import { describe, expect, it } from 'vitest'
import {
  ACKED_MAX,
  ackedKey,
  alertText,
  forgetAcked,
  nextAlerts,
  parseNewOrders,
  readAcked,
  remember,
  saveAcked,
  tabTitle,
  viewedTableId,
  type NewOrder,
} from './new-orders'

const USER = '11111111-2222-3333-4444-555555555555'
const OTHER = '99999999-2222-3333-4444-555555555555'

const raw = (over: Record<string, unknown> = {}) => ({
  order_id: 31,
  table_id: 2,
  table_name: 'โต๊ะ 2',
  table_kind: 'dine_in',
  customer_label: null,
  source: 'customer',
  mine: false,
  active_dishes: 2,
  ordered_at: '2026-12-07T05:00:00+00:00',
  ...over,
})
const doc = (...orders: unknown[]) => ({ server_now: '2026-12-07T05:01:00+00:00', orders })

const order = (orderId: number, tableId = orderId, over: Partial<NewOrder> = {}): NewOrder => ({
  orderId,
  tableId,
  tableName: `โต๊ะ ${tableId}`,
  takeaway: false,
  label: null,
  mine: false,
  ...over,
})

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  }
}

describe('parseNewOrders: the strict reading', () => {
  it('reads the answer of 15.2, keeping only what the alert shows', () => {
    expect(parseNewOrders(doc(raw()))).toEqual([order(31, 2)])
    expect(
      parseNewOrders(
        doc(raw({ table_kind: 'takeaway', customer_label: 'คุณเอ', table_name: 'ห่อกลับ 1', source: 'staff', mine: true })),
      ),
    ).toEqual([order(31, 2, { tableName: 'ห่อกลับ 1', takeaway: true, label: 'คุณเอ', mine: true })])
  })

  it('no orders is an answer', () => {
    expect(parseNewOrders(doc())).toEqual([])
  })

  const without = (key: string) => {
    const o: Record<string, unknown> = raw()
    delete o[key]
    return doc(o)
  }

  it.each<[string, unknown]>([
    ['null', null],
    ['a string', 'orders'],
    ['an array', []],
    ['no server_now', { orders: [] }],
    ['a bad server_now', { server_now: 'now', orders: [] }],
    ['no orders', { server_now: '2026-12-07T05:01:00Z' }],
    ['orders not a list', { server_now: '2026-12-07T05:01:00Z', orders: {} }],
    ['an extra top key', { ...doc(), total: 1 }],
    ['an order that is null', doc(null)],
    ['an extra key (money)', doc(raw({ total: 100 }))],
    ...Object.keys(raw()).map((k): [string, unknown] => [`no ${k}`, without(k)]),
    ['order_id as text', doc(raw({ order_id: '31' }))],
    ['order_id 0', doc(raw({ order_id: 0 }))],
    ['order_id a fraction', doc(raw({ order_id: 1.5 }))],
    ['table_id null', doc(raw({ table_id: null }))],
    ['an empty table_name', doc(raw({ table_name: ' ' }))],
    ['an unknown table_kind', doc(raw({ table_kind: 'bar' }))],
    ['a number as customer_label', doc(raw({ customer_label: 7 }))],
    ['an unknown source', doc(raw({ source: 'robot' }))],
    ['mine as text', doc(raw({ mine: 'false' }))],
    ['active_dishes 0', doc(raw({ active_dishes: 0 }))],
    ['a bad ordered_at', doc(raw({ ordered_at: 'yesterday' }))],
    ['the same order twice', doc(raw(), raw())],
    ['one bad order among good ones', doc(raw(), raw({ order_id: 32, mine: null }))],
  ])('%s -> null', (_name, data) => {
    expect(parseNewOrders(data)).toBeNull()
  })
})

describe('nextAlerts: what is announced after an answer', () => {
  it('first time on this phone (nothing remembered): silent, everything counts as seen', () => {
    expect(nextAlerts(null, [order(1), order(2)], null)).toEqual({ acked: [1, 2], unread: [] })
    expect(nextAlerts(null, [], null)).toEqual({ acked: [], unread: [] })
  })

  it('announces what is not remembered, in the answer\'s order', () => {
    expect(nextAlerts([1], [order(1), order(2), order(3)], null).unread.map((o) => o.orderId)).toEqual([2, 3])
  })

  it('never the caller\'s own order', () => {
    expect(nextAlerts([], [order(5, 1, { mine: true })], null).unread).toEqual([])
  })

  it('an order with a smaller id that appears later is still announced (a set, not "greater than")', () => {
    expect(nextAlerts([9], [order(4), order(9)], null).unread.map((o) => o.orderId)).toEqual([4])
  })

  it('an order that left the answer (all cancelled, bill closed) is simply gone', () => {
    const first = nextAlerts([], [order(1), order(2)], null)
    expect(nextAlerts(first.acked, [order(2)], null).unread.map((o) => o.orderId)).toEqual([2])
  })

  it('the table being viewed is acknowledged at once; the others stay', () => {
    const next = nextAlerts([], [order(1, 7), order(2, 8), order(3, 7)], 7)
    expect(next.unread.map((o) => o.orderId)).toEqual([2])
    expect(next.acked).toEqual([1, 3])
  })
})

describe('remember: ids only, the newest 200', () => {
  it('appends what is new, once', () => {
    expect(remember([1, 2], [2, 3, 3])).toEqual([1, 2, 3])
  })

  it('drops the oldest past the limit', () => {
    expect(ACKED_MAX).toBe(200)
    const full = Array.from({ length: 200 }, (_, i) => i + 1)
    const next = remember(full, [500, 501])
    expect(next).toHaveLength(200)
    expect(next[0]).toBe(3)
    expect(next.slice(-2)).toEqual([500, 501])
  })
})

describe('the remembered ids in localStorage', () => {
  it('one key per account, under the staff prefix', () => {
    expect(ackedKey(USER)).toBe(`noodle-shop.staff.v1.user.${USER}.acked-orders`)
    expect(ackedKey(OTHER)).not.toBe(ackedKey(USER))
    expect(ackedKey('not-a-uuid')).toBeNull()
  })

  it('saves numbers only, at most 200, and reads them back', () => {
    const s = memoryStorage()
    saveAcked(s, USER, Array.from({ length: 205 }, (_, i) => i + 1))
    const stored: unknown = JSON.parse(s.map.get(ackedKey(USER)!)!)
    expect(stored).toEqual(Array.from({ length: 200 }, (_, i) => i + 6))
    expect(readAcked(s, USER)).toEqual(stored)
    expect(readAcked(s, OTHER)).toBeNull()
  })

  it('an empty list is remembered (not the first time any more)', () => {
    const s = memoryStorage()
    saveAcked(s, USER, [])
    expect(readAcked(s, USER)).toEqual([])
  })

  it.each(['not json', '{"1":true}', '[1,"2"]', '[0]', '[-1]', '[1.5]', '[{"order_id":1}]', 'null'])(
    'anything but a list of ids reads as nothing: %s',
    (value) => {
      const s = memoryStorage()
      s.map.set(ackedKey(USER)!, value)
      expect(readAcked(s, USER)).toBeNull()
    },
  )

  it('forgetAcked removes this account\'s only', () => {
    const s = memoryStorage()
    saveAcked(s, USER, [1])
    saveAcked(s, OTHER, [2])
    forgetAcked(s, USER)
    expect(readAcked(s, USER)).toBeNull()
    expect(readAcked(s, OTHER)).toEqual([2])
  })

  it('a blocked or throwing storage never breaks the page', () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('full')
      },
      removeItem: () => {
        throw new Error('blocked')
      },
    }
    for (const s of [broken, null]) {
      expect(readAcked(s, USER)).toBeNull()
      expect(() => saveAcked(s, USER, [1])).not.toThrow()
      expect(() => forgetAcked(s, USER)).not.toThrow()
    }
  })
})

describe('the texts', () => {
  it('one name per table, takeaway with the customer, no money and no counts', () => {
    expect(
      alertText([
        order(1, 2),
        order(2, 10, { tableName: 'ห่อกลับ 1', takeaway: true, label: 'คุณเอ' }),
        order(3, 2),
      ]),
    ).toBe('ออเดอร์ใหม่: โต๊ะ 2 · ห่อกลับ 1 (คุณเอ)')
  })

  it('a takeaway without a name is its slot', () => {
    expect(alertText([order(1, 10, { tableName: 'ห่อกลับ 2', takeaway: true })])).toBe('ออเดอร์ใหม่: ห่อกลับ 2')
  })

  it('the tab title counts orders', () => {
    expect(tabTitle(2)).toBe('(2) ออเดอร์ใหม่')
  })
})

describe('viewedTableId: the table page only', () => {
  it.each<[string, number | null]>([
    ['/waiter/table/5', 5],
    ['/waiter/table/5/', 5],
    ['/waiter', null],
    ['/waiter/table/abc', null],
    ['/waiter/table/0', null],
    ['/waiter/table/5/order', null],
    ['/waiter/table/5/order/cart', null],
    ['/waiter/bill/5', null],
  ])('%s -> %s', (path, id) => {
    expect(viewedTableId(path)).toBe(id)
  })
})
