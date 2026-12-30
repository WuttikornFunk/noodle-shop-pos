import { describe, expect, it } from 'vitest'
import { arrivals, newlyCancelled } from './arrivals'
import type { Board, KitchenItem, KitchenOrder } from './board'

function item(cancelled = false): KitchenItem {
  return { itemName: 'กะเพรา', variantName: 'หมูสับ', options: [], quantity: 1, dining: 'dine_in', note: null, cancelled }
}

function order(orderId: number, items: KitchenItem[] = [item()]): KitchenOrder {
  return { orderId, tableName: `โต๊ะ ${orderId}`, tableKind: 'dine_in', orderedAt: 0, kitchenStatus: 'pending', items }
}

function board(...orders: KitchenOrder[]): Board {
  return { serverNow: 0, orders }
}

describe('arrivals (which orders ring the bell)', () => {
  it('the first load rings for nothing, and remembers every order', () => {
    const r = arrivals(null, board(order(1), order(2)))
    expect(r.fresh).toEqual([])
    expect([...r.seen].sort()).toEqual([1, 2])
  })

  it('an empty first load rings for nothing', () => {
    expect(arrivals(null, board()).fresh).toEqual([])
  })

  it('an order not seen before rings', () => {
    const first = arrivals(null, board(order(1)))
    const r = arrivals(first.seen, board(order(1), order(3)))
    expect(r.fresh).toEqual([3])
  })

  it('loading the same board again rings for nothing', () => {
    const first = arrivals(null, board(order(1)))
    const second = arrivals(first.seen, board(order(1), order(3)))
    expect(arrivals(second.seen, board(order(1), order(3))).fresh).toEqual([])
  })

  it('an order that left the board and comes back (done -> cooking) does not ring again', () => {
    const a = arrivals(null, board(order(1), order(2)))
    const b = arrivals(a.seen, board(order(2)))
    expect(arrivals(b.seen, board(order(1), order(2))).fresh).toEqual([])
  })

  it('several new orders at once are all fresh', () => {
    const a = arrivals(null, board())
    expect(arrivals(a.seen, board(order(4), order(5))).fresh).toEqual([4, 5])
  })

  it('does not change the set it was given', () => {
    const a = arrivals(null, board(order(1)))
    arrivals(a.seen, board(order(1), order(2)))
    expect([...a.seen]).toEqual([1])
  })
})

describe('newlyCancelled (which cards flash)', () => {
  it('nothing on the first load', () => {
    expect(newlyCancelled(null, board(order(1, [item(true)])))).toEqual([])
  })

  it('an order with one more cancelled dish than before', () => {
    const before = board(order(1, [item(), item()]), order(2))
    const after = board(order(1, [item(true), item()]), order(2))
    expect(newlyCancelled(before, after)).toEqual([1])
  })

  it('not an order whose cancelled dishes did not change', () => {
    const b = board(order(1, [item(true), item()]))
    expect(newlyCancelled(b, b)).toEqual([])
  })

  it('not a new order that arrives with a cancelled dish', () => {
    expect(newlyCancelled(board(), board(order(7, [item(true)])))).toEqual([])
  })
})
