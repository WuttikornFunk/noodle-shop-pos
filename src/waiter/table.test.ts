import { describe, expect, it } from 'vitest'
import {
  activeItems,
  canCancelRound,
  itemTitle,
  kitchenStarted,
  parseTable,
  roundFullyCancelled,
  roundHeading,
  targetState,
  voidedBox,
  type TableDoc,
} from './table'

// T7.1: waiter_get_table -> the table page /waiter/table/:tableId.

function item(over: Record<string, unknown> = {}) {
  return {
    order_item_id: 77,
    item_name: 'กะเพรา',
    variant_name: 'หมูสับ',
    options: ['ไข่ดาว'],
    quantity: 2,
    dining: 'dine_in',
    note: null,
    line_total: 90,
    cancelled: null,
    ...over,
  }
}

const CANCELLED = { reason: 'สั่งผิด', by_name: 'เด็กเสิร์ฟ 1', at: '2026-11-22T07:35:00Z', after_cooking: true }

function round(over: Record<string, unknown> = {}) {
  return {
    round: 1,
    order_id: 31,
    ordered_at: '2026-11-22T07:05:00Z',
    source: 'customer',
    ordered_by_name: null,
    kitchen_status: 'cooking',
    items: [item(), item({ order_item_id: 78, item_name: 'ชาไทย', variant_name: 'ราคาเดียว', options: [], quantity: 1, line_total: 25 })],
    ...over,
  }
}

function doc(over: Record<string, unknown> = {}, billOver: Record<string, unknown> | null = {}) {
  return {
    server_now: '2026-11-22T07:40:00Z',
    table: { table_id: 2, name: 'โต๊ะ 2', kind: 'dine_in' },
    bill:
      billOver === null
        ? null
        : { bill_id: 10, customer_label: null, opened_at: '2026-11-22T07:05:00Z', total: 115, rounds: [round()], payments: [], ...billOver },
    ...over,
  }
}

function parsed(data: unknown): TableDoc {
  const p = parseTable(data, 2)
  if (!p) throw new Error('fixture does not parse')
  return p
}

