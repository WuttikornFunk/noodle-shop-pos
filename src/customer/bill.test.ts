import { describe, expect, it, vi } from 'vitest'
import {
  BILL_INITIAL,
  billRoundsView,
  classifyBillResult,
  clockText,
  fetchBill,
  nextBillState,
  parseBill,
  type Bill,
  type BillAnswer,
  type BillClient,
  type BillOutcome,
  type BillState,
} from './bill'

// T5.6: the customer's bill (customer_get_bill). Strict parse, the screen
// states (loading / failed / stale), and a display with no money arithmetic
// (rule D3): every figure shown is the answer's own.

const DISH = {
  item_name: 'ข้าวไก่ตุ๋น',
  variant_name: 'พิเศษ',
  options: ['ไก่ตุ๋นเพิ่ม × 2', 'ไข่ดาว'],
  quantity: 1,
  dining: 'takeaway',
  note: 'ไม่ใส่ผัก',
  line_total: 135,
  cancelled: false,
}
const TEA = {
  item_name: 'ชาไทย',
  variant_name: 'ราคาเดียว',
  options: [],
  quantity: 2,
  dining: 'dine_in',
  note: null,
  line_total: 50,
  cancelled: false,
}
const ANSWER = {
  bill: {
    opened_at: '2026-11-17T05:30:00+00:00',
    total: 185,
    rounds: [
      { round: 1, ordered_at: '2026-11-17T05:30:10+00:00', items: [DISH, TEA] },
      { round: 2, ordered_at: '2026-11-17T05:41:00+00:00', items: [{ ...TEA, quantity: 1, line_total: 25, cancelled: true }] },
    ],
  },
  receipt: null,
}

const PARSED: Bill = {
  openedAt: '2026-11-17T05:30:00+00:00',
  total: 185,
  rounds: [
    {
      round: 1,
      orderedAt: '2026-11-17T05:30:10+00:00',
      items: [
        {
          itemName: 'ข้าวไก่ตุ๋น',
          variantName: 'พิเศษ',
          options: ['ไก่ตุ๋นเพิ่ม × 2', 'ไข่ดาว'],
          quantity: 1,
          dining: 'takeaway',
          note: 'ไม่ใส่ผัก',
          lineTotal: 135,
          cancelled: false,
        },
        { itemName: 'ชาไทย', variantName: 'ราคาเดียว', options: [], quantity: 2, dining: 'dine_in', note: null, lineTotal: 50, cancelled: false },
      ],
    },
    {
      round: 2,
      orderedAt: '2026-11-17T05:41:00+00:00',
      items: [{ itemName: 'ชาไทย', variantName: 'ราคาเดียว', options: [], quantity: 1, dining: 'dine_in', note: null, lineTotal: 25, cancelled: true }],
    },
  ],
}

function withBill(change: (bill: Record<string, unknown>) => void): unknown {
  const copy = structuredClone(ANSWER) as { bill: Record<string, unknown> }
  change(copy.bill)
  return copy
}
function withItem(change: (item: Record<string, unknown>) => void): unknown {
  return withBill((bill) => {
    const rounds = bill.rounds as { items: Record<string, unknown>[] }[]
    change(rounds[0].items[0])
  })
}

