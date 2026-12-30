import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CartLine, OrderLine } from './cart'
import { refusedText } from './reason-text'
import {
  DEFAULT_WAIT_SECONDS,
  SEND_TIMEOUT_MS,
  canSend,
  classifySendResult,
  createSendGuard,
  keepsPending,
  parsePlaceOrder,
  secondsLeft,
  sendOrder,
  sentRows,
  totalChanged,
  type PlacedOrder,
  type RpcClient,
} from './send-order'

// T5.4b: sending the cart with customer_place_order (T5.4a). Every answer
// becomes one of five outcomes; only a strictly well-formed answer is
// "sent". A lost or garbled answer is "unsure": never shown as sent, the
// cart stays, and a retry with the same request id cannot order twice.
// Money rule D3: the figures shown come from the answer; nothing computed.

const ANSWER = {
  order_id: 41,
  replayed: false,
  items: [
    { item_name: 'ก๋วยเตี๋ยวไก่ตุ๋น', variant_name: 'พิเศษ', quantity: 2, line_total: 120 },
    { item_name: 'ชาไทย', variant_name: 'ราคาเดียว', quantity: 1, line_total: 25 },
  ],
  order_total: 145,
}

const PLACED: PlacedOrder = {
  orderId: 41,
  replayed: false,
  items: [
    { itemName: 'ก๋วยเตี๋ยวไก่ตุ๋น', variantName: 'พิเศษ', quantity: 2, lineTotal: 120 },
    { itemName: 'ชาไทย', variantName: 'ราคาเดียว', quantity: 1, lineTotal: 25 },
  ],
  orderTotal: 145,
}

function pgError(message: string, code: string, details: unknown = null) {
  return { message, code, details, hint: null }
}

describe('parsePlaceOrder', () => {
  it('a well-formed answer', () => {
    expect(parsePlaceOrder(ANSWER)).toEqual(PLACED)
    expect(parsePlaceOrder({ ...ANSWER, replayed: true })).toEqual({ ...PLACED, replayed: true })
  })

  const bad: [string, unknown][] = [
    ['null', null],
    ['a string', 'ok'],
    ['an array', [ANSWER]],
    ['no order_id', { ...ANSWER, order_id: undefined }],
    ['order_id a string', { ...ANSWER, order_id: '41' }],
    ['order_id 0', { ...ANSWER, order_id: 0 }],
    ['order_id not whole', { ...ANSWER, order_id: 4.5 }],
    ['replayed missing', { ...ANSWER, replayed: undefined }],
    ['replayed a string', { ...ANSWER, replayed: 'false' }],
    ['items missing', { ...ANSWER, items: undefined }],
    ['items not an array', { ...ANSWER, items: {} }],
    ['items empty', { ...ANSWER, items: [] }],
    ['an item null', { ...ANSWER, items: [null] }],
    ['item_name missing', { ...ANSWER, items: [{ ...ANSWER.items[0], item_name: undefined }] }],
    ['item_name empty', { ...ANSWER, items: [{ ...ANSWER.items[0], item_name: '' }] }],
    ['variant_name a number', { ...ANSWER, items: [{ ...ANSWER.items[0], variant_name: 1 }] }],
    ['quantity 0', { ...ANSWER, items: [{ ...ANSWER.items[0], quantity: 0 }] }],
    ['quantity a string', { ...ANSWER, items: [{ ...ANSWER.items[0], quantity: '2' }] }],
    ['line_total negative', { ...ANSWER, items: [{ ...ANSWER.items[0], line_total: -1 }] }],
    ['line_total not whole', { ...ANSWER, items: [{ ...ANSWER.items[0], line_total: 60.5 }] }],
    ['line_total a string', { ...ANSWER, items: [{ ...ANSWER.items[0], line_total: '120' }] }],
    ['order_total missing', { ...ANSWER, order_total: undefined }],
    ['order_total a string', { ...ANSWER, order_total: '145' }],
    ['order_total negative', { ...ANSWER, order_total: -5 }],
    ['order_total NaN', { ...ANSWER, order_total: Number.NaN }],
  ]
  it.each(bad)('anything else (%s) = null, never "sent"', (_label, data) => {
    expect(parsePlaceOrder(data)).toBeNull()
  })
})

