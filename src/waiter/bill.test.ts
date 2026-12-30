import { describe, expect, it } from 'vitest'
import { formatClock } from '../kitchen/clock'
import { arrivalBar, billPath, billView, livePayment, paidByOtherAlert, parseBillDoc, parseBillId, type BillDoc } from './bill'

// T7.5 part 2: waiter_get_bill -> the bill page /waiter/bill/:billId
// (docs/design/waiter-ui.md 12.5). Strict as parseTable: exact keys, the
// rounds and payments of waiter_get_table's shape, and the status rules of
// bills_guard (open: no live payment; paid: exactly one; cancelled: none).

const RECEIVED = '2026-11-28T08:10:00Z'
const VOIDED = { reason: 'ทอนผิด', by_name: 'ผู้จัดการ 1', at: '2026-11-28T08:05:00Z' }

function item(over: Record<string, unknown> = {}) {
  return {
    order_item_id: 77,
    item_name: 'กะเพรา',
    variant_name: 'หมูสับ',
    options: [],
    quantity: 2,
    dining: 'dine_in',
    note: null,
    line_total: 180,
    cancelled: null,
    ...over,
  }
}

function round(over: Record<string, unknown> = {}) {
  return {
    round: 1,
    order_id: 31,
    ordered_at: '2026-11-28T07:05:00Z',
    source: 'staff',
    ordered_by_name: 'เด็กเสิร์ฟ 1',
    kitchen_status: 'done',
    items: [item(), item({ order_item_id: 78, item_name: 'ชาไทย', variant_name: 'ราคาเดียว', quantity: 1, line_total: 25 })],
    ...over,
  }
}

function payment(over: Record<string, unknown> = {}) {
  return {
    method: 'cash',
    amount_due: 205,
    cash_received: 500,
    change_given: 295,
    received_by_name: 'เด็กเสิร์ฟ 1',
    received_at: RECEIVED,
    voided: null,
    ...over,
  }
}

function raw(billOver: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  const bill: Record<string, unknown> = {
    bill_id: 9,
    status: 'paid',
    customer_label: null,
    opened_at: '2026-11-28T07:05:00Z',
    closed_at: RECEIVED,
    total: 205,
    rounds: [round()],
    payments: [payment()],
    ...billOver,
  }
  // T7.5 fix: received_by_me true for a paid bill (we received it), null otherwise, unless given
  if (!Object.hasOwn(billOver, 'received_by_me')) bill.received_by_me = bill.status === 'paid' ? true : null
  return {
    server_now: '2026-11-28T08:11:00Z',
    table: { table_id: 2, name: 'โต๊ะ 2', kind: 'dine_in' },
    bill,
    ...over,
  }
}

function parsed(data: unknown): BillDoc {
  const p = parseBillDoc(data, 9)
  if (!p) throw new Error('fixture does not parse')
  return p
}

describe('parseBillId / billPath', () => {
  it.each([
    ['1', 1],
    ['9', 9],
    ['123456789012345', 123456789012345],
  ])('%j -> %d', (s, n) => {
    expect(parseBillId(s)).toBe(n)
  })

  it.each([undefined, '', '0', '-1', '1.5', 'abc', '01', '1e3', '99999999999999999999'])('%j -> null', (s) => {
    expect(parseBillId(s)).toBeNull()
  })

  it('billPath', () => {
    expect(billPath(9)).toBe('/waiter/bill/9')
  })
})

