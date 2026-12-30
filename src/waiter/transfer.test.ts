import { describe, expect, it } from 'vitest'
import { parseBillDoc, arrivalBar, billView, paidByOtherAlert, type BillDoc } from './bill'
import { checkOutcome } from './cash'
import { WAITER_TEXT as T } from './texts'
import {
  TRANSFER_CONFIRM_TIMEOUT_MS,
  TRANSFER_MAX_BAHT,
  canClose,
  canConfirm,
  canPressReceived,
  classifyConfirmResult,
  classifyTransferPreviewError,
  parseTransferPreview,
  transferReducer,
  transferStart,
  type TransferEvent,
  type TransferPreview,
  type TransferState,
} from './transfer'
import transferSource from './transfer.ts?raw'

// T7.6 part 4a: the transfer sheet's pure logic (docs/design/waiter-ui.md
// 13.2-13.6). Strict readers for waiter_preview_transfer /
// waiter_confirm_transfer, what each answer means, the sheet's states, the
// new texts, and the bill page for a transfer. No screen yet (part 4b).
//
// Money rule D3: every amount is the database's; nothing here adds,
// subtracts or compares money. "QR ที่แสดง" is the amount_due of the preview
// that drew the QR; "ยอดตอนนี้" is the amount_due of the next preview.
//
// Recipients: ONLY the fake numbers (0000000000, 1234567890123,
// 0123456789012).

const MOBILE = { kind: 'mobile', value: '0000000000' } as const
const NATIONAL_ID = { kind: 'nationalId', value: '1234567890123' } as const
const TAX_ID = { kind: 'nationalId', value: '0123456789012' } as const
const FAKES = ['0000000000', '1234567890123', '0123456789012']

function preview(amount = 205, recipient: { kind: string; value: string } = MOBILE): TransferPreview {
  const p = parseTransferPreview({ amount_due: amount, recipient: { ...recipient } })
  if (!p) throw new Error('fixture does not parse')
  return p
}

/** No fake number anywhere in a value (JSON). */
function hasNumber(v: unknown): boolean {
  const s = JSON.stringify(v) ?? ''
  return FAKES.some((n) => s.includes(n))
}

describe('constants', () => {
  it('20 s to record (as cash), 99999 baht at most (the cap of promptpay.ts and the database)', () => {
    expect(TRANSFER_CONFIRM_TIMEOUT_MS).toBe(20_000)
    expect(TRANSFER_MAX_BAHT).toBe(99999)
  })
})

