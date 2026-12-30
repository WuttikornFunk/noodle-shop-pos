import { describe, expect, it } from 'vitest'
import {
  CASH_MAX_DIGITS,
  PAY_TIMEOUT_MS,
  PREVIEW_DELAY_MS,
  QUICK_CASH,
  cashDigits,
  checkOutcome,
  classifyPayResult,
  classifyPreviewError,
  parseCash,
  parsePreview,
} from './cash'
import type { BillDoc, BillPayment } from './bill'

// T7.5 part 2: the cash sheet's pure functions (docs/design/waiter-ui.md
// 12.2-12.4). Every amount is the database's; these functions only read the
// cash box, check the shape of the answers and say what happened.

describe('constants (12.2)', () => {
  it('6 digits, 300 ms preview delay, 20 s to record, shortcuts 100 / 500 / 1000', () => {
    expect(CASH_MAX_DIGITS).toBe(6)
    expect(PREVIEW_DELAY_MS).toBe(300)
    expect(PAY_TIMEOUT_MS).toBe(20_000)
    expect(QUICK_CASH).toEqual([100, 500, 1000])
  })
})

describe('cashDigits: what the cash box keeps', () => {
  it.each([
    ['500', '500'],
    ['', ''],
    ['5a0', '50'],
    ['1,000', '1000'],
    ['12.5', '125'],
    ['-20', '20'],
    [' 1 2 ', '12'],
    ['๑๒๓', ''],
    ['1234567', '123456'],
    ['0', '0'],
    ['007', '007'],
  ])('%j -> %j', (raw, kept) => {
    expect(cashDigits(raw)).toBe(kept)
  })
})

describe('parseCash: the cash box as a whole number of baht', () => {
  it.each([
    ['500', 500],
    ['0', 0],
    ['007', 7],
    ['999999', 999999],
  ])('%j -> %d', (text, n) => {
    expect(parseCash(text)).toBe(n)
  })

  it.each(['', ' ', '1234567', '12.5', '-1', '1e3', 'abc', '๑๒'])('%j -> null (cannot confirm)', (text) => {
    expect(parseCash(text)).toBeNull()
  })
})

describe('parsePreview: waiter_preview_cash, strict', () => {
  const enough = { amount_due: 205, cash_received: 500, enough: true, change_given: 295, short_by: null }
  const short = { amount_due: 205, cash_received: 100, enough: false, change_given: null, short_by: 105 }

  it('enough: the values as sent', () => {
    expect(parsePreview(enough, 500)).toEqual({
      amountDue: 205,
      cashReceived: 500,
      enough: true,
      changeGiven: 295,
      shortBy: null,
    })
  })

  it('exact: change 0', () => {
    expect(parsePreview({ ...enough, cash_received: 205, change_given: 0 }, 205)?.changeGiven).toBe(0)
  })

  it('not enough: short_by as sent', () => {
    expect(parsePreview(short, 100)).toEqual({
      amountDue: 205,
      cashReceived: 100,
      enough: false,
      changeGiven: null,
      shortBy: 105,
    })
  })

  it('a 0-baht bill: 0 received, change 0', () => {
    expect(parsePreview({ amount_due: 0, cash_received: 0, enough: true, change_given: 0, short_by: null }, 0)).toEqual({
      amountDue: 0,
      cashReceived: 0,
      enough: true,
      changeGiven: 0,
      shortBy: null,
    })
  })

  it('an answer for another amount is not used (the box changed meanwhile)', () => {
    expect(parsePreview(enough, 1000)).toBeNull()
  })

  it.each([
    ['null', null],
    ['an array', [enough]],
    ['a missing key', { amount_due: 205, cash_received: 500, enough: true, change_given: 295 }],
    ['an extra key', { ...enough, payment_id: 1 }],
    ['amount_due as text', { ...enough, amount_due: '205' }],
    ['amount_due negative', { ...enough, amount_due: -1 }],
    ['amount_due with decimals', { ...enough, amount_due: 205.5 }],
    ['enough as text', { ...enough, enough: 'true' }],
    ['enough without change', { ...enough, change_given: null }],
    ['enough with short_by', { ...enough, short_by: 0 }],
    ['change negative', { ...enough, change_given: -5 }],
    ['not enough with change', { ...short, change_given: 0 }],
    ['not enough without short_by', { ...short, short_by: null }],
    ['short_by 0', { ...short, short_by: 0 }],
    ['short_by with decimals', { ...short, short_by: 1.5 }],
  ])('%s -> null', (_label, data) => {
    expect(parsePreview(data, 500)).toBeNull()
  })
})

describe('classifyPreviewError', () => {
  it.each([
    [{ code: 'P0001', message: 'bill_not_open' }, 'bill_closed'],
    [{ code: 'P0001', message: 'bill_not_found' }, 'bill_closed'],
    [{ code: 'P0001', message: 'staff_not_allowed' }, 'not_allowed'],
    [{ code: '22023', message: 'invalid_cash_received' }, 'failed'],
    [{ code: 'P0001', message: 'something_else' }, 'failed'],
    [{ message: 'TypeError: Failed to fetch' }, 'failed'],
    [{ message: 'AbortError' }, 'failed'],
  ] as const)('%j -> %s', (err, kind) => {
    expect(classifyPreviewError(err)).toBe(kind)
  })
})

