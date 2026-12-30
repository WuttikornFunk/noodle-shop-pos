import { describe, expect, it, vi } from 'vitest'
import {
  RECEIPT_INITIAL,
  classifyReceiptResult,
  fetchReceipt,
  isReceiptToken,
  nextReceiptState,
  paidAtText,
  parseReceipt,
  receiptView,
  type Receipt,
  type ReceiptClient,
  type ReceiptOutcome,
} from './receipt'
import { RECEIPT_TEXT as T } from './texts'

// T8.1: the receipt page (customer_get_receipt). Strict parse with exact key
// sets, the token-format check that runs before any request, the screen
// states, and a display with no money arithmetic (rule D3).

const DISH = {
  item_name: 'ข้าวไก่ตุ๋น',
  variant_name: 'พิเศษ',
  options: ['ไก่ตุ๋นเพิ่ม × 2', 'ไข่ดาว'],
  quantity: 1,
  line_total: 135,
}
const TEA = { item_name: 'ชาไทย', variant_name: 'ราคาเดียว', options: [], quantity: 2, line_total: 50 }
const ANSWER = {
  receipt: { paid_at: '2026-12-06T07:32:00+00:00', method: 'cash', total: 185, items: [DISH, TEA] },
}
const PARSED: Receipt = {
  paidAt: '2026-12-06T07:32:00+00:00',
  method: 'cash',
  total: 185,
  items: [
    { itemName: 'ข้าวไก่ตุ๋น', variantName: 'พิเศษ', options: ['ไก่ตุ๋นเพิ่ม × 2', 'ไข่ดาว'], quantity: 1, lineTotal: 135 },
    { itemName: 'ชาไทย', variantName: 'ราคาเดียว', options: [], quantity: 2, lineTotal: 50 },
  ],
}

function withReceipt(change: (r: Record<string, unknown>) => void): unknown {
  const copy = structuredClone(ANSWER) as { receipt: Record<string, unknown> }
  change(copy.receipt)
  return copy
}
function withItem(change: (i: Record<string, unknown>) => void): unknown {
  return withReceipt((r) => change((r.items as Record<string, unknown>[])[0]))
}

describe('isReceiptToken', () => {
  it('32 lower-case hex characters only', () => {
    expect(isReceiptToken('0123456789abcdef0123456789abcdef')).toBe(true)
    for (const bad of [
      '',
      'a'.repeat(31),
      'a'.repeat(33),
      'A'.repeat(32),
      'g'.repeat(32),
      ' ' + 'a'.repeat(31),
      'a'.repeat(32) + '\n',
      'a'.repeat(16) + '-' + 'a'.repeat(15),
    ]) {
      expect(isReceiptToken(bad)).toBe(false)
    }
    expect(isReceiptToken(undefined)).toBe(false)
  })
})

describe('parseReceipt', () => {
  it('a well-formed receipt', () => {
    expect(parseReceipt(ANSWER)).toEqual({ receipt: PARSED })
  })
  it('no receipt', () => {
    expect(parseReceipt({ receipt: null })).toEqual({ receipt: null })
  })
  it('a 0-baht bill: no items, total 0', () => {
    expect(parseReceipt(withReceipt((r) => ((r.items = []), (r.total = 0), (r.method = 'transfer'))))).toEqual({
      receipt: { ...PARSED, items: [], total: 0, method: 'transfer' },
    })
  })

  const bad: [string, unknown][] = [
    ['null', null],
    ['a string', 'ok'],
    ['an array', [ANSWER]],
    ['no receipt key', {}],
    ['receipt undefined', { receipt: undefined }],
    ['an extra key beside receipt', { ...ANSWER, bill_id: 1 }],
    ['receipt a string', { receipt: 'x' }],
    ['receipt an array', { receipt: [] }],
    ['paid_at missing', withReceipt((r) => delete r.paid_at)],
    ['paid_at not a time', withReceipt((r) => (r.paid_at = 'yesterday'))],
    ['method unknown', withReceipt((r) => (r.method = 'card'))],
    ['method upper case', withReceipt((r) => (r.method = 'Cash'))],
    ['method missing', withReceipt((r) => delete r.method)],
    ['total a string', withReceipt((r) => (r.total = '185'))],
    ['total negative', withReceipt((r) => (r.total = -1))],
    ['total fractional', withReceipt((r) => (r.total = 1.5))],
    ['total unsafe', withReceipt((r) => (r.total = 2 ** 60))],
    ['items missing', withReceipt((r) => delete r.items)],
    ['items an object', withReceipt((r) => (r.items = {}))],
    ['an extra key in receipt (staff name)', withReceipt((r) => (r.staff = 'เด็กเสิร์ฟ 1'))],
    ['an extra key in receipt (cash received)', withReceipt((r) => (r.amount_received = 200))],
    ['an extra key in an item (note)', withItem((i) => (i.note = 'ไม่ใส่ผัก'))],
    ['an extra key in an item (dining)', withItem((i) => (i.dining = 'takeaway'))],
    ['item null', withReceipt((r) => (r.items = [null]))],
    ['item_name blank', withItem((i) => (i.item_name = ' '))],
    ['item_name missing', withItem((i) => delete i.item_name)],
    ['variant_name blank', withItem((i) => (i.variant_name = ''))],
    ['options not an array', withItem((i) => (i.options = 'ไข่ดาว'))],
    ['options hold a blank', withItem((i) => (i.options = ['']))],
    ['quantity 0', withItem((i) => (i.quantity = 0))],
    ['quantity fractional', withItem((i) => (i.quantity = 1.5))],
    ['line_total negative', withItem((i) => (i.line_total = -5))],
    ['line_total a string', withItem((i) => (i.line_total = '135'))],
    ['line_total missing', withItem((i) => delete i.line_total)],
  ]
  it.each(bad)('is not an answer: %s', (_name, data) => {
    expect(parseReceipt(data)).toBeNull()
  })
})