describe('parseBill', () => {
  it('a well-formed bill', () => {
    expect(parseBill(ANSWER)).toEqual({ bill: PARSED, receipt: null })
  })

  it('no open bill', () => {
    expect(parseBill({ bill: null, receipt: null })).toEqual({ bill: null, receipt: null })
  })

  it('keeps the cancelled dish with its own line_total', () => {
    const parsed = parseBill(ANSWER)!.bill!
    expect(parsed.rounds[1].items[0]).toMatchObject({ cancelled: true, lineTotal: 25 })
    expect(parsed.total).toBe(185)
  })

  const bad: [string, unknown][] = [
    ['null', null],
    ['a string', 'ok'],
    ['an array', [ANSWER]],
    ['no bill key', {}],
    ['bill undefined', { bill: undefined }],
    ['bill a string', { bill: 'x' }],
    ['bill an array', { bill: [] }],
    ['no opened_at', withBill((b) => delete b.opened_at)],
    ['opened_at not a time', withBill((b) => (b.opened_at = 'yesterday'))],
    ['opened_at a number', withBill((b) => (b.opened_at = 17))],
    ['no total', withBill((b) => delete b.total)],
    ['total a string', withBill((b) => (b.total = '185'))],
    ['total negative', withBill((b) => (b.total = -1))],
    ['total fractional', withBill((b) => (b.total = 1.5))],
    ['total NaN', withBill((b) => (b.total = Number.NaN))],
    ['total unsafe', withBill((b) => (b.total = 2 ** 60))],
    ['rounds missing', withBill((b) => delete b.rounds)],
    ['rounds an object', withBill((b) => (b.rounds = {}))],
    ['round numbers skip', withBill((b) => ((b.rounds as { round: number }[])[1].round = 3))],
    ['round numbers start at 0', withBill((b) => ((b.rounds as { round: number }[])[0].round = 0))],
    ['round a string', withBill((b) => ((b.rounds as { round: unknown }[])[0].round = '1'))],
    ['round ordered_at bad', withBill((b) => ((b.rounds as { ordered_at: unknown }[])[0].ordered_at = 'x'))],
    ['round without items', withBill((b) => ((b.rounds as { items: unknown[] }[])[0].items = []))],
    ['round items not an array', withBill((b) => ((b.rounds as { items: unknown }[])[0].items = null))],
    ['item null', withBill((b) => ((b.rounds as { items: unknown[] }[])[0].items = [null]))],
    ['item_name blank', withItem((i) => (i.item_name = '  '))],
    ['item_name missing', withItem((i) => delete i.item_name)],
    ['variant_name blank', withItem((i) => (i.variant_name = ''))],
    ['options not an array', withItem((i) => (i.options = 'ไข่ดาว'))],
    ['options hold a number', withItem((i) => (i.options = [1]))],
    ['options hold a blank', withItem((i) => (i.options = ['']))],
    ['quantity 0', withItem((i) => (i.quantity = 0))],
    ['quantity fractional', withItem((i) => (i.quantity = 1.5))],
    ['dining unknown', withItem((i) => (i.dining = 'delivery'))],
    ['dining missing', withItem((i) => delete i.dining)],
    ['note a number', withItem((i) => (i.note = 5))],
    ['note blank', withItem((i) => (i.note = ' '))],
    ['note missing', withItem((i) => delete i.note)],
    ['line_total negative', withItem((i) => (i.line_total = -5))],
    ['line_total a string', withItem((i) => (i.line_total = '135'))],
    ['line_total fractional', withItem((i) => (i.line_total = 0.5))],
    ['cancelled a string', withItem((i) => (i.cancelled = 'false'))],
    ['cancelled missing', withItem((i) => delete i.cancelled)],
  ]
  it.each(bad)('is not an answer: %s', (_name, data) => {
    expect(parseBill(data)).toBeNull()
  })
})