describe('parseBillDoc (strict)', () => {
  it('a paid bill: values as sent', () => {
    const p = parsed(raw())
    expect(p.serverNow).toBe(Date.parse('2026-11-28T08:11:00Z'))
    expect(p.table).toEqual({ tableId: 2, name: 'โต๊ะ 2', kind: 'dine_in' })
    expect(p.bill.billId).toBe(9)
    expect(p.bill.status).toBe('paid')
    expect(p.bill.customerLabel).toBeNull()
    expect(p.bill.closedAt).toBe(Date.parse(RECEIVED))
    expect(p.bill.total).toBe(205)
    expect(p.bill.rounds).toHaveLength(1)
    expect(p.bill.rounds[0].orderedByName).toBe('เด็กเสิร์ฟ 1')
    expect(p.bill.rounds[0].items.map((i) => i.lineTotal)).toEqual([180, 25])
    expect(p.bill.payments).toEqual([
      {
        method: 'cash',
        amountDue: 205,
        cashReceived: 500,
        changeGiven: 295,
        receivedByName: 'เด็กเสิร์ฟ 1',
        receivedAt: Date.parse(RECEIVED),
        voided: null,
      },
    ])
  })

  it('a paid bill after a void: the voided one and the live one', () => {
    const p = parsed(raw({ payments: [payment({ voided: VOIDED, received_by_name: 'ผู้จัดการ 1' }), payment()] }))
    expect(p.bill.payments.map((x) => x.voided?.reason ?? null)).toEqual(['ทอนผิด', null])
  })

  it('a paid transfer: no cash, no change', () => {
    const p = parsed(raw({ payments: [payment({ method: 'transfer', cash_received: null, change_given: null })] }))
    expect(p.bill.payments[0]).toMatchObject({ method: 'transfer', cashReceived: null, changeGiven: null })
  })

  it('an open bill (no closed_at, no live payment)', () => {
    const p = parsed(raw({ status: 'open', closed_at: null, payments: [] }))
    expect(p.bill.status).toBe('open')
    expect(p.bill.closedAt).toBeNull()
  })

  it('an open bill voided back: only voided payments', () => {
    expect(parsed(raw({ status: 'open', closed_at: null, payments: [payment({ voided: VOIDED })] })).bill.payments).toHaveLength(1)
  })

  it('a cancelled bill', () => {
    expect(parsed(raw({ status: 'cancelled', payments: [] })).bill.status).toBe('cancelled')
  })

  it('a takeaway bill keeps its label; no rounds is fine', () => {
    const p = parsed(raw({ customer_label: 'คุณเอ', rounds: [], status: 'cancelled', payments: [] }, {
      table: { table_id: 2, name: 'ห่อกลับ 1', kind: 'takeaway' },
    }))
    expect(p.bill.customerLabel).toBe('คุณเอ')
    expect(p.table.kind).toBe('takeaway')
  })

  it.each([
    ['null', null],
    ['an extra top key', raw({}, { bill_ids: [] })],
    ['bill null', raw({}, { bill: null })],
    ['another bill id', raw({ bill_id: 10 })],
    ['a missing bill key', (() => { const r = raw(); delete (r.bill as Record<string, unknown>).closed_at; return r })()],
    ['an extra bill key', raw({ cancel_reason: 'x' })],
    ['an unknown status', raw({ status: 'void' })],
    ['paid without closed_at', raw({ closed_at: null })],
    ['open with closed_at', raw({ status: 'open', payments: [] })],
    ['paid without a payment', raw({ payments: [] })],
    ['paid with only a voided payment', raw({ payments: [payment({ voided: VOIDED })] })],
    ['paid with two live payments', raw({ payments: [payment(), payment()] })],
    ['open with a live payment', raw({ status: 'open', closed_at: null })],
    ['cancelled with a live payment', raw({ status: 'cancelled' })],
    ['total as text', raw({ total: '205' })],
    ['a payment with an extra key', raw({ payments: [payment({ payment_id: 1 })] })],
    ['a cash payment without change', raw({ payments: [payment({ change_given: null })] })],
    ['a transfer with change', raw({ payments: [payment({ method: 'transfer', cash_received: null })] })],
    ['voided without a reason', raw({ status: 'open', closed_at: null, payments: [payment({ voided: { by_name: 'x', at: RECEIVED } })] })],
    ['rounds out of order', raw({ rounds: [round({ round: 2 })] })],
    ['a round with an extra key', raw({ rounds: [round({ created_by: 'x' })] })],
    ['a bad table', raw({}, { table: { table_id: 2, name: 'โต๊ะ 2', kind: 'bar' } })],
    ['a bad server_now', raw({}, { server_now: 'soon' })],
  ])('%s -> null', (_label, data) => {
    expect(parseBillDoc(data, 9)).toBeNull()
  })
})