describe('classifySendResult', () => {
  it('ก. a well-formed answer = sent (replayed or not, same outcome)', () => {
    expect(classifySendResult({ data: ANSWER, error: null })).toEqual({ kind: 'sent', order: PLACED })
    expect(classifySendResult({ data: { ...ANSWER, replayed: true }, error: null })).toEqual({
      kind: 'sent',
      order: { ...PLACED, replayed: true },
    })
  })

  it.each([
    ['item_unavailable', 'P0001'],
    ['variant_unavailable', 'P0001'],
    ['option_unavailable', 'P0001'],
    ['item_not_found', 'P0001'],
    ['group_below_min', 'P0001'],
    ['group_above_max', 'P0001'],
    ['quantity_over_max', '22023'],
    ['invalid_lines', '22023'],
    ['invalid_note', '22023'],
    ['total_over_max', '22023'],
    ['duplicate_option', '22023'],
    ['invalid_request_id', 'P0001'],
  ])('ข. %s (%s) = refused, with its code', (code, sqlstate) => {
    expect(classifySendResult({ data: null, error: pgError(code, sqlstate) })).toEqual({ kind: 'refused', code })
  })

  it('ค. too_soon = wait, seconds from error.details', () => {
    expect(classifySendResult({ data: null, error: pgError('too_soon', 'P0001', '7') })).toEqual({
      kind: 'too_soon',
      seconds: 7,
    })
    expect(classifySendResult({ data: null, error: pgError('too_soon', 'P0001', 3) })).toEqual({
      kind: 'too_soon',
      seconds: 3,
    })
  })

  it.each([
    ['missing', null],
    ['empty', ''],
    ['not a number', 'soon'],
    ['zero', '0'],
    ['negative', '-4'],
    ['not whole', '2.5'],
    ['with text', '7 seconds'],
    ['an object', { s: 7 }],
    ['absurdly long', '99999999'],
  ])('ค. too_soon with details %s = wait %d seconds by default', (_label, details) => {
    expect(DEFAULT_WAIT_SECONDS).toBe(10)
    expect(classifySendResult({ data: null, error: pgError('too_soon', 'P0001', details) })).toEqual({
      kind: 'too_soon',
      seconds: 10,
    })
  })

  it.each([
    ['invalid_token_format', '22023'],
    ['invalid_token', 'P0001'],
    ['table_inactive', 'P0001'],
    ['table_not_found', 'P0001'],
    ['table_not_dine_in', 'P0001'],
  ])('the table cannot order through this link: %s', (code, sqlstate) => {
    expect(classifySendResult({ data: null, error: pgError(code, sqlstate) })).toEqual({ kind: 'table_blocked' })
  })

  const unsure: [string, { data?: unknown; error?: unknown }][] = [
    ['network down (supabase-js)', { data: null, error: pgError('TypeError: Failed to fetch', '') }],
    ['aborted / timed out', { data: null, error: pgError('AbortError: signal is aborted without reason', '20') }],
    ['order_failed', { data: null, error: pgError('order_failed', 'XX000') }],
    ['an unknown sqlstate', { data: null, error: pgError('item_unavailable', '42501') }],
    ['a message that is not a code', { data: null, error: pgError('permission denied for function', 'P0001') }],
    ['an error that is a string', { data: null, error: 'boom' }],
    ['an error without code', { data: null, error: { message: 'item_unavailable' } }],
    ['no data and no error', { data: null, error: null }],
    ['a garbled answer', { data: { ok: true }, error: null }],
    ['an answer with a garbled total', { data: { ...ANSWER, order_total: '145' }, error: null }],
    ['nothing at all', {}],
  ]
  it.each(unsure)('ง. %s = unsure (never sent)', (_label, result) => {
    expect(classifySendResult(result)).toEqual({ kind: 'unsure' })
  })

  it('ง. data AND an error = the error wins (never sent)', () => {
    expect(classifySendResult({ data: ANSWER, error: pgError('order_failed', 'XX000') })).toEqual({ kind: 'unsure' })
  })
})

describe('keepsPending', () => {
  it('sent and clear refusals forget the request id; wait and unsure keep it', () => {
    expect(keepsPending({ kind: 'sent', order: PLACED })).toBe(false)
    expect(keepsPending({ kind: 'refused', code: 'item_unavailable' })).toBe(false)
    expect(keepsPending({ kind: 'table_blocked' })).toBe(false)
    expect(keepsPending({ kind: 'too_soon', seconds: 5 })).toBe(true)
    expect(keepsPending({ kind: 'unsure' })).toBe(true)
  })
})