// ---------------------------------------------------------------------------
// waiter_preview_transfer: {amount_due, recipient: {kind, value}} exactly
// ---------------------------------------------------------------------------
describe('parseTransferPreview (13.2)', () => {
  it.each([
    ['fake mobile, 205', { amount_due: 205, recipient: { ...MOBILE } }, { amountDue: 205, recipient: MOBILE }],
    ['fake 13-digit id, 1', { amount_due: 1, recipient: { ...NATIONAL_ID } }, { amountDue: 1, recipient: NATIONAL_ID }],
    ['fake 13-digit id with a leading zero, 99999', { amount_due: 99999, recipient: { ...TAX_ID } }, { amountDue: 99999, recipient: TAX_ID }],
  ])('%s -> read', (_label, data, want) => {
    expect(parseTransferPreview(data)).toEqual(want)
  })

  it('the result has exactly {amountDue, recipient: {kind, value}}', () => {
    const p = preview()
    expect(Object.keys(p).sort()).toEqual(['amountDue', 'recipient'])
    expect(Object.keys(p.recipient).sort()).toEqual(['kind', 'value'])
  })

  it('does not keep the object it was given (a later change to the answer does not reach it)', () => {
    const data: { amount_due: number; recipient: { kind: string; value: string } } = { amount_due: 205, recipient: { ...MOBILE } }
    const p = parseTransferPreview(data)
    data.recipient.value = '1234567890123'
    expect(p?.recipient.value).toBe('0000000000')
  })

  const good = () => ({ amount_due: 205, recipient: { kind: 'mobile', value: '0000000000' } as Record<string, unknown> }) as Record<string, unknown>
  it.each([
    ['null', null],
    ['an array', [good()]],
    ['a string', 'x'],
    ['an extra key', { ...good(), payment_id: 1 }],
    ['no recipient', { amount_due: 205 }],
    ['no amount', { recipient: { ...MOBILE } }],
    ['amount 0', { ...good(), amount_due: 0 }],
    ['amount 100000', { ...good(), amount_due: 100000 }],
    ['amount -1', { ...good(), amount_due: -1 }],
    ['amount 25.5', { ...good(), amount_due: 25.5 }],
    ['amount "205"', { ...good(), amount_due: '205' }],
    ['amount NaN', { ...good(), amount_due: Number.NaN }],
    ['recipient null', { ...good(), recipient: null }],
    ['recipient with an extra key', { ...good(), recipient: { ...MOBILE, name: 'x' } }],
    ['recipient without value', { ...good(), recipient: { kind: 'mobile' } }],
    ['kind national_id (not the TS spelling)', { ...good(), recipient: { kind: 'national_id', value: '1234567890123' } }],
    ['kind Mobile', { ...good(), recipient: { kind: 'Mobile', value: '0000000000' } }],
    ['kind ewallet', { ...good(), recipient: { kind: 'ewallet', value: '0000000000' } }],
    ['mobile with 9 digits', { ...good(), recipient: { kind: 'mobile', value: '000000000' } }],
    ['mobile with dashes', { ...good(), recipient: { kind: 'mobile', value: '000-000-0000' } }],
    ['mobile as +66', { ...good(), recipient: { kind: 'mobile', value: '+66000000000' } }],
    ['mobile given 13 digits', { ...good(), recipient: { kind: 'mobile', value: '1234567890123' } }],
    ['nationalId given 10 digits', { ...good(), recipient: { kind: 'nationalId', value: '0000000000' } }],
    ['value as a number', { ...good(), recipient: { kind: 'nationalId', value: 1234567890123 } }],
    ['value with a space', { ...good(), recipient: { kind: 'mobile', value: ' 0000000000' } }],
  ])('%s -> null (nothing is drawn)', (_label, data) => {
    expect(parseTransferPreview(data)).toBeNull()
  })
})

describe('classifyTransferPreviewError (13.6)', () => {
  it.each([
    [{ code: 'P0001', message: 'transfer_amount_zero' }, 'zero'],
    [{ code: 'P0001', message: 'transfer_amount_too_large' }, 'too_large'],
    [{ code: 'P0001', message: 'promptpay_not_configured' }, 'not_configured'],
    [{ code: 'P0001', message: 'bill_not_open' }, 'bill_closed'],
    [{ code: 'P0001', message: 'bill_not_found' }, 'bill_closed'],
    [{ code: 'P0001', message: 'staff_not_allowed' }, 'not_allowed'],
    [{ code: 'P0001', message: 'something_else' }, 'failed'],
    [{ code: '42501', message: 'permission denied for function waiter_preview_transfer' }, 'failed'],
    [{ code: 'XX000', message: 'transfer_amount_zero' }, 'failed'],
    [{ message: 'TypeError: Failed to fetch' }, 'failed'],
    [{ message: 'AbortError: signal timed out' }, 'failed'],
    [{}, 'failed'],
  ] as const)('%o -> %s', (err, want) => {
    expect(classifyTransferPreviewError(err)).toBe(want)
  })
})

