import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OrderLine } from '../customer/cart'
import { priceCart } from '../customer/price-cart'
import { SEND_TIMEOUT_MS, type RpcClient } from '../customer/send-order'
import { classifyWaiterResult, keepsWaiterPending } from './send-order'
import { classifyTakeawayResult, parseTakeawayOpen, sendTakeawayOpen } from './takeaway-send'

// T7.3 part 2: opening a takeaway, rpc waiter_open_takeaway (part 1, design
// docs/design/waiter-ui.md 10.5 / 10.7). Strict parse, outcomes, and what
// is sent: never a table id (the draft's table id 0 lives in localStorage
// keys only, 10.10 ข้อ 1).

const ANSWER = {
  order_id: 42,
  replayed: false,
  table_id: 8,
  table_name: 'ห่อกลับ 2',
  customer_label: 'คุณเอ',
  items: [{ item_name: 'ชาไทย', variant_name: 'ราคาเดียว', quantity: 2, line_total: 50 }],
  order_total: 50,
}

const OPENED = {
  orderId: 42,
  replayed: false,
  tableId: 8,
  tableName: 'ห่อกลับ 2',
  customerLabel: 'คุณเอ',
  items: [{ itemName: 'ชาไทย', variantName: 'ราคาเดียว', quantity: 2, lineTotal: 50 }],
  orderTotal: 50,
}

function pgError(message: string, code: string) {
  return { message, code, details: null, hint: null }
}

describe('parseTakeawayOpen (strict)', () => {
  it('reads a well-formed answer', () => {
    expect(parseTakeawayOpen(ANSWER)).toEqual(OPENED)
    expect(parseTakeawayOpen({ ...ANSWER, replayed: true })).toEqual({ ...OPENED, replayed: true })
  })

  it.each<[string, unknown]>([
    ['not an object', []],
    ['an extra key', { ...ANSWER, bill_id: 7 }],
    ['an extra key (bill_opened of waiter_place_order)', { ...ANSWER, bill_opened: true }],
    ['no table_id', { ...ANSWER, table_id: undefined }],
    ['table_id 0', { ...ANSWER, table_id: 0 }],
    ['table_id not a number', { ...ANSWER, table_id: '8' }],
    ['an empty table_name', { ...ANSWER, table_name: '' }],
    ['customer_label null', { ...ANSWER, customer_label: null }],
    ['customer_label empty', { ...ANSWER, customer_label: '' }],
    ['customer_label a number', { ...ANSWER, customer_label: 5 }],
    ['an item with an extra key', { ...ANSWER, items: [{ ...ANSWER.items[0], unit_price: 25 }] }],
    ['no items', { ...ANSWER, items: [] }],
    ['order_total not money', { ...ANSWER, order_total: -1 }],
  ])('%s -> null', (_l, data) => {
    expect(parseTakeawayOpen(data)).toBeNull()
  })
})

describe('classifyTakeawayResult', () => {
  it('a well-formed answer = sent; garbled = unsure', () => {
    expect(classifyTakeawayResult({ data: ANSWER, error: null })).toEqual({ kind: 'sent', order: OPENED })
    expect(classifyTakeawayResult({ data: { ...ANSWER, customer_label: null }, error: null })).toEqual({ kind: 'unsure' })
    expect(classifyTakeawayResult({ data: null, error: null })).toEqual({ kind: 'unsure' })
  })

  it.each([
    ['takeaway_full', 'P0001'],
    ['invalid_customer_label', '22023'],
  ])('%s (%s) = refused with its code (nothing saved)', (code, state) => {
    expect(classifyTakeawayResult({ data: null, error: pgError(code, state) })).toEqual({ kind: 'refused', code })
  })

  it.each([
    ['staff_not_allowed', 'P0001'],
    ['item_unavailable', 'P0001'],
    ['invalid_lines', '22023'],
    ['order_failed', 'XX000'],
    ['invalid_request_id', 'P0001'],
    ['something_new', 'P0001'],
    ['TypeError: Failed to fetch', ''],
  ])('other errors (%s) are classified as for waiter_place_order', (message, state) => {
    const error = pgError(message, state)
    expect(classifyTakeawayResult({ data: null, error })).toEqual(classifyWaiterResult({ data: null, error }))
  })

  it('takeaway_full with a sqlstate that is not ours = unsure', () => {
    expect(classifyTakeawayResult({ data: null, error: pgError('takeaway_full', '42501') })).toEqual({ kind: 'unsure' })
  })

  it('only unsure keeps the request id', () => {
    expect(keepsWaiterPending({ kind: 'refused', code: 'takeaway_full' })).toBe(false)
    expect(keepsWaiterPending({ kind: 'unsure' })).toBe(true)
  })
})