describe('refusedText (reason-text.ts, one table)', () => {
  it.each([
    ['item_unavailable', 'มีรายการที่หมดแล้ว'],
    ['option_unavailable', 'มีรายการที่หมดแล้ว'],
    ['item_not_found', 'มีรายการที่ไม่มีในเมนูแล้ว'],
    ['variant_not_sold', 'มีรายการที่ไม่มีในเมนูแล้ว'],
    ['group_below_min', 'มีรายการที่ยังเลือกไม่ครบ'],
    ['group_above_max', 'มีรายการที่เลือกเกินที่กำหนด'],
    ['quantity_over_max', 'สั่งได้ไม่เกิน 50 ชิ้นต่อรายการ'],
    ['invalid_lines', 'ส่งได้ไม่เกิน 50 รายการต่อครั้ง'],
    ['total_over_max', 'ยอดรวมมากเกินไป กรุณาแบ่งส่งหลายครั้ง'],
    ['invalid_note', 'มีหมายเหตุที่ไม่ถูกต้อง'],
    ['invalid_request_id', 'กรุณากดส่งอีกครั้ง'],
  ])('%s -> %s', (code, text) => {
    expect(refusedText(code)).toBe(text)
  })

  it.each(['duplicate_option', 'something_new', '', null, undefined])('anything else (%j) -> general text', (code) => {
    expect(refusedText(code)).toBe('กรุณาตรวจรายการในตะกร้าแล้วลองใหม่')
  })
})

describe('sendOrder', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const LINES: OrderLine[] = [{ item_id: 1, variant_id: 11, options: [], quantity: 2, dining: 'dine_in', note: null }]
  const REQ = '6f1c2a5e-8b3d-4c7a-9e21-0d4b5a6c7e8f'
  const TOKEN = '0123456789abcdef0123456789abcdef'

  function fakeClient(answer: (signal: AbortSignal) => Promise<{ data: unknown; error: unknown }>) {
    const calls: { fn: string; args: unknown; signal: AbortSignal | null }[] = []
    const client: RpcClient = {
      rpc(fn, args) {
        const call = { fn, args, signal: null as AbortSignal | null }
        calls.push(call)
        return {
          abortSignal(signal) {
            call.signal = signal
            return answer(signal)
          },
        }
      },
    }
    return { client, calls }
  }

  it('calls customer_place_order with the token, the six-field lines and the request id only', async () => {
    const { client, calls } = fakeClient(async () => ({ data: ANSWER, error: null }))
    const outcome = await sendOrder(client, { token: TOKEN, lines: LINES, requestId: REQ })
    expect(outcome).toEqual({ kind: 'sent', order: PLACED })
    expect(calls).toHaveLength(1)
    expect(calls[0].fn).toBe('customer_place_order')
    expect(calls[0].args).toEqual({ p_token: TOKEN, p_lines: LINES, p_request_id: REQ })
    expect(JSON.stringify(calls[0].args)).not.toMatch(/price|total/)
    expect(calls[0].signal).toBeInstanceOf(AbortSignal)
  })

  it('a refusal goes through classifySendResult', async () => {
    const { client } = fakeClient(async () => ({ data: null, error: pgError('item_unavailable', 'P0001') }))
    expect(await sendOrder(client, { token: TOKEN, lines: LINES, requestId: REQ })).toEqual({
      kind: 'refused',
      code: 'item_unavailable',
    })
  })

  it('a client that throws or rejects = unsure', async () => {
    const throwing: RpcClient = {
      rpc() {
        throw new Error('boom')
      },
    }
    expect(await sendOrder(throwing, { token: TOKEN, lines: LINES, requestId: REQ })).toEqual({ kind: 'unsure' })
    const { client } = fakeClient(() => Promise.reject(new TypeError('Failed to fetch')))
    expect(await sendOrder(client, { token: TOKEN, lines: LINES, requestId: REQ })).toEqual({ kind: 'unsure' })
  })

  it('gives up after 20 seconds (abort) = unsure, not before', async () => {
    expect(SEND_TIMEOUT_MS).toBe(20_000)
    vi.useFakeTimers()
    let aborted = false
    // Like supabase-js: an aborted request resolves with an AbortError.
    const { client } = fakeClient(
      (signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true
            resolve({ data: null, error: pgError('AbortError: signal is aborted without reason', '20') })
          })
        }),
    )
    let outcome: unknown = 'pending'
    void sendOrder(client, { token: TOKEN, lines: LINES, requestId: REQ }).then((o) => (outcome = o))
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1)
    expect(aborted).toBe(false)
    expect(outcome).toBe('pending')
    await vi.advanceTimersByTimeAsync(1)
    expect(aborted).toBe(true)
    expect(outcome).toEqual({ kind: 'unsure' })
  })

  it('a quick answer clears the timer (no abort later)', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | null = null
    const { client } = fakeClient(async (s) => {
      signal = s
      return { data: ANSWER, error: null }
    })
    await sendOrder(client, { token: TOKEN, lines: LINES, requestId: REQ })
    expect(vi.getTimerCount()).toBe(0)
    expect((signal as AbortSignal | null)?.aborted).toBe(false)
  })
})