// ---------------------------------------------------------------------------
// waiter_confirm_transfer: {amount_due} exactly; anything unclear is unsure
// ---------------------------------------------------------------------------
describe('classifyConfirmResult (13.3, 13.6)', () => {
  it('{amount_due: 205} -> received 205', () => {
    expect(classifyConfirmResult({ data: { amount_due: 205 }, error: null })).toEqual({ kind: 'received', amountDue: 205 })
  })

  it.each([
    [{ code: 'P0001', message: 'bill_total_changed' }, { kind: 'total_changed' }],
    [{ code: 'P0001', message: 'staff_not_allowed' }, { kind: 'not_allowed' }],
  ] as const)('%o -> %o', (error, want) => {
    expect(classifyConfirmResult({ data: null, error })).toEqual(want)
  })

  it.each([
    ['bill_not_open (another device, or ours with the answer lost)', { code: 'P0001', message: 'bill_not_open' }],
    ['bill_not_found', { code: 'P0001', message: 'bill_not_found' }],
    ['transfer_amount_zero', { code: 'P0001', message: 'transfer_amount_zero' }],
    ['transfer_amount_too_large', { code: 'P0001', message: 'transfer_amount_too_large' }],
    ['invalid_expected_total', { code: '22023', message: 'invalid_expected_total' }],
    ['bill_total_changed with another code', { code: 'XX000', message: 'bill_total_changed' }],
    ['the network', { message: 'TypeError: Failed to fetch' }],
    ['a timeout', { message: 'AbortError: signal timed out' }],
    ['an empty error', {}],
  ])('error %s -> unsure (the money MAY be recorded)', (_label, error) => {
    expect(classifyConfirmResult({ data: null, error })).toEqual({ kind: 'unsure' })
  })

  it.each([
    ['null', null],
    ['an array (the shape of staff_record_payment)', [{ payment_id: 1, amount_due: 205, change_given: null }]],
    ['an extra key', { amount_due: 205, payment_id: 1 }],
    ['change_given (that is cash)', { amount_due: 205, change_given: 0 }],
    ['amount 0', { amount_due: 0 }],
    ['amount 100000', { amount_due: 100000 }],
    ['amount 25.5', { amount_due: 25.5 }],
    ['amount "205"', { amount_due: '205' }],
    ['no key', {}],
  ])('no error but %s -> unsure', (_label, data) => {
    expect(classifyConfirmResult({ data, error: null })).toEqual({ kind: 'unsure' })
  })
})

describe('checkOutcome (cash.ts, unchanged) reads a transfer bill too', () => {
  const doc = (bill: Record<string, unknown>) => parseBillDoc(billRaw(bill), 9)
  it('paid by transfer -> paid, with the receiver', () => {
    expect(checkOutcome({ ok: true, doc: doc({}) })).toEqual({
      kind: 'paid',
      byName: 'เด็กเสิร์ฟ 1',
      at: Date.parse(RECEIVED),
    })
  })
  it('open -> open; cancelled -> cancelled; a failed check -> unsure', () => {
    expect(checkOutcome({ ok: true, doc: doc({ status: 'open', closed_at: null, payments: [] }) })).toEqual({ kind: 'open' })
    expect(checkOutcome({ ok: true, doc: doc({ status: 'cancelled', payments: [] }) })).toEqual({ kind: 'cancelled' })
    expect(checkOutcome({ ok: false })).toEqual({ kind: 'unsure' })
  })
})

// ---------------------------------------------------------------------------
// The sheet's states (13.5, 13.6)
// ---------------------------------------------------------------------------
function run(events: TransferEvent[], from: TransferState = transferStart()): TransferState {
  return events.reduce(transferReducer, from)
}
const ok = (p: TransferPreview = preview()): TransferEvent => ({ type: 'preview_ok', preview: p })

describe('transferReducer: the normal path', () => {
  it('starts loading the preview, no notice', () => {
    expect(transferStart()).toEqual({ phase: 'loading', notice: null })
  })

  it('preview -> QR; "ได้รับเงินแล้ว" -> the confirm box; "ยืนยันได้รับ" -> saving; received -> done (paid)', () => {
    const p = preview(205)
    let s = run([ok(p)])
    expect(s).toEqual({ phase: 'qr', preview: p, notice: null })
    s = transferReducer(s, { type: 'received' })
    expect(s).toEqual({ phase: 'confirming', preview: p })
    s = transferReducer(s, { type: 'confirm' })
    expect(s).toEqual({ phase: 'saving', preview: p })
    s = transferReducer(s, { type: 'confirm_result', outcome: { kind: 'received', amountDue: 205 } })
    expect(s).toEqual({ phase: 'done', arrived: 'paid' })
  })

  it('two steps: "ยังไม่ได้รับ กลับไปที่ QR" goes back to the same QR', () => {
    const p = preview(205)
    expect(run([ok(p), { type: 'received' }, { type: 'not_yet' }])).toEqual({ phase: 'qr', preview: p, notice: null })
  })

  it('the amount the confirm sends is the previewed one (expected_total = amount_due of the QR)', () => {
    const s = run([ok(preview(230)), { type: 'received' }, { type: 'confirm' }])
    expect(s.phase === 'saving' && s.preview.amountDue).toBe(230)
  })
})