describe('livePayment', () => {
  it('the payment with voided null', () => {
    const p = parsed(raw({ payments: [payment({ voided: VOIDED, received_by_name: 'ผู้จัดการ 1' }), payment()] }))
    expect(livePayment(p)?.receivedByName).toBe('เด็กเสิร์ฟ 1')
  })

  it('none on an open or cancelled bill', () => {
    expect(livePayment(parsed(raw({ status: 'cancelled', payments: [] })))).toBeNull()
  })
})

describe('billView (12.5)', () => {
  const clock = formatClock(Date.parse(RECEIVED))

  it('paid in cash: the tag, the closing time, the change big, the line and the receiver', () => {
    expect(billView(parsed(raw()))).toEqual({
      status: 'paid',
      tag: 'ชำระแล้ว',
      closed: `ปิดบิล ${clock}`,
      change: '295 บาท',
      amount: 'เงินสด 205 บาท · รับ 500 · ทอน 295',
      receivedBy: `รับเงินโดย เด็กเสิร์ฟ 1 · ${clock}`,
      voided: [],
    })
  })

  it('change 0 is still shown', () => {
    expect(billView(parsed(raw({ payments: [payment({ cash_received: 205, change_given: 0 })] }))).change).toBe('0 บาท')
  })

  it('paid by transfer: no change box', () => {
    const v = billView(parsed(raw({ payments: [payment({ method: 'transfer', cash_received: null, change_given: null })] })))
    expect(v.change).toBeNull()
    expect(v.amount).toBe('โอน 205 บาท')
  })

  it('paid after a void: the voided payment in the box of 11.1 (without the "reopened" line)', () => {
    const v = billView(parsed(raw({ payments: [payment({ voided: VOIDED, received_by_name: 'ผู้จัดการ 1' }), payment()] })))
    expect(v.voided).toEqual([
      {
        tag: 'ยกเลิกการรับเงิน',
        amount: 'เงินสด 205 บาท · รับ 500 · ทอน 295',
        receivedBy: `รับเงินโดย ผู้จัดการ 1 · ${clock}`,
        voidedBy: `ยกเลิกโดย ผู้จัดการ 1 · ${formatClock(Date.parse(VOIDED.at))}`,
        reason: 'เหตุผล: ทอนผิด',
      },
    ])
    expect(v.receivedBy).toBe(`รับเงินโดย เด็กเสิร์ฟ 1 · ${clock}`)
  })

  it('cancelled: the red tag only, no reason (Q8ก)', () => {
    const v = billView(parsed(raw({ status: 'cancelled', payments: [] })))
    expect(v).toEqual({
      status: 'cancelled',
      tag: 'บิลถูกยกเลิก',
      closed: `ปิดบิล ${clock}`,
      change: null,
      amount: null,
      receivedBy: null,
      voided: [],
    })
  })

  it('open: not paid yet, no closing time', () => {
    const v = billView(parsed(raw({ status: 'open', closed_at: null, payments: [] })))
    expect(v).toMatchObject({ status: 'open', tag: 'ยังไม่ได้ชำระ', closed: null, change: null, amount: null, receivedBy: null })
  })
})

