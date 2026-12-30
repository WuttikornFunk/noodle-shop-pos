import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OrderLine } from '../customer/cart'
import { SEND_TIMEOUT_MS, type RpcClient } from '../customer/send-order'
import {
  classifyWaiterResult,
  keepsWaiterPending,
  parseWaiterPlaceOrder,
  sendWaiterOrder,
  WAITER_SEND_TIMEOUT_MS,
} from './send-order'

// T7.2 part 2: the waiter's "ส่งเข้าครัว" (rpc waiter_place_order, part 1).
// Design: docs/design/waiter-ui.md 9.5. Pure functions only: no page uses
// them yet (part 3).

const ANSWER = {
  order_id: 42,
  replayed: false,
  bill_opened: true,
  items: [
    { item_name: 'ก๋วยเตี๋ยวไก่ตุ๋น', variant_name: 'พิเศษ', quantity: 2, line_total: 120 },
    { item_name: 'ชาไทย', variant_name: 'ราคาเดียว', quantity: 1, line_total: 25 },
  ],
  order_total: 145,
}

const PLACED = {
  orderId: 42,
  replayed: false,
  billOpened: true,
  items: [
    { itemName: 'ก๋วยเตี๋ยวไก่ตุ๋น', variantName: 'พิเศษ', quantity: 2, lineTotal: 120 },
    { itemName: 'ชาไทย', variantName: 'ราคาเดียว', quantity: 1, lineTotal: 25 },
  ],
  orderTotal: 145,
}

function pgError(message: string, code: string) {
  return { message, code, details: null, hint: null }
}

describe('parseWaiterPlaceOrder (strict)', () => {
  it('a well-formed answer, replayed or not, bill opened or not', () => {
    expect(parseWaiterPlaceOrder(ANSWER)).toEqual(PLACED)
    expect(parseWaiterPlaceOrder({ ...ANSWER, replayed: true, bill_opened: false })).toEqual({
      ...PLACED,
      replayed: true,
      billOpened: false,
    })
  })

  it.each([
    ['not an object', null],
    ['an array', [ANSWER]],
    ['no bill_opened', Object.fromEntries(Object.entries(ANSWER).filter(([k]) => k !== 'bill_opened'))],
    ['bill_opened not a boolean', { ...ANSWER, bill_opened: 'true' }],
    ['bill_opened null', { ...ANSWER, bill_opened: null }],
    ['replayed not a boolean', { ...ANSWER, replayed: 1 }],
    ['an extra key (bill_id)', { ...ANSWER, bill_id: 7 }],
    ['an extra key (table_id)', { ...ANSWER, table_id: 3 }],
    ['order_id 0', { ...ANSWER, order_id: 0 }],
    ['order_id a string', { ...ANSWER, order_id: '42' }],
    ['order_total negative', { ...ANSWER, order_total: -1 }],
    ['order_total a fraction', { ...ANSWER, order_total: 1.5 }],
    ['no items', { ...ANSWER, items: [] }],
    ['items not an array', { ...ANSWER, items: {} }],
    ['an item without a name', { ...ANSWER, items: [{ ...ANSWER.items[0], item_name: ' ' }] }],
    ['an item with quantity 0', { ...ANSWER, items: [{ ...ANSWER.items[0], quantity: 0 }] }],
    ['an item with an extra key', { ...ANSWER, items: [{ ...ANSWER.items[0], unit_price: 60 }] }],
    ['an item missing line_total', { ...ANSWER, items: [{ item_name: 'x', variant_name: 'y', quantity: 1 }] }],
  ])('%s -> null', (_, data) => {
    expect(parseWaiterPlaceOrder(data)).toBeNull()
  })
})

describe('classifyWaiterResult', () => {
  it('a well-formed answer = sent (with bill_opened)', () => {
    expect(classifyWaiterResult({ data: ANSWER, error: null })).toEqual({ kind: 'sent', order: PLACED })
  })

  it('a garbled answer = unsure (never sent)', () => {
    expect(classifyWaiterResult({ data: { ...ANSWER, bill_opened: undefined }, error: null })).toEqual({ kind: 'unsure' })
    expect(classifyWaiterResult({ data: null, error: null })).toEqual({ kind: 'unsure' })
    expect(classifyWaiterResult({})).toEqual({ kind: 'unsure' })
  })

  it.each([
    ['item_unavailable', 'P0001'],
    ['variant_unavailable', 'P0001'],
    ['option_unavailable', 'P0001'],
    ['item_not_found', 'P0001'],
    ['variant_not_sold', 'P0001'],
    ['option_not_on_item', 'P0001'],
    ['group_below_min', 'P0001'],
    ['group_above_max', 'P0001'],
    ['quantity_over_max', '22023'],
    ['invalid_lines', '22023'],
    ['total_over_max', '22023'],
    ['invalid_note', '22023'],
  ])('a dish / cart code (%s, %s) = refused with that code', (code, state) => {
    expect(classifyWaiterResult({ data: null, error: pgError(code, state) })).toEqual({ kind: 'refused', code })
  })

  it.each(['table_inactive', 'table_not_found'])('%s = table_blocked with that code', (code) => {
    expect(classifyWaiterResult({ data: null, error: pgError(code, 'P0001') })).toEqual({ kind: 'table_blocked', code })
  })

  it('staff_not_allowed = not_allowed', () => {
    expect(classifyWaiterResult({ data: null, error: pgError('staff_not_allowed', 'P0001') })).toEqual({
      kind: 'not_allowed',
    })
  })

  it.each([
    ['order_failed', 'XX000'],
    ['order_failed', 'P0001'],
    ['invalid_request_id', '22023'],
    ['invalid_request_id', 'P0001'],
    // customer-only codes and anything new: not a waiter refusal
    ['too_soon', 'P0001'],
    ['invalid_token', 'P0001'],
    ['table_not_dine_in', 'P0001'],
    ['something_new', 'P0001'],
    ['Item_Unavailable', 'P0001'],
    // a dish code with a sqlstate that is not ours
    ['item_unavailable', '42501'],
    // session expired (PostgREST 401) and network errors
    ['JWT expired', 'PGRST301'],
    ['TypeError: Failed to fetch', ''],
    ['AbortError: signal is aborted without reason', '20'],
  ])('%s (%s) = unsure', (message, code) => {
    expect(classifyWaiterResult({ data: null, error: pgError(message, code) })).toEqual({ kind: 'unsure' })
  })

  it.each([['a string'], [42], [{ message: 'item_unavailable' }], [{ code: 'P0001' }]])(
    'an error of another shape (%j) = unsure',
    (error) => {
      expect(classifyWaiterResult({ data: null, error })).toEqual({ kind: 'unsure' })
    },
  )

  it('data AND an error = the error wins (never sent)', () => {
    expect(classifyWaiterResult({ data: ANSWER, error: pgError('item_unavailable', 'P0001') })).toEqual({
      kind: 'refused',
      code: 'item_unavailable',
    })
  })
})