describe('transferReducer: the total changed (Q4ก, Q6ข, Q7ก)', () => {
  const changed = () =>
    run([ok(preview(205)), { type: 'received' }, { type: 'confirm' }, { type: 'confirm_result', outcome: { kind: 'total_changed' } }])

  it('hides the QR at once and keeps only the amount it showed (no recipient)', () => {
    const s = changed()
    expect(s).toEqual({ phase: 'changed', shown: 205, next: null, nextFailed: false })
    expect(hasNumber(s)).toBe(false)
  })

  it('the new preview is kept but not drawn until "แสดง QR ยอดใหม่"', () => {
    const next = preview(230)
    let s = transferReducer(changed(), ok(next))
    expect(s).toEqual({ phase: 'changed', shown: 205, next, nextFailed: false })
    s = transferReducer(s, { type: 'show_new_qr' })
    expect(s).toEqual({ phase: 'qr', preview: next, notice: null })
  })

  it('"แสดง QR ยอดใหม่" does nothing before the new preview arrives', () => {
    expect(transferReducer(changed(), { type: 'show_new_qr' })).toEqual(changed())
  })

  it('there is no confirm from the changed box (received / confirm are ignored)', () => {
    const s = transferReducer(changed(), ok(preview(230)))
    expect(transferReducer(s, { type: 'received' })).toEqual(s)
    expect(transferReducer(s, { type: 'confirm' })).toEqual(s)
  })

  it('the new preview fails -> retry from the box', () => {
    let s = transferReducer(changed(), { type: 'preview_error', problem: 'failed' })
    expect(s).toEqual({ phase: 'changed', shown: 205, next: null, nextFailed: true })
    s = transferReducer(s, { type: 'retry' })
    expect(s).toEqual({ phase: 'changed', shown: 205, next: null, nextFailed: false })
  })

  it.each([
    ['zero', 'zero'],
    ['too_large', 'too_large'],
    ['not_configured', 'not_configured'],
    ['not_allowed', 'not_allowed'],
  ] as const)('the new preview says %s -> blocked (%s)', (problem, reason) => {
    expect(transferReducer(changed(), { type: 'preview_error', problem })).toEqual({ phase: 'blocked', reason })
  })

  it('the new preview says the bill is closed -> checking', () => {
    expect(transferReducer(changed(), { type: 'preview_error', problem: 'bill_closed' })).toEqual({ phase: 'checking' })
  })
})

describe('transferReducer: refusals and failures (13.6)', () => {
  it.each([
    ['zero', 'zero'],
    ['too_large', 'too_large'],
    ['not_configured', 'not_configured'],
    ['not_allowed', 'not_allowed'],
  ] as const)('the first preview says %s -> blocked (%s)', (problem, reason) => {
    expect(run([{ type: 'preview_error', problem }])).toEqual({ phase: 'blocked', reason })
  })

  it('the preview cannot load -> failed; "ลองใหม่" -> loading again', () => {
    let s = run([{ type: 'preview_error', problem: 'failed' }])
    expect(s).toEqual({ phase: 'failed' })
    s = transferReducer(s, { type: 'retry' })
    expect(s).toEqual({ phase: 'loading', notice: null })
  })

  it('the preview says the bill is closed (paid or cancelled elsewhere) -> checking, as cash does', () => {
    expect(run([{ type: 'preview_error', problem: 'bill_closed' }])).toEqual({ phase: 'checking' })
  })

  it('the QR text cannot be made from the recipient -> blocked (bad_recipient), the recipient dropped', () => {
    const s = run([ok(), { type: 'payload_invalid' }])
    expect(s).toEqual({ phase: 'blocked', reason: 'bad_recipient' })
    expect(hasNumber(s)).toBe(false)
  })

  it('confirm refused for this account -> blocked (not_allowed)', () => {
    const s = run([ok(), { type: 'received' }, { type: 'confirm' }, { type: 'confirm_result', outcome: { kind: 'not_allowed' } }])
    expect(s).toEqual({ phase: 'blocked', reason: 'not_allowed' })
  })
})