describe('classifyBillResult / fetchBill', () => {
  it('a good answer', () => {
    expect(classifyBillResult({ data: ANSWER, error: null })).toEqual({ kind: 'ok', answer: { bill: PARSED, receipt: null } })
  })
  it('no bill is an answer, not a failure', () => {
    expect(classifyBillResult({ data: { bill: null, receipt: null }, error: null })).toEqual({ kind: 'ok', answer: { bill: null, receipt: null } })
  })
  it('a wrong token: the same codes as the menu page', () => {
    expect(classifyBillResult({ data: null, error: { code: 'P0001', message: 'invalid_token', details: null } })).toEqual({ kind: 'invalid' })
    expect(classifyBillResult({ data: null, error: { code: '22023', message: 'invalid_token_format', details: null } })).toEqual({ kind: 'invalid' })
  })
  it('any other error, and a garbled answer, are failures', () => {
    expect(classifyBillResult({ data: null, error: { code: '500', message: 'boom' } })).toEqual({ kind: 'failed' })
    expect(classifyBillResult({ data: null, error: new Error('network') })).toEqual({ kind: 'failed' })
    expect(classifyBillResult({ data: { bill: 5 }, error: null })).toEqual({ kind: 'failed' })
    expect(classifyBillResult({ data: undefined, error: null })).toEqual({ kind: 'failed' })
  })

  function client(answer: () => Promise<{ data: unknown; error: unknown }>): BillClient & { calls: [string, Record<string, unknown>][] } {
    const calls: [string, Record<string, unknown>][] = []
    return {
      calls,
      rpc(fn, args) {
        calls.push([fn, args])
        return { abortSignal: () => answer() }
      },
    }
  }

  it('calls customer_get_bill with the token only', async () => {
    const c = client(async () => ({ data: ANSWER, error: null }))
    expect(await fetchBill(c, 'a'.repeat(32))).toEqual({ kind: 'ok', answer: { bill: PARSED, receipt: null } })
    expect(c.calls).toEqual([['customer_get_bill', { p_token: 'a'.repeat(32) }]])
  })
  it('a thrown request is a failure', async () => {
    const c = client(async () => {
      throw new Error('offline')
    })
    expect(await fetchBill(c, 'a'.repeat(32))).toEqual({ kind: 'failed' })
  })
  it('a request that never answers is aborted after the timeout', async () => {
    vi.useFakeTimers()
    try {
      const c: BillClient = {
        rpc: () => ({
          abortSignal: (signal: AbortSignal) =>
            new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
        }),
      }
      const pending = fetchBill(c, 'a'.repeat(32), 1000)
      await vi.advanceTimersByTimeAsync(1000)
      expect(await pending).toEqual({ kind: 'failed' })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('nextBillState: loading / failed / stale', () => {
  const ok = (answer: BillAnswer, at: number): { type: 'done'; outcome: BillOutcome; at: number } => ({ type: 'done', outcome: { kind: 'ok', answer }, at })
  const failed = (at: number) => ({ type: 'done' as const, outcome: { kind: 'failed' as const }, at })
  const BILL: BillAnswer = { bill: PARSED, receipt: null }

  it('starts as loading', () => {
    expect(BILL_INITIAL).toEqual({ phase: 'loading' })
  })
  it('loading -> ready', () => {
    expect(nextBillState(BILL_INITIAL, ok(BILL, 1000))).toEqual({ phase: 'ready', answer: BILL, updatedAt: 1000, stale: false, refreshing: false })
  })
  it('a first load that fails is "failed" (no number to show)', () => {
    expect(nextBillState(BILL_INITIAL, failed(5))).toEqual({ phase: 'failed' })
  })
  it('failed -> try again shows loading, not the failure', () => {
    expect(nextBillState({ phase: 'failed' }, { type: 'start' })).toEqual({ phase: 'loading' })
  })
  it('a refresh keeps the bill and says it is refreshing', () => {
    const ready = nextBillState(BILL_INITIAL, ok(BILL, 1000))
    expect(nextBillState(ready, { type: 'start' })).toEqual({ phase: 'ready', answer: BILL, updatedAt: 1000, stale: false, refreshing: true })
  })
  it('a refresh that fails keeps the old bill and its old time, marked stale', () => {
    const ready = nextBillState(BILL_INITIAL, ok(BILL, 1000))
    const refreshing = nextBillState(ready, { type: 'start' })
    expect(nextBillState(refreshing, failed(2000))).toEqual({ phase: 'ready', answer: BILL, updatedAt: 1000, stale: true, refreshing: false })
  })
  it('stays stale while refreshing again, and a good answer clears it', () => {
    const ready = nextBillState(BILL_INITIAL, ok(BILL, 1000))
    const stale = nextBillState(nextBillState(ready, { type: 'start' }), failed(2000))
    const again = nextBillState(stale, { type: 'start' })
    expect(again).toMatchObject({ phase: 'ready', stale: true, refreshing: true })
    const fresh: BillAnswer = { bill: { ...PARSED, total: 160 }, receipt: null }
    expect(nextBillState(again, ok(fresh, 3000))).toEqual({ phase: 'ready', answer: fresh, updatedAt: 3000, stale: false, refreshing: false })
  })
  it('a refresh that finds no bill any more shows the empty bill (and is fresh)', () => {
    const ready = nextBillState(BILL_INITIAL, ok(BILL, 1000))
    expect(nextBillState(ready, ok({ bill: null, receipt: null }, 2000))).toMatchObject({ phase: 'ready', answer: { bill: null, receipt: null }, stale: false })
  })
  it('a token that stopped working is "invalid", also after a good load', () => {
    expect(nextBillState(BILL_INITIAL, { type: 'done', outcome: { kind: 'invalid' }, at: 1 })).toEqual({ phase: 'invalid' })
    const ready: BillState = nextBillState(BILL_INITIAL, ok(BILL, 1000))
    expect(nextBillState(ready, { type: 'done', outcome: { kind: 'invalid' }, at: 2 })).toEqual({ phase: 'invalid' })
  })
})

describe('clockText', () => {
  it('HH:MM in the shop time (Thailand, UTC+7) whatever the phone zone', () => {
    expect(clockText('2026-11-17T05:30:00+00:00')).toBe('12:30')
    expect(clockText('2026-11-17T17:05:00Z')).toBe('00:05')
    expect(clockText(Date.parse('2026-11-17T09:07:00Z'))).toBe('16:07')
  })
  it('an unreadable time is empty, never "Invalid Date"', () => {
    expect(clockText('nope')).toBe('')
  })
})

describe('billRoundsView: no arithmetic', () => {
  const rounds = billRoundsView(PARSED)

  it('one view per round, numbered and timed as the answer says', () => {
    expect(rounds.map((r) => [r.round, r.time])).toEqual([
      [1, '12:30'],
      [2, '12:41'],
    ])
  })
  it('every price is the line_total as read; cancelled ones keep theirs', () => {
    expect(rounds.map((r) => r.lines.map((l) => l.price))).toEqual([[135, 50], [25]])
    expect(rounds[1].lines[0].cancelled).toBe(true)
  })
  it('the one-price variant is hidden, other variants are shown', () => {
    expect(rounds[0].lines[0].variant).toBe('พิเศษ')
    expect(rounds[0].lines[1].variant).toBeNull()
  })
  it('options, note, dining and quantity pass through', () => {
    expect(rounds[0].lines[0]).toMatchObject({
      name: 'ข้าวไก่ตุ๋น',
      options: ['ไก่ตุ๋นเพิ่ม × 2', 'ไข่ดาว'],
      note: 'ไม่ใส่ผัก',
      dining: 'takeaway',
      quantity: 1,
    })
  })
})