describe('classifyReceiptResult / fetchReceipt', () => {
  it('a good answer, and "no receipt" is an answer', () => {
    expect(classifyReceiptResult({ data: ANSWER, error: null })).toEqual({ kind: 'ok', answer: { receipt: PARSED } })
    expect(classifyReceiptResult({ data: { receipt: null }, error: null })).toEqual({ kind: 'ok', answer: { receipt: null } })
  })
  it('every error and every garbled answer is a failure (no error kept)', () => {
    expect(classifyReceiptResult({ data: null, error: { code: 'P0001', message: 'invalid_token' } })).toEqual({ kind: 'failed' })
    expect(classifyReceiptResult({ data: null, error: new Error('network') })).toEqual({ kind: 'failed' })
    expect(classifyReceiptResult({ data: { receipt: 5 }, error: null })).toEqual({ kind: 'failed' })
    expect(classifyReceiptResult({ data: undefined, error: null })).toEqual({ kind: 'failed' })
  })

  function client(answer: () => Promise<{ data: unknown; error: unknown }>): ReceiptClient & { calls: [string, Record<string, unknown>][] } {
    const calls: [string, Record<string, unknown>][] = []
    return {
      calls,
      rpc(fn, args) {
        calls.push([fn, args])
        return { abortSignal: () => answer() }
      },
    }
  }
  it('calls customer_get_receipt with the token only', async () => {
    const c = client(async () => ({ data: ANSWER, error: null }))
    expect(await fetchReceipt(c, 'a'.repeat(32))).toEqual({ kind: 'ok', answer: { receipt: PARSED } })
    expect(c.calls).toEqual([['customer_get_receipt', { p_token: 'a'.repeat(32) }]])
  })
  it('a thrown request is a failure', async () => {
    const c = client(async () => {
      throw new Error('offline')
    })
    expect(await fetchReceipt(c, 'a'.repeat(32))).toEqual({ kind: 'failed' })
  })
  it('a request that never answers is aborted after the timeout', async () => {
    vi.useFakeTimers()
    try {
      const c: ReceiptClient = {
        rpc: () => ({
          abortSignal: (signal: AbortSignal) =>
            new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
        }),
      }
      const pending = fetchReceipt(c, 'a'.repeat(32), 1000)
      await vi.advanceTimersByTimeAsync(1000)
      expect(await pending).toEqual({ kind: 'failed' })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('nextReceiptState', () => {
  const ok = (receipt: Receipt | null): { type: 'done'; outcome: ReceiptOutcome } => ({ type: 'done', outcome: { kind: 'ok', answer: { receipt } } })
  const failed = { type: 'done' as const, outcome: { kind: 'failed' as const } }

  it('starts as loading', () => {
    expect(RECEIPT_INITIAL).toEqual({ phase: 'loading' })
  })
  it('loading -> receipt / not found / failed', () => {
    expect(nextReceiptState(RECEIPT_INITIAL, ok(PARSED))).toEqual({ phase: 'ready', receipt: PARSED })
    expect(nextReceiptState(RECEIPT_INITIAL, ok(null))).toEqual({ phase: 'notFound' })
    expect(nextReceiptState(RECEIPT_INITIAL, failed)).toEqual({ phase: 'failed' })
  })
  it('failed -> try again shows loading', () => {
    expect(nextReceiptState({ phase: 'failed' }, { type: 'start' })).toEqual({ phase: 'loading' })
  })
  it('a refetch keeps the receipt on screen; a failed refetch keeps it too', () => {
    const ready = { phase: 'ready' as const, receipt: PARSED }
    expect(nextReceiptState(ready, { type: 'start' })).toEqual(ready)
    expect(nextReceiptState(ready, failed)).toEqual(ready)
  })
  it('a refetch that finds no receipt (voided) switches to not found', () => {
    expect(nextReceiptState({ phase: 'ready', receipt: PARSED }, ok(null))).toEqual({ phase: 'notFound' })
  })
})

describe('paidAtText: the shop\'s time (Asia/Bangkok), Buddhist year', () => {
  it.each([
    ['2026-12-06T07:32:00+00:00', '6 ธ.ค. 2569 · 14:32'],
    ['2026-12-06T18:00:00+00:00', '7 ธ.ค. 2569 · 01:00'], // past midnight in Thailand
    ['2026-01-01T16:59:00+00:00', '1 ม.ค. 2569 · 23:59'],
    ['2026-05-09T00:05:00+00:00', '9 พ.ค. 2569 · 07:05'],
    ['2026-08-31T17:00:00+00:00', '1 ก.ย. 2569 · 00:00'],
  ])('%s -> %s', (iso, text) => {
    expect(paidAtText(iso)).toBe(text)
  })
  it('an unreadable time is empty', () => {
    expect(paidAtText('x')).toBe('')
  })
})

describe('receiptView: words only, no money arithmetic', () => {
  it('hides the one-price variant, joins options, keeps every figure as read', () => {
    const view = receiptView(PARSED)
    expect(view.lines).toEqual([
      { name: 'ข้าวไก่ตุ๋น', variant: 'พิเศษ', options: 'ไก่ตุ๋นเพิ่ม × 2 · ไข่ดาว', quantity: 1, price: 135 },
      { name: 'ชาไทย', variant: null, options: null, quantity: 2, price: 50 },
    ])
    expect(view.total).toBe(185)
    expect(view.paidAt).toBe('6 ธ.ค. 2569 · 14:32')
    expect(view.method).toBe('cash')
  })
  it('the total is the receipt\'s own even when it is not the sum of the lines', () => {
    expect(receiptView({ ...PARSED, total: 170 }).total).toBe(170)
  })
  it('a 0-baht bill has no lines and total 0', () => {
    const view = receiptView({ ...PARSED, items: [], total: 0 })
    expect(view.lines).toEqual([])
    expect(view.total).toBe(0)
  })
})

describe('RECEIPT_TEXT', () => {
  it('the Thai texts of the receipt page', () => {
    expect(T.heading).toBe('ใบเสร็จรับเงิน')
    expect(T.loading).toBe('กำลังโหลด…')
    expect(T.paidAt('6 ธ.ค. 2569 · 14:32')).toBe('ชำระเมื่อ 6 ธ.ค. 2569 · 14:32')
    expect(T.quantity(2)).toBe('× 2')
    expect(T.baht(135)).toBe('135 บาท')
    expect(T.total(185)).toBe('ยอดรวม 185 บาท')
    expect(T.total(0)).toBe('ยอดรวม 0 บาท')
    expect(T.noItems).toBe('ไม่มีรายการ')
    expect(T.method('cash')).toBe('วิธีชำระ: เงินสด')
    expect(T.method('transfer')).toBe('วิธีชำระ: โอน')
    expect(T.notTaxInvoice).toBe('ใบเสร็จนี้ไม่ใช่ใบกำกับภาษี')
    expect(T.notFound).toBe('ไม่พบใบเสร็จ')
    expect(T.notFoundHint).toBe('กรุณาตรวจลิงก์ หรือสอบถามพนักงานที่ร้าน')
    expect(T.failed).toBe('โหลดใบเสร็จไม่สำเร็จ กรุณาตรวจสอบอินเทอร์เน็ต')
    expect(T.retry).toBe('ลองใหม่')
  })
  it('not found and failed read differently', () => {
    expect(T.failed).not.toContain(T.notFound)
  })
})