describe('transferReducer: unsure -> "ตรวจสอบ" (12.4)', () => {
  const unsure = () =>
    run([ok(), { type: 'received' }, { type: 'confirm' }, { type: 'confirm_result', outcome: { kind: 'unsure' } }])

  it('no clear answer -> unsure: no QR, no recipient, no confirm', () => {
    const s = unsure()
    expect(s).toEqual({ phase: 'unsure' })
    expect(hasNumber(s)).toBe(false)
    expect(transferReducer(s, { type: 'received' })).toEqual(s)
    expect(transferReducer(s, { type: 'confirm' })).toEqual(s)
    expect(transferReducer(s, ok())).toEqual(s)
  })

  it('"ตรวจสอบ" -> checking', () => {
    expect(transferReducer(unsure(), { type: 'check' })).toEqual({ phase: 'checking' })
  })

  it.each([
    ['paid (by us or by another device)', { kind: 'paid', byName: 'ผู้จัดการ 1', at: 1 }, { phase: 'done', arrived: 'checked' }],
    ['open: not received, preview again', { kind: 'open' }, { phase: 'loading', notice: 'checked_open' }],
    ['cancelled', { kind: 'cancelled' }, { phase: 'blocked', reason: 'cancelled' }],
    ['could not check', { kind: 'unsure' }, { phase: 'unsure' }],
  ] as const)('check says %s', (_label, outcome, want) => {
    const s = transferReducer(transferReducer(unsure(), { type: 'check' }), { type: 'check_result', outcome })
    expect(s).toEqual(want)
  })

  it('after "open" the next preview draws a new QR with the notice', () => {
    const p = preview(230)
    const s = run([{ type: 'check' }, { type: 'check_result', outcome: { kind: 'open' } }, ok(p)], unsure())
    expect(s).toEqual({ phase: 'qr', preview: p, notice: 'checked_open' })
  })
})

describe('transferReducer: events out of turn are ignored', () => {
  const p = preview()
  const states: TransferState[] = [
    { phase: 'loading', notice: null },
    { phase: 'failed' },
    { phase: 'qr', preview: p, notice: null },
    { phase: 'confirming', preview: p },
    { phase: 'saving', preview: p },
    { phase: 'changed', shown: 205, next: null, nextFailed: false },
    { phase: 'blocked', reason: 'zero' },
    { phase: 'unsure' },
    { phase: 'checking' },
    { phase: 'done', arrived: 'paid' },
  ]
  it('a preview answer while saving, checking, unsure, blocked or done changes nothing', () => {
    for (const s of states.filter((x) => ['saving', 'checking', 'unsure', 'blocked', 'done', 'confirming'].includes(x.phase))) {
      expect(transferReducer(s, ok(preview(999)))).toEqual(s)
    }
  })
  it('a confirm answer is only taken while saving', () => {
    for (const s of states.filter((x) => x.phase !== 'saving')) {
      expect(transferReducer(s, { type: 'confirm_result', outcome: { kind: 'received', amountDue: 205 } })).toEqual(s)
    }
  })
  it('a check answer is only taken while checking', () => {
    for (const s of states.filter((x) => x.phase !== 'checking')) {
      expect(transferReducer(s, { type: 'check_result', outcome: { kind: 'paid', byName: 'x', at: 1 } })).toEqual(s)
    }
  })
  it('"ได้รับเงินแล้ว" only from the QR, "ยืนยันได้รับ" and "ยังไม่ได้รับ" only from the confirm box', () => {
    for (const s of states.filter((x) => x.phase !== 'qr')) expect(transferReducer(s, { type: 'received' })).toEqual(s)
    for (const s of states.filter((x) => x.phase !== 'confirming')) {
      expect(transferReducer(s, { type: 'confirm' })).toEqual(s)
      expect(transferReducer(s, { type: 'not_yet' })).toEqual(s)
    }
  })
})