describe('parseTable (strict)', () => {
  it('reads a well-formed answer', () => {
    const p = parsed(doc({}, { rounds: [round({ items: [item({ cancelled: CANCELLED })] })] }))
    expect(p.serverNow).toBe(Date.parse('2026-11-22T07:40:00Z'))
    expect(p.table).toEqual({ tableId: 2, name: 'โต๊ะ 2', kind: 'dine_in' })
    expect(p.bill).toEqual({
      billId: 10,
      customerLabel: null,
      openedAt: Date.parse('2026-11-22T07:05:00Z'),
      total: 115,
      payments: [],
      rounds: [
        {
          round: 1,
          orderId: 31,
          orderedAt: Date.parse('2026-11-22T07:05:00Z'),
          source: 'customer',
          orderedByName: null,
          kitchenStatus: 'cooking',
          items: [
            {
              orderItemId: 77,
              itemName: 'กะเพรา',
              variantName: 'หมูสับ',
              options: ['ไข่ดาว'],
              quantity: 2,
              dining: 'dine_in',
              note: null,
              lineTotal: 90,
              cancelled: { reason: 'สั่งผิด', byName: 'เด็กเสิร์ฟ 1', at: Date.parse('2026-11-22T07:35:00Z'), afterCooking: true },
            },
          ],
        },
      ],
    })
  })

  it('no open bill -> bill null', () => {
    expect(parsed(doc({}, null)).bill).toBeNull()
  })

  it.each<[string, unknown]>([
    ['not an object', []],
    ['an extra top-level key', { ...doc(), payments: [] }],
    ['server_now not a time', doc({ server_now: 1 })],
    ['a table with an extra key', doc({ table: { table_id: 2, name: 'โต๊ะ 2', kind: 'dine_in', customer_label: 'x' } })],
    ['the answer of another table', doc({ table: { table_id: 3, name: 'โต๊ะ 3', kind: 'dine_in' } })],
    ['a bill with an extra key (closed_at)', doc({}, { closed_at: null })],
    ['a bill without total', { ...doc(), bill: { bill_id: 10, opened_at: '2026-11-22T07:05:00Z', rounds: [] } }],
    ['a negative total', doc({}, { total: -5 })],
    ['a total that is not an integer', doc({}, { total: 1.5 })],
    ['rounds not an array', doc({}, { rounds: null })],
    ['a round with an extra key (created_by_name)', doc({}, { rounds: [round({ created_by_name: 'x' })] })],
    ['an unknown source', doc({}, { rounds: [round({ source: 'robot' })] })],
    ['an unknown kitchen status', doc({}, { rounds: [round({ kitchen_status: 'burnt' })] })],
    ['rounds out of order', doc({}, { rounds: [round({ round: 2 }), round({ round: 1, order_id: 32 })] })],
    ['round numbers with a gap', doc({}, { rounds: [round({ round: 1 }), round({ round: 3, order_id: 32 })] })],
    ['the same order twice', doc({}, { rounds: [round({ round: 1 }), round({ round: 2 })] })],
    ['an item with an extra key (cancelled_by)', doc({}, { rounds: [round({ items: [item({ cancelled_by: 'uuid' })] })] })],
    ['an item without line_total', doc({}, { rounds: [round({ items: [{ ...item(), line_total: undefined }] })] })],
    ['a negative line_total', doc({}, { rounds: [round({ items: [item({ line_total: -1 })] })] })],
    ['quantity 0', doc({}, { rounds: [round({ items: [item({ quantity: 0 })] })] })],
    ['options not text', doc({}, { rounds: [round({ items: [item({ options: [1] })] })] })],
    ['an empty note', doc({}, { rounds: [round({ items: [item({ note: '' })] })] })],
    ['an unknown dining', doc({}, { rounds: [round({ items: [item({ dining: 'drive' })] })] })],
    ['the same item twice', doc({}, { rounds: [round({ items: [item(), item()] })] })],
    ['cancelled with an extra key', doc({}, { rounds: [round({ items: [item({ cancelled: { ...CANCELLED, cancelled_by: 'u' } })] })] })],
    ['cancelled without by_name', doc({}, { rounds: [round({ items: [item({ cancelled: { ...CANCELLED, by_name: undefined } })] })] })],
    ['cancelled with an empty reason', doc({}, { rounds: [round({ items: [item({ cancelled: { ...CANCELLED, reason: ' ' } })] })] })],
    ['cancelled = true (the customer shape)', doc({}, { rounds: [round({ items: [item({ cancelled: true })] })] })],
  ])('refuses %s', (_label, data) => {
    expect(parseTable(data, 2)).toBeNull()
  })
})

describe('round helpers', () => {
  const r = (items: unknown[], over: Record<string, unknown> = {}) =>
    parsed(doc({}, { rounds: [round({ items, ...over })] })).bill!.rounds[0]

  it('activeItems: the dishes not cancelled', () => {
    const x = r([item(), item({ order_item_id: 78, cancelled: CANCELLED })])
    expect(activeItems(x).map((i) => i.orderItemId)).toEqual([77])
  })

  it('"ยกเลิกทั้งรอบ" button only when at least 2 dishes are still active', () => {
    expect(canCancelRound(r([item(), item({ order_item_id: 78 })]))).toBe(true)
    expect(canCancelRound(r([item(), item({ order_item_id: 78 }), item({ order_item_id: 79, cancelled: CANCELLED })]))).toBe(true)
    expect(canCancelRound(r([item(), item({ order_item_id: 78, cancelled: CANCELLED })]))).toBe(false)
    expect(canCancelRound(r([item()]))).toBe(false)
    expect(canCancelRound(r([item({ cancelled: CANCELLED }), item({ order_item_id: 78, cancelled: CANCELLED })]))).toBe(false)
  })

  it('roundFullyCancelled: every dish cancelled', () => {
    expect(roundFullyCancelled(r([item({ cancelled: CANCELLED }), item({ order_item_id: 78, cancelled: CANCELLED })]))).toBe(true)
    expect(roundFullyCancelled(r([item({ cancelled: CANCELLED }), item({ order_item_id: 78 })]))).toBe(false)
  })

  it('C2 warning: the kitchen has started (kitchen status is not pending)', () => {
    expect(kitchenStarted(r([item()], { kitchen_status: 'pending' }))).toBe(false)
    expect(kitchenStarted(r([item()], { kitchen_status: 'cooking' }))).toBe(true)
    expect(kitchenStarted(r([item()], { kitchen_status: 'done' }))).toBe(true)
  })

  it('roundHeading: "รอบที่ N · สั่ง HH:MM · ลูกค้าสั่ง / พนักงานสั่ง" (Bangkok time)', () => {
    expect(roundHeading(r([item()]))).toBe('รอบที่ 1 · สั่ง 14:05 · ลูกค้าสั่ง')
    expect(roundHeading(r([item()], { source: 'staff', ordered_by_name: 'เด็กเสิร์ฟ 1' }))).toBe('รอบที่ 1 · สั่ง 14:05 · พนักงานสั่ง · เด็กเสิร์ฟ 1')
  })

  it('itemTitle hides "ราคาเดียว"', () => {
    const x = r([item(), item({ order_item_id: 78, item_name: 'ชาไทย', variant_name: 'ราคาเดียว' })])
    expect(x.items.map(itemTitle)).toEqual(['กะเพรา หมูสับ', 'ชาไทย'])
  })
})