describe('keepsWaiterPending', () => {
  it('only unsure keeps the request id (design 9.5)', () => {
    expect(keepsWaiterPending({ kind: 'unsure' })).toBe(true)
    expect(keepsWaiterPending({ kind: 'sent', order: PLACED })).toBe(false)
    expect(keepsWaiterPending({ kind: 'refused', code: 'item_unavailable' })).toBe(false)
    expect(keepsWaiterPending({ kind: 'table_blocked', code: 'table_inactive' })).toBe(false)
    expect(keepsWaiterPending({ kind: 'not_allowed' })).toBe(false)
  })
})

describe('sendWaiterOrder', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const LINES: OrderLine[] = [{ item_id: 1, variant_id: 11, options: [], quantity: 2, dining: 'dine_in', note: null }]
  const REQ = '6f1c2a5e-8b3d-4c7a-9e21-0d4b5a6c7e8f'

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

  it('calls waiter_place_order with the table id, the six-field lines and the request id only', async () => {
    const { client, calls } = fakeClient(async () => ({ data: ANSWER, error: null }))
    const outcome = await sendWaiterOrder(client, { tableId: 3, lines: LINES, requestId: REQ })
    expect(outcome).toEqual({ kind: 'sent', order: PLACED })
    expect(calls).toHaveLength(1)
    expect(calls[0].fn).toBe('waiter_place_order')
    expect(calls[0].args).toEqual({ p_table_id: 3, p_lines: LINES, p_request_id: REQ })
    expect(JSON.stringify(calls[0].args)).not.toMatch(/price|total|token|user/)
    expect(calls[0].signal).toBeInstanceOf(AbortSignal)
  })

  it('a refusal goes through classifyWaiterResult', async () => {
    const { client } = fakeClient(async () => ({ data: null, error: pgError('staff_not_allowed', 'P0001') }))
    expect(await sendWaiterOrder(client, { tableId: 3, lines: LINES, requestId: REQ })).toEqual({ kind: 'not_allowed' })
  })

  it('a client that throws or rejects = unsure', async () => {
    const throwing: RpcClient = {
      rpc() {
        throw new Error('boom')
      },
    }
    expect(await sendWaiterOrder(throwing, { tableId: 3, lines: LINES, requestId: REQ })).toEqual({ kind: 'unsure' })
    const { client } = fakeClient(() => Promise.reject(new TypeError('Failed to fetch')))
    expect(await sendWaiterOrder(client, { tableId: 3, lines: LINES, requestId: REQ })).toEqual({ kind: 'unsure' })
  })

  it('gives up after 20 seconds (abort) = unsure, not before', async () => {
    expect(WAITER_SEND_TIMEOUT_MS).toBe(20_000)
    expect(WAITER_SEND_TIMEOUT_MS).toBe(SEND_TIMEOUT_MS)
    vi.useFakeTimers()
    let aborted = false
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
    void sendWaiterOrder(client, { tableId: 3, lines: LINES, requestId: REQ }).then((o) => (outcome = o))
    await vi.advanceTimersByTimeAsync(WAITER_SEND_TIMEOUT_MS - 1)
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
    await sendWaiterOrder(client, { tableId: 3, lines: LINES, requestId: REQ })
    expect(vi.getTimerCount()).toBe(0)
    expect((signal as AbortSignal | null)?.aborted).toBe(false)
  })
})

// T7.3 part 2 (10.10 ข้อ 5): "สั่งเพิ่ม" on a takeaway slot whose bill was
// closed meanwhile. waiter_place_order refuses with takeaway_needs_label; it
// is a refusal of the table (nothing saved), never "unsure".
describe('takeaway_needs_label (T7.3)', () => {
  it('= table_blocked with its code, not unsure', () => {
    const outcome = classifyWaiterResult({ data: null, error: pgError('takeaway_needs_label', 'P0001') })
    expect(outcome).toEqual({ kind: 'table_blocked', code: 'takeaway_needs_label' })
    expect(outcome.kind).not.toBe('unsure')
    expect(keepsWaiterPending(outcome)).toBe(false)
  })

  it('with a sqlstate that is not ours = unsure (as every other code)', () => {
    expect(classifyWaiterResult({ data: null, error: pgError('takeaway_needs_label', '42501') })).toEqual({ kind: 'unsure' })
  })
})
