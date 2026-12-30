import { describe, expect, it } from 'vitest'
import { cancelMessage, classifyCancelResult, reloadAfter, type CancelOutcome } from './cancel-result'

// T7.1: one rpc answer of staff_cancel_order_item / staff_cancel_order ->
// what happened. Anything not clearly one of the known answers is "unsure":
// the cancel MAY have reached the database, so it is never shown as done.

const item = { kind: 'item' } as const
const order = { kind: 'order' } as const

function err(code: string, message: string) {
  return { data: null, error: { code, message } }
}

describe('classifyCancelResult', () => {
  it('item ok: no error and no data (the function returns void)', () => {
    expect(classifyCancelResult({ data: null, error: null }, item)).toEqual({ kind: 'ok', count: 1 })
  })

  it('order ok: the number of dishes the database cancelled', () => {
    expect(classifyCancelResult({ data: 3, error: null }, order)).toEqual({ kind: 'ok', count: 3 })
  })

  it.each<[string, unknown]>([
    ['item: some data', 1],
    ['item: an object', {}],
  ])('%s -> unsure (a garbled answer is not ok)', (_l, data) => {
    expect(classifyCancelResult({ data, error: null }, item)).toEqual({ kind: 'unsure' })
  })

  it.each<[string, unknown]>([
    ['order: null', null],
    ['order: 0', 0],
    ['order: negative', -1],
    ['order: a fraction', 1.5],
    ['order: text', '2'],
  ])('%s -> unsure', (_l, data) => {
    expect(classifyCancelResult({ data, error: null }, order)).toEqual({ kind: 'unsure' })
  })

  it.each<[string, string, CancelOutcome]>([
    ['P0001', 'item_already_cancelled', { kind: 'already_cancelled' }],
    ['P0001', 'order_already_cancelled', { kind: 'already_cancelled' }],
    ['P0001', 'bill_not_open', { kind: 'bill_closed' }],
    ['P0001', 'order_item_not_found', { kind: 'not_found' }],
    ['P0001', 'order_not_found', { kind: 'not_found' }],
    ['P0001', 'staff_not_allowed', { kind: 'not_allowed' }],
    ['22023', 'invalid_reason', { kind: 'invalid_reason' }],
  ])('%s %s -> %o', (code, message, outcome) => {
    expect(classifyCancelResult(err(code, message), item)).toEqual(outcome)
    expect(classifyCancelResult(err(code, message), order)).toEqual(outcome)
  })

  it.each<[string, { code?: string; message?: string }]>([
    ['no network (fetch failed)', { code: '', message: 'TypeError: Failed to fetch' }],
    ['timeout (aborted after 10 s)', { code: '20', message: 'AbortError: signal timed out' }],
    ['an unknown reason code', { code: 'P0001', message: 'something_new' }],
    ['a known word with the wrong sqlstate', { code: '22023', message: 'item_already_cancelled' }],
    ['invalid_reason with the wrong sqlstate', { code: 'P0001', message: 'invalid_reason' }],
    ['a server error', { code: '500', message: 'internal' }],
    ['an expired login', { code: 'PGRST301', message: 'JWT expired' }],
    ['no code at all', {}],
  ])('%s -> unsure', (_l, error) => {
    expect(classifyCancelResult({ data: null, error }, item)).toEqual({ kind: 'unsure' })
  })
})

describe('cancelMessage (Thai text; never a raw code)', () => {
  it.each<[CancelOutcome, 'item' | 'order', string | null]>([
    [{ kind: 'ok', count: 1 }, 'item', null],
    [{ kind: 'already_cancelled' }, 'item', 'รายการนี้ถูกยกเลิกไปแล้ว'],
    [{ kind: 'already_cancelled' }, 'order', 'รอบนี้ถูกยกเลิกครบแล้ว'],
    [{ kind: 'bill_closed' }, 'item', 'บิลนี้ปิดหรือถูกยกเลิกแล้ว ยกเลิกรายการไม่ได้'],
    [{ kind: 'not_found' }, 'item', 'ไม่พบรายการนี้'],
    [{ kind: 'not_allowed' }, 'order', 'บัญชีนี้ยกเลิกรายการไม่ได้'],
    [{ kind: 'invalid_reason' }, 'item', 'กรุณาเลือกหรือพิมพ์เหตุผล'],
    [{ kind: 'unsure' }, 'item', 'ไม่แน่ใจว่ายกเลิกสำเร็จหรือไม่'],
  ])('%o (%s) -> %s', (outcome, kind, text) => {
    expect(cancelMessage(outcome, { kind })).toBe(text)
  })
})

describe('reloadAfter (load the table again at once)', () => {
  it('after ok and after an answer that says the screen is behind', () => {
    expect(reloadAfter({ kind: 'ok', count: 1 })).toBe(true)
    expect(reloadAfter({ kind: 'already_cancelled' })).toBe(true)
    expect(reloadAfter({ kind: 'bill_closed' })).toBe(true)
    expect(reloadAfter({ kind: 'not_found' })).toBe(true)
  })
  it('not when the request itself was refused, nor when unsure (the waiter presses "ตรวจสอบ")', () => {
    expect(reloadAfter({ kind: 'not_allowed' })).toBe(false)
    expect(reloadAfter({ kind: 'invalid_reason' })).toBe(false)
    expect(reloadAfter({ kind: 'unsure' })).toBe(false)
  })
})