describe('arrivalBar: how the page was reached (12.3, 12.4)', () => {
  it('after our own payment: "รับเงินแล้ว"', () => {
    expect(arrivalBar('paid', parsed(raw()))).toBe('รับเงินแล้ว')
  })

  it('after "ตรวจสอบ", received by us (the answer was lost): the green bar says it was saved', () => {
    expect(arrivalBar('checked', parsed(raw()))).toBe('รับเงินแล้ว (คำตอบหายระหว่างส่ง แต่บันทึกสำเร็จ)')
  })

  it('after "ตรวจสอบ", received by someone else: no green bar (the orange box says it)', () => {
    const p = parsed(raw({ payments: [payment({ received_by_name: 'ผู้จัดการ 1' })], received_by_me: false }))
    expect(arrivalBar('checked', p)).toBeNull()
  })

  it('opened directly, or the bill is not paid (any more): no bar', () => {
    expect(arrivalBar(null, parsed(raw()))).toBeNull()
    expect(arrivalBar('paid', parsed(raw({ status: 'open', closed_at: null, payments: [] })))).toBeNull()
    expect(arrivalBar('checked', parsed(raw({ status: 'cancelled', payments: [] })))).toBeNull()
  })
})

// T7.5 fix (owner, 28 Nov 2026): received_by_me says whether WE received the
// live payment. Only then is the big change shown; otherwise an orange box
// says who received it, and the amounts stay in the small line of 11.1.
describe('received_by_me (strict)', () => {
  it('paid: true or false as sent; open / cancelled: null', () => {
    expect(parsed(raw()).bill.receivedByMe).toBe(true)
    expect(parsed(raw({ received_by_me: false })).bill.receivedByMe).toBe(false)
    expect(parsed(raw({ status: 'open', closed_at: null, payments: [] })).bill.receivedByMe).toBeNull()
    expect(parsed(raw({ status: 'cancelled', payments: [] })).bill.receivedByMe).toBeNull()
  })

  it.each([
    ['paid with null', raw({ received_by_me: null })],
    ['paid with a text', raw({ received_by_me: 'true' })],
    ['paid with 1', raw({ received_by_me: 1 })],
    ['open with true', raw({ status: 'open', closed_at: null, payments: [], received_by_me: true })],
    ['open (voided back) with false', raw({ status: 'open', closed_at: null, payments: [payment({ voided: VOIDED })], received_by_me: false })],
    ['cancelled with false', raw({ status: 'cancelled', payments: [], received_by_me: false })],
    ['the key missing', (() => { const r = raw(); delete (r.bill as Record<string, unknown>).received_by_me; return r })()],
  ])('%s -> null (could not load)', (_label, data) => {
    expect(parseBillDoc(data, 9)).toBeNull()
  })
})

describe('the bill page when someone else received the money', () => {
  const clock = formatClock(Date.parse(RECEIVED))
  const other = () => parsed(raw({ payments: [payment({ received_by_name: 'ผู้จัดการ 1' })], received_by_me: false }))

  it('no big change; the small line and the receiver stay', () => {
    const v = billView(other())
    expect(v.change).toBeNull()
    expect(v.amount).toBe('เงินสด 205 บาท · รับ 500 · ทอน 295')
    expect(v.receivedBy).toBe(`รับเงินโดย ผู้จัดการ 1 · ${clock}`)
    expect(v.tag).toBe('ชำระแล้ว')
  })

  it('the orange box: who and when, do not take or give change again', () => {
    expect(paidByOtherAlert(other())).toBe(`ผู้จัดการ 1 รับเงินโต๊ะนี้ไปแล้ว · ${clock} ไม่ต้องรับหรือทอนเงินซ้ำ`)
  })

  it('no orange box when we received it, or the bill is not paid', () => {
    expect(paidByOtherAlert(parsed(raw()))).toBeNull()
    expect(paidByOtherAlert(parsed(raw({ status: 'cancelled', payments: [] })))).toBeNull()
    expect(paidByOtherAlert(parsed(raw({ status: 'open', closed_at: null, payments: [] })))).toBeNull()
  })

  it("the same rule however the page is reached: no green bar for someone else's payment", () => {
    for (const arrived of ['paid', 'checked', null] as const) expect(arrivalBar(arrived, other())).toBeNull()
  })

  it('a paid transfer received by us: no change box either way (as before)', () => {
    const v = billView(parsed(raw({ payments: [payment({ method: 'transfer', cash_received: null, change_given: null })] })))
    expect(v.change).toBeNull()
  })
})
