import { describe, expect, it } from 'vitest'
import { cancelledCount, dishTitle, parseBoard, pressName, takeawayLabel, wholeOrderTakeaway, type KitchenOrder } from './board'

// A well-formed answer of kitchen_get_board() (T6.1).
function answer() {
  return {
    server_now: '2026-11-22T07:30:00.123+00:00',
    orders: [
      {
        order_id: 12,
        table_name: 'โต๊ะ 3',
        table_kind: 'dine_in',
        customer_label: null,
        ordered_at: '2026-11-22T07:18:00+00:00',
        kitchen_status: 'pending',
        items: [
          {
            item_name: 'ก๋วยเตี๋ยวไก่ตุ๋น',
            variant_name: 'พิเศษ',
            options: ['เส้นเล็ก', 'ข้อ × 2'],
            quantity: 2,
            dining: 'dine_in',
            note: 'ไม่ใส่ผงชูรส',
            cancelled: false,
          },
          {
            item_name: 'ชาไทย',
            variant_name: 'ราคาเดียว',
            options: [],
            quantity: 1,
            dining: 'takeaway',
            note: null,
            cancelled: true,
          },
        ],
      },
    ],
  }
}

type Json = Record<string, unknown>
const order0 = (a: Json) => (a.orders as Json[])[0]
const item0 = (a: Json) => (order0(a).items as Json[])[0]

describe('parseBoard', () => {
  it('reads a well-formed answer', () => {
    expect(parseBoard(answer())).toEqual({
      serverNow: Date.parse('2026-11-22T07:30:00.123Z'),
      orders: [
        {
          orderId: 12,
          tableName: 'โต๊ะ 3',
          tableKind: 'dine_in',
          customerLabel: null,
          orderedAt: Date.parse('2026-11-22T07:18:00Z'),
          kitchenStatus: 'pending',
          items: [
            {
              itemName: 'ก๋วยเตี๋ยวไก่ตุ๋น',
              variantName: 'พิเศษ',
              options: ['เส้นเล็ก', 'ข้อ × 2'],
              quantity: 2,
              dining: 'dine_in',
              note: 'ไม่ใส่ผงชูรส',
              cancelled: false,
            },
            {
              itemName: 'ชาไทย',
              variantName: 'ราคาเดียว',
              options: [],
              quantity: 1,
              dining: 'takeaway',
              note: null,
              cancelled: true,
            },
          ],
        },
      ],
    })
  })

  it('reads an empty board', () => {
    expect(parseBoard({ server_now: '2026-11-22T07:30:00Z', orders: [] })).toEqual({
      serverNow: Date.parse('2026-11-22T07:30:00Z'),
      orders: [],
    })
  })

  it('accepts a cooking order and a takeaway table', () => {
    const a = answer()
    Object.assign(order0(a), { kitchen_status: 'cooking', table_kind: 'takeaway' })
    expect(parseBoard(a)?.orders[0]).toMatchObject({ kitchenStatus: 'cooking', tableKind: 'takeaway' })
  })

  it.each<[string, (a: Json) => void]>([
    ['not an object', () => {}],
    ['server_now missing', (a) => delete a.server_now],
    ['server_now not a date', (a) => (a.server_now = 'soon')],
    ['orders not an array', (a) => (a.orders = {})],
    ['an extra top-level key', (a) => (a.total = 120)],
    ['order_id not a positive integer', (a) => (order0(a).order_id = 1.5)],
    ['order_id a string', (a) => (order0(a).order_id = '12')],
    ['the same order twice', (a) => (a.orders as Json[]).push(order0(a))],
    ['blank table_name', (a) => (order0(a).table_name = '  ')],
    ['unknown table_kind', (a) => (order0(a).table_kind = 'vip')],
    ['ordered_at not a date', (a) => (order0(a).ordered_at = 42)],
    ['kitchen_status done (never on the board)', (a) => (order0(a).kitchen_status = 'done')],
    ['items missing', (a) => delete order0(a).items],
    ['an extra order key (a price)', (a) => (order0(a).order_total = 120)],
    ['an extra order key (staff)', (a) => (order0(a).created_by_name = 'เด็กเสิร์ฟ 1')],
    ['blank item_name', (a) => (item0(a).item_name = '')],
    ['variant_name missing', (a) => delete item0(a).variant_name],
    ['options not an array', (a) => (item0(a).options = 'เส้นเล็ก')],
    ['an option not a string', (a) => (item0(a).options = [{ name: 'เส้นเล็ก' }])],
    ['quantity 0', (a) => (item0(a).quantity = 0)],
    ['quantity a string', (a) => (item0(a).quantity = '2')],
    ['unknown dining', (a) => (item0(a).dining = 'delivery')],
    ['note a number', (a) => (item0(a).note = 5)],
    ['cancelled not a boolean', (a) => (item0(a).cancelled = 'false')],
    ['an extra item key (a price)', (a) => (item0(a).line_total = 130)],
    ['an extra item key (reason)', (a) => (item0(a).cancel_reason = 'ลูกค้าเปลี่ยนใจ')],
  ])('refuses %s', (_name, change) => {
    if (_name === 'not an object') {
      expect(parseBoard(null)).toBeNull()
      expect(parseBoard([])).toBeNull()
      expect(parseBoard('{}')).toBeNull()
      return
    }
    const a = answer() as Json
    change(a)
    expect(parseBoard(a)).toBeNull()
  })
})

