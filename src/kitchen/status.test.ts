import { describe, expect, it } from 'vitest'
import { buttonsFor, classifyStatusResult, outcomeMessage, shouldReload, transitionFor } from './status'

describe('buttonsFor (T6.2: which buttons a card shows)', () => {
  it('"รอทำ": "เริ่มทำ" (secondary) and "เสร็จ" (primary), in that order', () => {
    expect(buttonsFor('pending')).toEqual([
      { action: 'start', label: 'เริ่มทำ', primary: false },
      { action: 'done', label: 'เสร็จ', primary: true },
    ])
  })

  it('"กำลังทำ": "เสร็จ" only', () => {
    expect(buttonsFor('cooking')).toEqual([{ action: 'done', label: 'เสร็จ', primary: true }])
  })
})

describe('transitionFor (the from / to sent to kitchen_set_status)', () => {
  it('start: pending -> cooking', () => {
    expect(transitionFor('start', 'pending')).toEqual({ from: 'pending', to: 'cooking' })
  })
  it('done: from what the card shows', () => {
    expect(transitionFor('done', 'pending')).toEqual({ from: 'pending', to: 'done' })
    expect(transitionFor('done', 'cooking')).toEqual({ from: 'cooking', to: 'done' })
  })
  it('undo and "ย้อนกลับไปกำลังทำ": always done -> cooking (rule 2ก: never done -> pending)', () => {
    expect(transitionFor('reopen', 'done')).toEqual({ from: 'done', to: 'cooking' })
  })
  it('no transition for a button that does not belong to the status', () => {
    expect(transitionFor('start', 'cooking')).toBeNull()
    expect(transitionFor('start', 'done')).toBeNull()
    expect(transitionFor('done', 'done')).toBeNull()
    expect(transitionFor('reopen', 'pending')).toBeNull()
    expect(transitionFor('reopen', 'cooking')).toBeNull()
  })
})

describe('classifyStatusResult (what happened after a press)', () => {
  const expected = { orderId: 12, to: 'done' as const }

  it('ok: exactly {order_id, kitchen_status} as asked', () => {
    expect(classifyStatusResult({ data: { order_id: 12, kitchen_status: 'done' }, error: null }, expected)).toEqual({
      kind: 'ok',
    })
  })

  it('kitchen_status_changed: another screen got there first', () => {
    expect(
      classifyStatusResult({ data: null, error: { code: 'P0001', message: 'kitchen_status_changed' } }, expected),
    ).toEqual({ kind: 'changed' })
  })

  it('bill_cancelled', () => {
    expect(classifyStatusResult({ data: null, error: { code: 'P0001', message: 'bill_cancelled' } }, expected)).toEqual({
      kind: 'billCancelled',
    })
  })

  it.each<[string, { data: unknown; error: { code?: string; message?: string } | null }]>([
    ['no network', { data: null, error: { code: '', message: 'TypeError: Failed to fetch' } }],
    ['a timeout', { data: null, error: { code: '20', message: 'AbortError' } }],
    ['another reason code', { data: null, error: { code: 'P0001', message: 'kitchen_status_transition_not_allowed' } }],
    ['staff_not_allowed', { data: null, error: { code: 'P0001', message: 'staff_not_allowed' } }],
    ['the same message under another sqlstate', { data: null, error: { code: '22023', message: 'kitchen_status_changed' } }],
    ['another order in the answer', { data: { order_id: 13, kitchen_status: 'done' }, error: null }],
    ['another status in the answer', { data: { order_id: 12, kitchen_status: 'cooking' }, error: null }],
    ['an extra key', { data: { order_id: 12, kitchen_status: 'done', actor: 'x' }, error: null }],
    ['no answer at all', { data: null, error: null }],
  ])('failed: %s', (_name, result) => {
    expect(classifyStatusResult(result, expected)).toEqual({ kind: 'failed' })
  })
})

describe('messages and reload', () => {
  it('a Thai message for every failure, none for ok; never a raw code', () => {
    expect(outcomeMessage({ kind: 'ok' })).toBeNull()
    expect(outcomeMessage({ kind: 'changed' })).toBe('ออเดอร์นี้มีเครื่องอื่นเปลี่ยนไปแล้ว')
    expect(outcomeMessage({ kind: 'billCancelled' })).toBe('บิลนี้ถูกยกเลิกแล้ว')
    expect(outcomeMessage({ kind: 'failed' })).toBe('เปลี่ยนสถานะไม่สำเร็จ ลองอีกครั้ง')
  })

  it('reload the board after ok, changed and billCancelled; not after a failure (the card stays)', () => {
    expect(shouldReload({ kind: 'ok' })).toBe(true)
    expect(shouldReload({ kind: 'changed' })).toBe(true)
    expect(shouldReload({ kind: 'billCancelled' })).toBe(true)
    expect(shouldReload({ kind: 'failed' })).toBe(false)
  })
})