describe('targetState (after "ตรวจสอบ": did the cancel happen?)', () => {
  const both = (cancelled: unknown) =>
    parsed(doc({}, { rounds: [round({ items: [item({ cancelled }), item({ order_item_id: 78, cancelled })] })] }))

  it('an item: cancelled / still active', () => {
    expect(targetState(both(CANCELLED), { kind: 'item', orderItemId: 77 })).toBe('cancelled')
    expect(targetState(both(null), { kind: 'item', orderItemId: 77 })).toBe('active')
  })

  it('a round: cancelled only when no dish is left active', () => {
    expect(targetState(both(CANCELLED), { kind: 'order', orderId: 31 })).toBe('cancelled')
    expect(targetState(both(null), { kind: 'order', orderId: 31 })).toBe('active')
    const half = parsed(doc({}, { rounds: [round({ items: [item({ cancelled: CANCELLED }), item({ order_item_id: 78 })] })] }))
    expect(targetState(half, { kind: 'order', orderId: 31 })).toBe('active')
  })

  it('gone: no open bill any more, or the dish / round is not in it', () => {
    expect(targetState(parsed(doc({}, null)), { kind: 'item', orderItemId: 77 })).toBe('gone')
    expect(targetState(both(null), { kind: 'item', orderItemId: 999 })).toBe('gone')
    expect(targetState(both(null), { kind: 'order', orderId: 999 })).toBe('gone')
  })
})

// T7.3 (part 1): waiter_get_table returns bill.customer_label. Accepted, not
// carried yet (part 2 shows it on the table page).
describe('parseTable: bill.customer_label (T7.3)', () => {
  it('accepts a name (string)', () => {
    const d = doc({ table: { table_id: 2, name: 'ห่อกลับ 1', kind: 'takeaway' } }, { customer_label: 'คุณเอ' })
    expect(parseTable(d, 2)).not.toBeNull()
  })

  it('accepts null', () => {
    expect(parseTable(doc({}, { customer_label: null }), 2)).not.toBeNull()
  })

  it.each<[string, unknown]>([
    ['a number', 12],
    ['an object', { name: 'คุณเอ' }],
  ])('refuses customer_label as %s', (_, value) => {
    expect(parseTable(doc({}, { customer_label: value }), 2)).toBeNull()
  })

  it('refuses a bill without customer_label (exact keys)', () => {
    const d = doc() as { bill: Record<string, unknown> }
    delete d.bill.customer_label
    expect(parseTable(d, 2)).toBeNull()
  })

  it('still refuses any other extra key on the bill', () => {
    expect(parseTable(doc({}, { created_by_name: 'x' }), 2)).toBeNull()
  })

  it('carries the name into the bill (T7.3 part 2: shown on the table page)', () => {
    expect(parseTable(doc({}, { customer_label: 'คุณเอ' }), 2)?.bill?.customerLabel).toBe('คุณเอ')
  })
})

// T7.4 (part 1): waiter_get_table returns round.ordered_by_name and
// bill.payments (docs/design/waiter-ui.md 11.3, 11.5). Accepted with exact
// keys and types, not carried yet (part 2 shows them on the table page).
const VOIDED = { reason: 'กดผิดโต๊ะ', by_name: 'ผู้จัดการ 1', at: '2026-11-22T08:20:00Z' }