describe('dish helpers', () => {
  const board = parseBoard(answer())!
  const order = board.orders[0]

  it('dishTitle hides the one-price variant "ราคาเดียว"', () => {
    expect(dishTitle(order.items[0])).toBe('ก๋วยเตี๋ยวไก่ตุ๋น พิเศษ')
    expect(dishTitle(order.items[1])).toBe('ชาไทย')
  })

  it('cancelledCount counts cancelled dishes', () => {
    expect(cancelledCount(order)).toBe(1)
  })

  it('wholeOrderTakeaway: a takeaway table, or every dish takeaway', () => {
    const mixed: KitchenOrder = order
    expect(wholeOrderTakeaway(mixed)).toBe(false)
    expect(wholeOrderTakeaway({ ...order, tableKind: 'takeaway' })).toBe(true)
    expect(wholeOrderTakeaway({ ...order, items: order.items.map((i) => ({ ...i, dining: 'takeaway' as const })) })).toBe(true)
    expect(wholeOrderTakeaway({ ...order, items: [] })).toBe(false)
  })
})

// T7.3 (part 1): kitchen_get_board returns customer_label (the takeaway
// customer's name, null for dine-in). The parser accepts it but does not
// carry it yet (the card shows it in part 2); the parse stays strict.
describe('parseBoard: customer_label (T7.3)', () => {
  it('accepts a name (string)', () => {
    const a = answer()
    Object.assign(order0(a), { table_kind: 'takeaway', customer_label: 'คุณเอ' })
    expect(parseBoard(a)).not.toBeNull()
  })

  it('accepts null', () => {
    expect(parseBoard(answer())).not.toBeNull()
  })

  it.each<[string, unknown]>([
    ['a number', 12],
    ['an object', { name: 'คุณเอ' }],
    ['an array', ['คุณเอ']],
    ['a boolean', true],
  ])('refuses customer_label as %s', (_, value) => {
    const a = answer()
    order0(a).customer_label = value
    expect(parseBoard(a)).toBeNull()
  })

  it('refuses an order without customer_label (exact keys)', () => {
    const a = answer()
    delete order0(a).customer_label
    expect(parseBoard(a)).toBeNull()
  })

  it('still refuses any other extra key', () => {
    const a = answer()
    order0(a).created_by_name = 'เด็กเสิร์ฟ 1'
    expect(parseBoard(a)).toBeNull()
  })

  it('carries the name into the order (T7.3 part 2: shown on the card)', () => {
    const a = answer()
    order0(a).customer_label = 'คุณเอ'
    expect(parseBoard(a)?.orders[0].customerLabel).toBe('คุณเอ')
  })
})

// T7.3 part 2 (Q6ก): the name on the card and in the undo bar.
describe('takeawayLabel / pressName (T7.3)', () => {
  it('a named takeaway: the name; the undo bar says "{table} · {name}"', () => {
    const o = { tableName: 'ห่อกลับ 2', tableKind: 'takeaway' as const, customerLabel: 'คุณเอ' }
    expect(takeawayLabel(o)).toBe('คุณเอ')
    expect(pressName(o)).toBe('ห่อกลับ 2 · คุณเอ')
  })

  it('dine-in, unnamed takeaway or no field: no name, the table name only', () => {
    expect(takeawayLabel({ tableKind: 'dine_in', customerLabel: 'คุณเอ' })).toBeNull()
    expect(takeawayLabel({ tableKind: 'takeaway', customerLabel: null })).toBeNull()
    expect(takeawayLabel({ tableKind: 'takeaway', customerLabel: '' })).toBeNull()
    expect(takeawayLabel({ tableKind: 'takeaway' })).toBeNull()
    expect(pressName({ tableName: 'โต๊ะ 3', tableKind: 'dine_in', customerLabel: null })).toBe('โต๊ะ 3')
  })
})
