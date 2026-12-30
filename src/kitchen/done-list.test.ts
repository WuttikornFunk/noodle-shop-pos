import { describe, expect, it } from 'vitest'
import { parseDoneList } from './done-list'

function answer() {
  return {
    server_now: '2026-11-22T07:30:00+00:00',
    orders: [
      {
        order_id: 31,
        table_name: 'โต๊ะ 2',
        table_kind: 'dine_in',
        customer_label: null,
        ordered_at: '2026-11-22T07:00:00+00:00',
        kitchen_status: 'done',
        done_at: '2026-11-22T07:25:00+00:00',
        items: [
          {
            item_name: 'กะเพรา',
            variant_name: 'หมูสับ',
            options: ['ไข่ดาว'],
            quantity: 1,
            dining: 'takeaway',
            note: null,
            cancelled: false,
          },
        ],
      },
    ],
  }
}

type Json = Record<string, unknown>
const order0 = (a: Json) => (a.orders as Json[])[0]

describe('parseDoneList (kitchen_get_done, T6.2)', () => {
  it('reads a well-formed answer', () => {
    expect(parseDoneList(answer())).toEqual({
      serverNow: Date.parse('2026-11-22T07:30:00Z'),
      orders: [
        {
          orderId: 31,
          tableName: 'โต๊ะ 2',
          tableKind: 'dine_in',
          customerLabel: null,
          orderedAt: Date.parse('2026-11-22T07:00:00Z'),
          kitchenStatus: 'done',
          doneAt: Date.parse('2026-11-22T07:25:00Z'),
          items: [
            {
              itemName: 'กะเพรา',
              variantName: 'หมูสับ',
              options: ['ไข่ดาว'],
              quantity: 1,
              dining: 'takeaway',
              note: null,
              cancelled: false,
            },
          ],
        },
      ],
    })
  })

  it('reads an empty list', () => {
    expect(parseDoneList({ server_now: '2026-11-22T07:30:00Z', orders: [] })?.orders).toEqual([])
  })

  it.each<[string, (a: Json) => void]>([
    ['done_at missing', (a) => delete order0(a).done_at],
    ['done_at not a date', (a) => (order0(a).done_at = 'today')],
    ['a status other than done', (a) => (order0(a).kitchen_status = 'cooking')],
    ['an extra order key (staff)', (a) => (order0(a).actor_name = 'ครัว 1')],
    ['an extra item key (a price)', (a) => ((order0(a).items as Json[])[0].line_total = 60)],
    ['an extra top-level key', (a) => (a.count = 1)],
    ['the same order twice', (a) => (a.orders as Json[]).push(order0(a))],
  ])('refuses %s', (_name, change) => {
    const a = answer() as Json
    change(a)
    expect(parseDoneList(a)).toBeNull()
  })

  it('refuses what is not an object', () => {
    expect(parseDoneList(null)).toBeNull()
    expect(parseDoneList([])).toBeNull()
  })
})

// T7.3 (part 1): kitchen_get_done returns customer_label like the board.
describe('parseDoneList: customer_label (T7.3)', () => {
  it('accepts a name (string)', () => {
    const a = answer()
    Object.assign(order0(a), { table_kind: 'takeaway', customer_label: 'คิว 12' })
    expect(parseDoneList(a)).not.toBeNull()
  })

  it('accepts null', () => {
    expect(parseDoneList(answer())).not.toBeNull()
  })

  it.each<[string, unknown]>([
    ['a number', 12],
    ['an object', { name: 'คิว 12' }],
  ])('refuses customer_label as %s', (_, value) => {
    const a = answer()
    order0(a).customer_label = value
    expect(parseDoneList(a)).toBeNull()
  })

  it('refuses an order without customer_label (exact keys)', () => {
    const a = answer()
    delete order0(a).customer_label
    expect(parseDoneList(a)).toBeNull()
  })

  it('still refuses any other extra key', () => {
    const a = answer()
    order0(a).cancel_reason = 'x'
    expect(parseDoneList(a)).toBeNull()
  })

  it('carries the name into the order (T7.3 part 2)', () => {
    const a = answer()
    order0(a).customer_label = 'คิว 12'
    expect(parseDoneList(a)?.orders[0].customerLabel).toBe('คิว 12')
  })
})