describe('transferReducer: the recipient lives only while a QR can be shown (13.7)', () => {
  it('only qr, confirming and saving (and a changed box holding the next preview) carry it', () => {
    const p = preview()
    const carry: TransferState[] = [
      { phase: 'qr', preview: p, notice: null },
      { phase: 'confirming', preview: p },
      { phase: 'saving', preview: p },
      { phase: 'changed', shown: 205, next: p, nextFailed: false },
    ]
    for (const s of carry) expect(hasNumber(s)).toBe(true)
    const none: TransferState[] = [
      transferStart(),
      { phase: 'failed' },
      { phase: 'changed', shown: 205, next: null, nextFailed: false },
      { phase: 'blocked', reason: 'cancelled' },
      { phase: 'unsure' },
      { phase: 'checking' },
      { phase: 'done', arrived: 'checked' },
    ]
    for (const s of none) expect(hasNumber(s)).toBe(false)
  })
})

describe('what can be pressed', () => {
  const p = preview()
  it('"ได้รับเงินแล้ว": only on the QR and online', () => {
    expect(canPressReceived({ phase: 'qr', preview: p, notice: null }, false)).toBe(true)
    expect(canPressReceived({ phase: 'qr', preview: p, notice: null }, true)).toBe(false)
    expect(canPressReceived({ phase: 'confirming', preview: p }, false)).toBe(false)
    expect(canPressReceived({ phase: 'loading', notice: null }, false)).toBe(false)
  })
  it('"ยืนยันได้รับ": only in the confirm box and online', () => {
    expect(canConfirm({ phase: 'confirming', preview: p }, false)).toBe(true)
    expect(canConfirm({ phase: 'confirming', preview: p }, true)).toBe(false)
    expect(canConfirm({ phase: 'saving', preview: p }, false)).toBe(false)
    expect(canConfirm({ phase: 'qr', preview: p, notice: null }, false)).toBe(false)
  })
  it('the sheet cannot be closed while saving or checking', () => {
    expect(canClose({ phase: 'saving', preview: p })).toBe(false)
    expect(canClose({ phase: 'checking' })).toBe(false)
    for (const s of [
      transferStart(),
      { phase: 'qr', preview: p, notice: null },
      { phase: 'confirming', preview: p },
      { phase: 'unsure' },
      { phase: 'blocked', reason: 'zero' },
      { phase: 'changed', shown: 1, next: null, nextFailed: false },
    ] as TransferState[]) {
      expect(canClose(s)).toBe(true)
    }
  })
})