function payment(over: Record<string, unknown> = {}) {
  return {
    method: 'cash',
    amount_due: 145,
    cash_received: 200,
    change_given: 55,
    received_by_name: 'เด็กเสิร์ฟ 1',
    received_at: '2026-11-22T08:10:00Z',
    voided: VOIDED,
    ...over,
  }
}

const TRANSFER = { method: 'transfer', cash_received: null, change_given: null }

describe('parseTable: round.ordered_by_name and bill.payments (T7.4)', () => {
  it('accepts a staff round with its name and voided cash / transfer payments', () => {
    const d = doc(
      {},
      {
        rounds: [round(), round({ round: 2, order_id: 32, source: 'staff', ordered_by_name: 'เด็กเสิร์ฟ 1', items: [item({ order_item_id: 79 })] })],
        payments: [payment(), payment({ ...TRANSFER, amount_due: 0, received_by_name: 'ผู้จัดการ 1' })],
      },
    )
    expect(parseTable(d, 2)).not.toBeNull()
  })

  it('accepts payments: [] (never paid)', () => {
    expect(parseTable(doc({}, { payments: [] }), 2)).not.toBeNull()
  })

  it('carries them (part 2): round.orderedByName and bill.payments, values as sent', () => {
    const p = parsed(
      doc({}, { rounds: [round({ source: 'staff', ordered_by_name: 'เด็กเสิร์ฟ 1' })], payments: [payment(), payment(TRANSFER)] }),
    )
    expect(Object.keys(p.bill!).sort()).toEqual(['billId', 'customerLabel', 'openedAt', 'payments', 'rounds', 'total'])
    expect(p.bill!.rounds[0].orderedByName).toBe('เด็กเสิร์ฟ 1')
    expect(p.bill!.payments).toEqual([
      {
        method: 'cash',
        amountDue: 145,
        cashReceived: 200,
        changeGiven: 55,
        receivedByName: 'เด็กเสิร์ฟ 1',
        receivedAt: Date.parse('2026-11-22T08:10:00Z'),
        voided: { reason: 'กดผิดโต๊ะ', byName: 'ผู้จัดการ 1', at: Date.parse('2026-11-22T08:20:00Z') },
      },
      {
        method: 'transfer',
        amountDue: 145,
        cashReceived: null,
        changeGiven: null,
        receivedByName: 'เด็กเสิร์ฟ 1',
        receivedAt: Date.parse('2026-11-22T08:10:00Z'),
        voided: { reason: 'กดผิดโต๊ะ', byName: 'ผู้จัดการ 1', at: Date.parse('2026-11-22T08:20:00Z') },
      },
    ])
  })

  it.each<[string, Record<string, unknown>]>([
    ['a round without ordered_by_name', (() => { const r: Record<string, unknown> = round(); delete r.ordered_by_name; return { rounds: [r] } })()],
    ['ordered_by_name a number', { rounds: [round({ source: 'staff', ordered_by_name: 7 })] }],
    ['ordered_by_name blank', { rounds: [round({ source: 'staff', ordered_by_name: ' ' })] }],
    ['a bill without payments', { payments: undefined }],
    ['payments not an array', { payments: {} }],
    ['payments null', { payments: null }],
    ['a payment that is not an object', { payments: ['x'] }],
    ['a payment with an extra key (id)', { payments: [payment({ id: 5 })] }],
    ['a payment with an extra key (received_by)', { payments: [payment({ received_by: 'uuid' })] }],
    ['a payment without received_by_name', { payments: [payment({ received_by_name: undefined })] }],
    ['an unknown method', { payments: [payment({ method: 'card' })] }],
    ['amount_due negative', { payments: [payment({ amount_due: -1 })] }],
    ['amount_due not an integer', { payments: [payment({ amount_due: 1.5 })] }],
    ['amount_due as text', { payments: [payment({ amount_due: '145' })] }],
    ['cash without cash_received', { payments: [payment({ cash_received: null })] }],
    ['cash without change_given', { payments: [payment({ change_given: null })] }],
    ['cash_received negative', { payments: [payment({ cash_received: -200 })] }],
    ['change_given not an integer', { payments: [payment({ change_given: 5.5 })] }],
    ['transfer with cash_received', { payments: [payment({ ...TRANSFER, cash_received: 200 })] }],
    ['transfer with change_given', { payments: [payment({ ...TRANSFER, change_given: 0 })] }],
    ['received_by_name blank', { payments: [payment({ received_by_name: '' })] }],
    ['received_at not a time', { payments: [payment({ received_at: 'x' })] }],
    ['voided = true', { payments: [payment({ voided: true })] }],
    ['voided with an extra key (voided_by)', { payments: [payment({ voided: { ...VOIDED, voided_by: 'uuid' } })] }],
    ['voided without by_name', { payments: [payment({ voided: { ...VOIDED, by_name: undefined } })] }],
    ['voided with a blank reason', { payments: [payment({ voided: { ...VOIDED, reason: ' ' } })] }],
    ['voided at not a time', { payments: [payment({ voided: { ...VOIDED, at: 12 } })] }],
    // design 11.5: an open bill never has a live payment (bills_guard)
    ['a payment not voided on the open bill', { payments: [payment({ voided: null })] }],
  ])('refuses %s', (_label, billOver) => {
    expect(parseTable(doc({}, billOver), 2)).toBeNull()
  })
})