describe('secondsLeft (the too_soon countdown)', () => {
  const NOW = 1_000_000
  it('counts whole seconds up, down to 0', () => {
    const until = NOW + 7000
    expect(secondsLeft(until, NOW)).toBe(7)
    expect(secondsLeft(until, NOW + 1)).toBe(7)
    expect(secondsLeft(until, NOW + 1000)).toBe(6)
    expect(secondsLeft(until, NOW + 6999)).toBe(1)
    expect(secondsLeft(until, NOW + 7000)).toBe(0)
    expect(secondsLeft(until, NOW + 99_000)).toBe(0)
  })
})

describe('createSendGuard (no double send)', () => {
  it('a second start before finish is refused, even in the same frame', () => {
    const guard = createSendGuard()
    expect(guard.busy()).toBe(false)
    expect(guard.tryStart()).toBe(true)
    expect(guard.tryStart()).toBe(false)
    expect(guard.tryStart()).toBe(false)
    expect(guard.busy()).toBe(true)
    guard.finish()
    expect(guard.busy()).toBe(false)
    expect(guard.tryStart()).toBe(true)
  })

  it('two presses in a row call send once', async () => {
    const guard = createSendGuard()
    let sends = 0
    const press = async () => {
      if (!guard.tryStart()) return
      try {
        sends++
        await Promise.resolve()
      } finally {
        guard.finish()
      }
    }
    await Promise.all([press(), press()])
    expect(sends).toBe(1)
  })
})

describe('canSend', () => {
  const ready = { status: 'ready' as const, price: { lines: [], total: 145, canSubmit: true } }
  const base = { lineCount: 2, price: ready, sending: false, waitUntil: null, now: 1000 }

  it('a priced cart that can be submitted', () => {
    expect(canSend(base)).toBe(true)
  })

  it.each([
    ['empty cart', { lineCount: 0 }],
    ['price loading', { price: { status: 'loading' as const } }],
    ['price failed', { price: { status: 'failed' as const, retry: () => {} } }],
    ['price idle', { price: { status: 'idle' as const } }],
    ['price says cannot submit', { price: { status: 'ready' as const, price: { lines: [], total: 0, canSubmit: false } } }],
    ['already sending', { sending: true }],
    ['waiting after too_soon', { waitUntil: 5000 }],
  ])('not when: %s', (_label, change) => {
    expect(canSend({ ...base, ...change })).toBe(false)
  })

  it('again once the wait is over', () => {
    expect(canSend({ ...base, waitUntil: 1000 })).toBe(true)
  })
})

describe('sentRows (the "ส่งออเดอร์แล้ว" list)', () => {
  function line(itemName: string, variantName: string | null): CartLine {
    return {
      key: itemName,
      item_id: 1,
      variant_id: 1,
      options: [],
      quantity: 1,
      dining: 'dine_in',
      note: null,
      display: { itemName, variantName, options: [] },
    }
  }

  it('names, quantities and line totals are the answer\'s', () => {
    expect(sentRows(PLACED.items, [line('ก๋วยเตี๋ยวไก่ตุ๋น', 'พิเศษ'), line('ชาไทย', 'พิเศษ')])).toEqual([
      { itemName: 'ก๋วยเตี๋ยวไก่ตุ๋น', variantName: 'พิเศษ', quantity: 2, lineTotal: 120 },
      { itemName: 'ชาไทย', variantName: 'ราคาเดียว', quantity: 1, lineTotal: 25 },
    ])
  })

  it('a one-price dish (the cart line showed no variant) hides the variant name, as the cart did', () => {
    expect(sentRows(PLACED.items, [line('ก๋วยเตี๋ยวไก่ตุ๋น', 'พิเศษ'), line('ชาไทย', null)])[1].variantName).toBeNull()
  })

  it('when the lines do not match the cart sent (count or name), every variant name is shown', () => {
    expect(sentRows(PLACED.items, [line('ชาไทย', null)]).map((r) => r.variantName)).toEqual(['พิเศษ', 'ราคาเดียว'])
    expect(
      sentRows(PLACED.items, [line('ก๋วยเตี๋ยวไก่ตุ๋น', 'พิเศษ'), line('โอเลี้ยง', null)]).map((r) => r.variantName),
    ).toEqual(['พิเศษ', 'ราคาเดียว'])
  })
})

describe('totalChanged (compare only, never compute)', () => {
  it('the same total shown in the cart = no notice', () => {
    expect(totalChanged(145, 145)).toBe(false)
  })
  it('a different total = notice', () => {
    expect(totalChanged(140, 145)).toBe(true)
  })
  it('no total was shown = no notice', () => {
    expect(totalChanged(null, 145)).toBe(false)
  })
})
