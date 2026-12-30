import { describe, expect, it } from 'vitest'
import { tableCards, type WaiterTable } from './tables'

const table = (name: string, kind: WaiterTable['kind']): WaiterTable => ({
  tableId: 1,
  name,
  kind,
  bill: { billId: 1, openedAt: 0, total: 1, activeDishes: 1, cancelledDishes: 0, orders: { pending: 1, cooking: 0, done: 0 }, lastOrderedAt: null },
})
const tag = (name: string, kind: WaiterTable['kind']) => tableCards({ serverNow: 0, tables: [table(name, kind)] })[0].takeawayTag

describe('the tag "ห่อกลับ" of a card', () => {
  it('is there only when the name does not say it', () => {
    expect(tag('ห่อกลับ 1', 'takeaway')).toBe(false)
    expect(tag('ช่อง 1', 'takeaway')).toBe(true)
    expect(tag('โต๊ะ 1', 'dine_in')).toBe(false)
  })
})