describe('transfer.ts stays free of the QR code (it may load with any screen)', () => {
  it('no runtime import of lib/promptpay or uqr (a type import is erased), no storage, no console', () => {
    const code = transferSource.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    const imports = [...code.matchAll(/^\s*import\s+(type\s+)?[^'"]*from\s+['"]([^'"]+)['"]/gm)]
    for (const m of imports) {
      if (/promptpay|uqr/.test(m[2])) expect(m[1], m[2]).toBe('type ')
    }
    expect(code).not.toMatch(/import\(/)
    for (const word of ['localStorage', 'sessionStorage', 'console', 'history', 'location']) expect(code).not.toContain(word)
  })
})

// ---------------------------------------------------------------------------
// Texts (13.4-13.6): every new text, exactly
// ---------------------------------------------------------------------------
describe('texts for the transfer (13.4-13.6)', () => {
  it.each([
    [T.methodTitle('โต๊ะ 2'), 'เลือกวิธีรับเงิน · โต๊ะ 2'],
    [T.methodCash, 'เงินสด'],
    [T.methodTransfer, 'โอน (พร้อมเพย์)'],
    [T.transferTitle('โต๊ะ 2'), 'รับโอน (พร้อมเพย์) · โต๊ะ 2'],
    [T.transferScanHint, 'ให้ลูกค้าสแกนด้วยแอปธนาคาร'],
    [T.transferBankWarning(205), 'ก่อนกด ดูแจ้งเตือนเงินเข้าในแอปธนาคารของร้าน ยอดต้องตรง 205 บาท อย่าดูจากสลิปของลูกค้า'],
    [T.transferReceived, 'ได้รับเงินแล้ว'],
    [T.transferConfirmTitle, 'ยืนยันว่าได้รับเงินโอนแล้ว'],
    [T.transferConfirmButton(205), 'ยืนยันได้รับ 205 บาท'],
    [T.transferConfirmNote(205), 'เห็นแจ้งเตือนเงินเข้า 205 บาท ในแอปธนาคารของร้านแล้ว กดผิดต้องให้ผู้จัดการแก้'],
    [T.transferNotYet, 'ยังไม่ได้รับ กลับไปที่ QR'],
    [T.transferDropped, 'เชื่อมต่อหลุด บันทึกรับเงินไม่ได้ตอนนี้'],
    [T.transferLoading, 'กำลังสร้าง QR…'],
    [T.transferQrFailed, 'สร้าง QR ไม่ได้ ตรวจสอบอินเทอร์เน็ตแล้วกดลองใหม่'],
    [T.transferChangedTitle, 'ยอดบิลเปลี่ยน ห้ามปิดบิลด้วยยอดเดิม'],
    [T.transferChangedShown(205), 'QR ที่แสดง 205 บาท'],
    [T.transferChangedNow(230), 'ยอดตอนนี้ 230 บาท (มีรายการเพิ่มหรือยกเลิก)'],
    [T.transferChangedHint, 'ถ้าลูกค้าโอนยอดเดิมไปแล้ว ให้รับส่วนที่ยังขาด แล้วตรวจว่าได้ครบยอดตอนนี้ก่อนกดยืนยัน'],
    [T.transferShowNewQr(230), 'แสดง QR ยอดใหม่ 230 บาท'],
    [T.transferZero, 'ยอดบิลเป็น 0 บาท รับเป็นเงินสด'],
    [T.transferNotConfigured, 'ยังไม่ได้ตั้งเลขพร้อมเพย์ของร้าน รับเป็นเงินสด หรือแจ้งผู้จัดการ'],
    [T.transferTooLarge, 'ยอดเกิน 99,999 บาท สร้าง QR ไม่ได้ รับเป็นเงินสด'],
    [T.transferBadRecipient, 'สร้าง QR ไม่ได้ แจ้งผู้จัดการ'],
    [T.goCash, 'ไปเงินสด'],
    [T.transferUnsure, 'ไม่แน่ใจว่าบันทึกรับเงินสำเร็จหรือไม่'],
    [T.transferUnsureHint, 'กด "ตรวจสอบ" ก่อน อย่ากดรับซ้ำ'],
    [T.transferCancelled, 'บิลนี้ถูกยกเลิกแล้ว ไม่ต้องรับเงิน ถ้าลูกค้าโอนมาแล้ว แจ้งผู้จัดการ'],
    [T.paidByOtherAlertTransfer('ผู้จัดการ 1', '15:10'), 'ผู้จัดการ 1 รับเงินโต๊ะนี้ไปแล้ว · 15:10 ไม่ต้องรับเงินซ้ำ ถ้าลูกค้าโอนซ้ำ แจ้งผู้จัดการ'],
  ])('%s', (got, want) => {
    expect(got).toBe(want)
  })

  it('no transfer text speaks of change ("ทอน")', () => {
    const all = [
      T.methodTitle('โต๊ะ 2'),
      T.methodTransfer,
      T.transferTitle('โต๊ะ 2'),
      T.transferScanHint,
      T.transferBankWarning(205),
      T.transferReceived,
      T.transferConfirmTitle,
      T.transferConfirmButton(205),
      T.transferConfirmNote(205),
      T.transferNotYet,
      T.transferDropped,
      T.transferLoading,
      T.transferQrFailed,
      T.transferChangedTitle,
      T.transferChangedShown(205),
      T.transferChangedNow(230),
      T.transferChangedHint,
      T.transferShowNewQr(230),
      T.transferZero,
      T.transferNotConfigured,
      T.transferTooLarge,
      T.transferBadRecipient,
      T.transferUnsure,
      T.transferUnsureHint,
      T.transferCancelled,
      T.paidByOtherAlertTransfer('ผู้จัดการ 1', '15:10'),
    ]
    for (const t of all) expect(t).not.toContain('ทอน')
  })

  it('the cash texts are unchanged (the T7.5 ones)', () => {
    expect(T.paidByOtherAlert('ผู้จัดการ 1', '15:10')).toBe('ผู้จัดการ 1 รับเงินโต๊ะนี้ไปแล้ว · 15:10 ไม่ต้องรับหรือทอนเงินซ้ำ')
    expect(T.checkedCancelled).toBe('บิลนี้ถูกยกเลิกแล้ว ไม่ต้องรับเงิน')
    expect(T.payUnsure).toBe('ไม่แน่ใจว่ารับเงินสำเร็จหรือไม่')
  })
})

// ---------------------------------------------------------------------------
// The bill page after a transfer (13.6): no change, no "ทอน"
// ---------------------------------------------------------------------------
const RECEIVED = '2026-11-28T08:10:00Z'

function billRaw(billOver: Record<string, unknown> = {}) {
  const bill: Record<string, unknown> = {
    bill_id: 9,
    status: 'paid',
    customer_label: null,
    opened_at: '2026-11-28T07:05:00Z',
    closed_at: RECEIVED,
    total: 205,
    rounds: [
      {
        round: 1,
        order_id: 31,
        ordered_at: '2026-11-28T07:05:00Z',
        source: 'customer',
        ordered_by_name: null,
        kitchen_status: 'done',
        items: [
          {
            order_item_id: 77,
            item_name: 'กะเพรา',
            variant_name: 'หมูสับ',
            options: [],
            quantity: 2,
            dining: 'dine_in',
            note: null,
            line_total: 180,
            cancelled: null,
          },
        ],
      },
    ],
    payments: [
      {
        method: 'transfer',
        amount_due: 205,
        cash_received: null,
        change_given: null,
        received_by_name: 'เด็กเสิร์ฟ 1',
        received_at: RECEIVED,
        voided: null,
      },
    ],
    ...billOver,
  }
  if (!Object.hasOwn(billOver, 'received_by_me')) bill.received_by_me = bill.status === 'paid' ? true : null
  return { server_now: '2026-11-28T08:11:00Z', table: { table_id: 2, name: 'โต๊ะ 2', kind: 'dine_in' }, bill }
}

function doc(billOver: Record<string, unknown> = {}): BillDoc {
  const d = parseBillDoc(billRaw(billOver), 9)
  if (!d) throw new Error('fixture does not parse')
  return d
}

describe('bill page for a transfer', () => {
  it('received by us: no change box, the line "โอน 205 บาท", the green bar "รับเงินแล้ว"', () => {
    const v = billView(doc())
    expect(v.change).toBeNull()
    expect(v.amount).toBe('โอน 205 บาท')
    expect(arrivalBar('paid', doc())).toBe('รับเงินแล้ว')
    expect(arrivalBar('checked', doc())).toBe('รับเงินแล้ว (คำตอบหายระหว่างส่ง แต่บันทึกสำเร็จ)')
    expect(paidByOtherAlert(doc())).toBeNull()
  })

  it('received by someone else: the transfer text in the orange box, no change, no green bar', () => {
    const d = doc({ received_by_me: false, payments: [{ ...(billRaw().bill.payments as object[])[0], received_by_name: 'ผู้จัดการ 1' }] })
    const alert = paidByOtherAlert(d)
    expect(alert).toMatch(/^ผู้จัดการ 1 รับเงินโต๊ะนี้ไปแล้ว · \d\d:\d\d ไม่ต้องรับเงินซ้ำ ถ้าลูกค้าโอนซ้ำ แจ้งผู้จัดการ$/)
    expect(billView(d).change).toBeNull()
    for (const a of ['paid', 'checked', null] as const) expect(arrivalBar(a, d)).toBeNull()
  })

  it('nothing on a transfer bill page says "ทอน"', () => {
    for (const d of [doc(), doc({ received_by_me: false })]) {
      const v = billView(d)
      const texts = [v.tag, v.closed, v.change, v.amount, v.receivedBy, paidByOtherAlert(d), arrivalBar('paid', d), arrivalBar('checked', d)]
      for (const t of texts) expect(t ?? '').not.toContain('ทอน')
    }
  })

  it('a cash payment received by someone else keeps the cash text (unchanged)', () => {
    const cash = {
      method: 'cash',
      amount_due: 205,
      cash_received: 500,
      change_given: 295,
      received_by_name: 'ผู้จัดการ 1',
      received_at: RECEIVED,
      voided: null,
    }
    expect(paidByOtherAlert(doc({ received_by_me: false, payments: [cash] }))).toMatch(/ไม่ต้องรับหรือทอนเงินซ้ำ$/)
  })
})