const LINES: OrderLine[] = [{ item_id: 1, variant_id: 11, options: [], quantity: 2, dining: 'takeaway', note: null }]
const REQ = '6f1c2a5e-8b3d-4c7a-9e21-0d4b5a6c7e8f'

function fakeClient(answer: (signal: AbortSignal) => Promise<{ data: unknown; error: unknown }>) {
  const calls: { fn: string; args: Record<string, unknown>; signal: AbortSignal | null }[] = []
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

describe('sendTakeawayOpen', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('calls waiter_open_takeaway with the name, the lines and the request id only: no table id', async () => {
    const { client, calls } = fakeClient(async () => ({ data: ANSWER, error: null }))
    expect(await sendTakeawayOpen(client, { label: 'คุณเอ', lines: LINES, requestId: REQ })).toEqual({
      kind: 'sent',
      order: OPENED,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].fn).toBe('waiter_open_takeaway')
    expect(calls[0].args).toEqual({ p_customer_label: 'คุณเอ', p_lines: LINES, p_request_id: REQ })
    expect(Object.keys(calls[0].args)).not.toContain('p_table_id')
    expect(JSON.stringify(calls[0].args)).not.toMatch(/table|price|total|token|user/)
    expect(calls[0].signal).toBeInstanceOf(AbortSignal)
  })

  it('a client that throws or rejects = unsure', async () => {
    const throwing: RpcClient = {
      rpc() {
        throw new Error('boom')
      },
    }
    expect(await sendTakeawayOpen(throwing, { label: 'คุณเอ', lines: LINES, requestId: REQ })).toEqual({ kind: 'unsure' })
    const { client } = fakeClient(() => Promise.reject(new TypeError('Failed to fetch')))
    expect(await sendTakeawayOpen(client, { label: 'คุณเอ', lines: LINES, requestId: REQ })).toEqual({ kind: 'unsure' })
  })

  it('gives up after 20 seconds (abort) = unsure', async () => {
    vi.useFakeTimers()
    const { client } = fakeClient(
      (signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () =>
            resolve({ data: null, error: pgError('AbortError: signal is aborted without reason', '20') }),
          )
        }),
    )
    let outcome: unknown = 'pending'
    void sendTakeawayOpen(client, { label: 'คุณเอ', lines: LINES, requestId: REQ }).then((o) => (outcome = o))
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1)
    expect(outcome).toBe('pending')
    await vi.advanceTimersByTimeAsync(1)
    expect(outcome).toEqual({ kind: 'unsure' })
  })
})

describe('price_cart for the takeaway draft (10.10 ข้อ 1)', () => {
  it('receives the lines only: never the draft table id 0', async () => {
    const calls: { fn: string; args: unknown }[] = []
    const client = {
      rpc: async (fn: string, args: unknown) => {
        calls.push({ fn, args })
        return { data: null, error: { message: 'x' } }
      },
    }
    await priceCart(client as unknown as Parameters<typeof priceCart>[0], LINES).catch(() => {})
    expect(calls).toEqual([{ fn: 'price_cart', args: { p_lines: LINES } }])
  })
})