// T7.4 part 2: the voided-payment box (docs/design/waiter-ui.md 11.1)
describe('voidedBox', () => {
  const box = (payments: unknown[], total = 115) => voidedBox(parsed(doc({}, { payments, total })).bill!)

  it('no payments: no box (the page stays as before)', () => {
    expect(box([])).toBeNull()
  })

  it('a voided cash payment: amount, received / change, who and when (Bangkok), reason; the total now', () => {
    expect(box([payment()], 205)).toEqual({
      heading: 'การรับเงินที่ถูกยกเลิก',
      rows: [
        {
          tag: 'ยกเลิกการรับเงิน',
          amount: 'เงินสด 145 บาท · รับ 200 · ทอน 55',
          receivedBy: 'รับเงินโดย เด็กเสิร์ฟ 1 · 15:10',
          voidedBy: 'ยกเลิกโดย ผู้จัดการ 1 · 15:20',
          reason: 'เหตุผล: กดผิดโต๊ะ',
        },
      ],
      footer: 'บิลนี้กลับมาเปิดแล้ว ต้องเก็บเงินใหม่ · ยอดรวมตอนนี้ 205 บาท',
    })
  })

  it('a transfer: no received / change', () => {
    expect(box([payment(TRANSFER)])?.rows[0].amount).toBe('โอน 145 บาท')
  })

  it('the amount when received and the total now are both shown as sent, equal or not (nothing compared)', () => {
    expect(box([payment()], 145)?.rows[0].amount).toBe('เงินสด 145 บาท · รับ 200 · ทอน 55')
    expect(box([payment()], 145)?.footer).toBe('บิลนี้กลับมาเปิดแล้ว ต้องเก็บเงินใหม่ · ยอดรวมตอนนี้ 145 บาท')
    expect(box([payment()], 90)?.footer).toBe('บิลนี้กลับมาเปิดแล้ว ต้องเก็บเงินใหม่ · ยอดรวมตอนนี้ 90 บาท')
  })

  it('voided twice: every payment, in the order the database sent (by time)', () => {
    const rows = box([
      payment({ received_by_name: 'เด็กเสิร์ฟ 1', voided: { ...VOIDED, reason: 'ทอนผิด' } }),
      payment({ ...TRANSFER, amount_due: 160, received_by_name: 'ผู้จัดการ 1', received_at: '2026-11-22T09:00:00Z', voided: { ...VOIDED, reason: 'โอนไม่เข้า', at: '2026-11-22T09:05:00Z' } }),
    ])?.rows
    expect(rows?.map((r) => [r.amount, r.receivedBy, r.voidedBy, r.reason])).toEqual([
      ['เงินสด 145 บาท · รับ 200 · ทอน 55', 'รับเงินโดย เด็กเสิร์ฟ 1 · 15:10', 'ยกเลิกโดย ผู้จัดการ 1 · 15:20', 'เหตุผล: ทอนผิด'],
      ['โอน 160 บาท', 'รับเงินโดย ผู้จัดการ 1 · 16:00', 'ยกเลิกโดย ผู้จัดการ 1 · 16:05', 'เหตุผล: โอนไม่เข้า'],
    ])
  })

  it('roundHeading: a customer round has no name', () => {
    const r0 = parsed(doc({}, { rounds: [round()] })).bill!.rounds[0]
    expect(roundHeading(r0)).toBe('รอบที่ 1 · สั่ง 14:05 · ลูกค้าสั่ง')
  })
})