describe('classifyPayResult: staff_record_payment (12.3)', () => {
  const row = { payment_id: 41, amount_due: 205, change_given: 295 }

  it('one row with a whole change -> ok, the change as sent (no payment id kept)', () => {
    expect(classifyPayResult({ data: [row], error: null })).toEqual({ kind: 'ok', amountDue: 205, changeGiven: 295 })
  })

  it('change 0 is ok', () => {
    expect(classifyPayResult({ data: [{ ...row, change_given: 0 }], error: null })).toEqual({
      kind: 'ok',
      amountDue: 205,
      changeGiven: 0,
    })
  })

  it.each([
    [{ code: 'P0001', message: 'bill_total_changed' }, 'total_changed'],
    [{ code: 'P0001', message: 'cash_insufficient' }, 'cash_insufficient'],
    [{ code: 'P0001', message: 'staff_not_allowed' }, 'not_allowed'],
  ] as const)('%j -> %s', (error, kind) => {
    expect(classifyPayResult({ data: null, error }).kind).toBe(kind)
  })

  it.each([
    ['bill_not_open (paid by another device, or by us with the answer lost)', { code: 'P0001', message: 'bill_not_open' }],
    ['bill_not_found', { code: 'P0001', message: 'bill_not_found' }],
    ['an unknown code', { code: 'P0001', message: 'other' }],
    ['invalid_cash_received', { code: '22023', message: 'invalid_cash_received' }],
    ['invalid_expected_total', { code: '22023', message: 'invalid_expected_total' }],
    ['no network', { message: 'TypeError: Failed to fetch' }],
    ['the 20 s timeout', { message: 'AbortError: signal timed out' }],
    ['a server error', { code: '500', message: 'Internal Server Error' }],
  ])('%s -> unsure', (_label, error) => {
    expect(classifyPayResult({ data: null, error }).kind).toBe('unsure')
  })

  it.each([
    ['no data', null],
    ['an empty array', []],
    ['two rows', [row, row]],
    ['an object, not an array', row],
    ['a missing key', [{ payment_id: 41, amount_due: 205 }]],
    ['an extra key', [{ ...row, received_by: 'x' }]],
    ['change null (a transfer)', [{ ...row, change_given: null }]],
    ['change negative', [{ ...row, change_given: -1 }]],
    ['change as text', [{ ...row, change_given: '295' }]],
    ['amount_due negative', [{ ...row, amount_due: -1 }]],
    ['payment_id 0', [{ ...row, payment_id: 0 }]],
  ])('a garbled answer (%s) -> unsure, never "paid"', (_label, data) => {
    expect(classifyPayResult({ data, error: null }).kind).toBe('unsure')
  })
})

describe('checkOutcome: "ตรวจสอบ" through waiter_get_bill (12.4)', () => {
  const at = Date.parse('2026-11-28T08:10:00Z')
  function payment(voided: BillPayment['voided'], name = 'ผู้จัดการ 1'): BillPayment {
    return {
      method: 'cash',
      amountDue: 205,
      cashReceived: 500,
      changeGiven: 295,
      receivedByName: name,
      receivedAt: at,
      voided,
    }
  }
  function doc(status: 'open' | 'paid' | 'cancelled', payments: BillPayment[]): BillDoc {
    return {
      serverNow: at,
      table: { tableId: 2, name: 'โต๊ะ 2', kind: 'dine_in' },
      bill: {
        billId: 9,
        status,
        customerLabel: null,
        openedAt: at,
        closedAt: status === 'open' ? null : at,
        total: 205,
        rounds: [],
        payments,
        receivedByMe: status === 'paid' ? true : null,
      },
    }
  }

  it('paid -> the receiver and the time of the live payment', () => {
    expect(checkOutcome({ ok: true, doc: doc('paid', [payment(null)]) })).toEqual({
      kind: 'paid',
      byName: 'ผู้จัดการ 1',
      at,
    })
  })

  it('paid after a void -> the live payment, not the voided one', () => {
    const voided = { ...payment({ reason: 'ทอนผิด', byName: 'ผู้จัดการ 1', at }, 'เด็กเสิร์ฟ 1') }
    expect(checkOutcome({ ok: true, doc: doc('paid', [voided, payment(null)]) })).toEqual({
      kind: 'paid',
      byName: 'ผู้จัดการ 1',
      at,
    })
  })

  it('open -> not received yet', () => {
    expect(checkOutcome({ ok: true, doc: doc('open', []) })).toEqual({ kind: 'open' })
  })

  it('cancelled -> no need to take money', () => {
    expect(checkOutcome({ ok: true, doc: doc('cancelled', []) })).toEqual({ kind: 'cancelled' })
  })

  it('could not check (no network, garbled) -> still unsure', () => {
    expect(checkOutcome({ ok: false })).toEqual({ kind: 'unsure' })
  })

  it('bill_not_found -> still unsure (never "not paid")', () => {
    expect(checkOutcome({ ok: true, doc: null })).toEqual({ kind: 'unsure' })
  })
})
