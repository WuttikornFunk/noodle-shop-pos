import { describe, expect, it } from 'vitest'
import { parseTables, tableCards } from './tables'

// T7.1: waiter_get_tables -> the table cards of /waiter.
// Times are in the shop's zone (Asia/Bangkok, UTC+7) whatever the phone says.

function bill(over: Record<string, unknown> = {}) {
  return {
    bill_id: 10,
    customer_label: null,
    opened_at: '2026-11-22T07:05:00Z', // 14:05 Bangkok
    total: 145,
    active_dishes: 4,
    cancelled_dishes: 1,
    orders: { pending: 1, cooking: 1, done: 0 },
    last_ordered_at: '2026-11-22T07:32:00Z', // 14:32
    ...over,
  }
}

function table(over: Record<string, unknown> = {}) {
  return { table_id: 2, name: 'โต๊ะ 2', kind: 'dine_in', bill: bill(), ...over }
}

function doc(tables: unknown[]) {
  return { server_now: '2026-11-22T07:40:00Z', tables }
}

describe('parseTables (strict: anything not exactly the agreed shape is refused)', () => {
  it('reads a well-formed answer', () => {
    const parsed = parseTables(doc([table(), table({ table_id: 3, name: 'โต๊ะ 3', bill: null })]))
    expect(parsed).toEqual({
      serverNow: Date.parse('2026-11-22T07:40:00Z'),
      tables: [
        {
          tableId: 2,
          name: 'โต๊ะ 2',
          kind: 'dine_in',
          bill: {
            billId: 10,
            customerLabel: null,
            openedAt: Date.parse('2026-11-22T07:05:00Z'),
            total: 145,
            activeDishes: 4,
            cancelledDishes: 1,
            orders: { pending: 1, cooking: 1, done: 0 },
            lastOrderedAt: Date.parse('2026-11-22T07:32:00Z'),
          },
        },
        { tableId: 3, name: 'โต๊ะ 3', kind: 'dine_in', bill: null },
      ],
    })
  })

  it('an empty list is fine', () => {
    expect(parseTables(doc([]))?.tables).toEqual([])
  })

  it.each<[string, unknown]>([
    ['not an object', 'x'],
    ['null', null],
    ['an extra top-level key', { ...doc([]), extra: 1 }],
    ['server_now missing', { tables: [] }],
    ['server_now not a time', { server_now: 'soon', tables: [] }],
    ['tables not an array', { server_now: '2026-11-22T07:40:00Z', tables: {} }],
    ['a table with an extra key (e.g. customer_label)', doc([table({ customer_label: 'คุณลับ' })])],
    ['a table without bill', doc([{ table_id: 2, name: 'โต๊ะ 2', kind: 'dine_in' }])],
    ['an unknown kind', doc([table({ kind: 'bar' })])],
    ['an empty name', doc([table({ name: ' ' })])],
    ['table_id not a positive integer', doc([table({ table_id: 0 })])],
    ['the same table twice', doc([table(), table()])],
    ['a bill with an extra key (e.g. payments)', doc([table({ bill: { ...bill(), payments: [] } })])],
    ['a negative total', doc([table({ bill: bill({ total: -1 }) })])],
    ['a total that is not an integer', doc([table({ bill: bill({ total: 14.5 }) })])],
    ['a total as text', doc([table({ bill: bill({ total: '145' }) })])],
    ['a negative dish count', doc([table({ bill: bill({ active_dishes: -1 }) })])],
    ['orders with an extra key', doc([table({ bill: bill({ orders: { pending: 0, cooking: 0, done: 0, x: 1 } }) })])],
    ['orders missing a status', doc([table({ bill: bill({ orders: { pending: 0, cooking: 0 } }) })])],
    ['opened_at not a time', doc([table({ bill: bill({ opened_at: 'x' }) })])],
  ])('refuses %s', (_label, data) => {
    expect(parseTables(data)).toBeNull()
  })

  it('last_ordered_at may be null (a bill without orders)', () => {
    expect(parseTables(doc([table({ bill: bill({ last_ordered_at: null }) })]))?.tables[0].bill?.lastOrderedAt).toBeNull()
  })
})

describe('tableCards (what each card shows)', () => {
  function cards(tables: unknown[]) {
    const parsed = parseTables(doc(tables))
    if (!parsed) throw new Error('fixture does not parse')
    return tableCards(parsed)
  }

  it('one card per table with an open bill, in the order of the answer; tables without a bill are hidden', () => {
    const result = cards([
      table({ table_id: 1, name: 'โต๊ะ 1', bill: null }),
      table({ table_id: 2, name: 'โต๊ะ 2' }),
      table({ table_id: 7, name: 'ห่อกลับ 1', kind: 'takeaway' }),
    ])
    expect(result.map((c) => c.name)).toEqual(['โต๊ะ 2', 'ห่อกลับ 1'])
    expect(result.map((c) => c.tableId)).toEqual([2, 7])
  })

  it('the card texts: total from the database, dishes, cancelled, Thai times', () => {
    const [c] = cards([table()])
    expect(c).toMatchObject({
      takeaway: false,
      totalText: '145 บาท',
      dishesText: '4 ชิ้น',
      cancelledText: 'ยกเลิก 1',
      timeText: 'เปิดบิล 14:05 · สั่งล่าสุด 14:32',
    })
  })

  it('"ห่อกลับ" tag for a takeaway table', () => {
    expect(cards([table({ kind: 'takeaway' })])[0].takeaway).toBe(true)
  })

  it('no "ยกเลิก N" when nothing is cancelled', () => {
    expect(cards([table({ bill: bill({ cancelled_dishes: 0 }) })])[0].cancelledText).toBeNull()
  })

  it('chips only for the statuses that are not 0, in the order รอทำ, กำลังทำ, เสร็จ', () => {
    expect(cards([table({ bill: bill({ orders: { pending: 1, cooking: 0, done: 2 } }) })])[0].chips).toEqual([
      { status: 'pending', text: 'รอทำ 1' },
      { status: 'done', text: 'เสร็จ 2' },
    ])
    expect(cards([table({ bill: bill({ orders: { pending: 0, cooking: 3, done: 0 } }) })])[0].chips).toEqual([
      { status: 'cooking', text: 'กำลังทำ 3' },
    ])
    expect(cards([table({ bill: bill({ orders: { pending: 0, cooking: 0, done: 0 } }) })])[0].chips).toEqual([])
  })

  it('the total is shown as the database sent it (never recomputed)', () => {
    expect(cards([table({ bill: bill({ total: 0, active_dishes: 0, cancelled_dishes: 2 }) })])[0].totalText).toBe('0 บาท')
    expect(cards([table({ bill: bill({ total: 1234 }) })])[0].totalText).toBe('1234 บาท')
  })

  it('no "สั่งล่าสุด" when last_ordered_at is null', () => {
    expect(cards([table({ bill: bill({ last_ordered_at: null }) })])[0].timeText).toBe('เปิดบิล 14:05')
  })

  it('times after midnight UTC are still the Bangkok clock', () => {
    const [c] = cards([table({ bill: bill({ opened_at: '2026-11-22T17:30:00Z', last_ordered_at: '2026-11-22T17:45:00Z' }) })])
    expect(c.timeText).toBe('เปิดบิล 00:30 · สั่งล่าสุด 00:45')
  })
})

// T7.3 (part 1): waiter_get_tables returns bill.customer_label (the takeaway
// customer's name, null for dine-in). Accepted, not carried yet (part 2).
describe('parseTables: bill.customer_label (T7.3)', () => {
  it('accepts a name (string)', () => {
    expect(parseTables(doc([table({ kind: 'takeaway', bill: bill({ customer_label: 'คุณเอ' }) })]))).not.toBeNull()
  })

  it('accepts null', () => {
    expect(parseTables(doc([table({ bill: bill({ customer_label: null }) })]))).not.toBeNull()
  })

  it.each<[string, unknown]>([
    ['a number', 12],
    ['an object', { name: 'คุณเอ' }],
    ['an array', ['คุณเอ']],
  ])('refuses customer_label as %s', (_, value) => {
    expect(parseTables(doc([table({ bill: bill({ customer_label: value }) })]))).toBeNull()
  })

  it('refuses a bill without customer_label (exact keys)', () => {
    const rest: Record<string, unknown> = bill()
    delete rest.customer_label
    expect(parseTables(doc([table({ bill: rest })]))).toBeNull()
  })

  it('still refuses any other extra key on the bill', () => {
    expect(parseTables(doc([table({ bill: bill({ received_by_name: 'x' }) })]))).toBeNull()
  })

  it('carries the name into the bill (T7.3 part 2: shown on the card)', () => {
    const t = parseTables(doc([table({ kind: 'takeaway', bill: bill({ customer_label: 'คุณเอ' }) })]))
    expect(t?.tables[0].bill?.customerLabel).toBe('คุณเอ')
  })
})

describe('tableCards: the name of a takeaway customer (T7.3)', () => {
  it('a named takeaway bill -> label; dine-in -> null', () => {
    const doc = parseTables(
      doc2([
        table({ table_id: 7, name: 'ห่อกลับ 1', kind: 'takeaway', bill: bill({ customer_label: 'คุณเอ' }) }),
        table({ table_id: 2, name: 'โต๊ะ 2' }),
      ]),
    )
    if (!doc) throw new Error('fixture does not parse')
    expect(tableCards(doc).map((c) => [c.name, c.label])).toEqual([
      ['ห่อกลับ 1', 'คุณเอ'],
      ['โต๊ะ 2', null],
    ])
  })
})

function doc2(tables: unknown[]) {
  return doc(tables)
}
