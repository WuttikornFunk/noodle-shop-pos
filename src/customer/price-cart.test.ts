import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrderLine } from './cart'
import { createPricer, parsePriceCart, PRICE_DEBOUNCE_MS, priceCart, type PriceState } from './price-cart'

// T5.3b: every money figure on the customer pages comes from the rpc
// price_cart (T5.3a, rule D3). The page never adds, subtracts or multiplies.
// Requests may overlap: they are debounced (~300ms) and an answer older
// than the latest request is thrown away (request sequence number).

const LINE: OrderLine = {
  item_id: 1,
  variant_id: 11,
  options: [],
  quantity: 1,
  dining: 'dine_in',
  note: null,
}

describe('parsePriceCart', () => {
  const ok = {
    lines: [
      { index: 0, ok: true, unit_price: 135, line_total: 270, reason: null },
      { index: 1, ok: false, unit_price: null, line_total: null, reason: 'item_unavailable' },
    ],
    total: 270,
    can_submit: false,
  }

  it('reads the server answer as is', () => {
    expect(parsePriceCart(ok, 2)).toEqual({
      lines: [
        { index: 0, ok: true, unitPrice: 135, lineTotal: 270 },
        { index: 1, ok: false, reason: 'item_unavailable' },
      ],
      total: 270,
      canSubmit: false,
    })
  })

  it.each<[string, unknown]>([
    ['null', null],
    ['no lines', { total: 0, can_submit: false }],
    ['wrong number of lines', { ...ok, lines: [ok.lines[0]] }],
    ['index out of order', { ...ok, lines: [ok.lines[1], ok.lines[0]] }],
    ['total not a whole number', { ...ok, total: 1.5 }],
    ['total a string', { ...ok, total: '270' }],
    ['ok line without line_total', { ...ok, lines: [{ ...ok.lines[0], line_total: null }, ok.lines[1]] }],
    ['failed line without reason', { ...ok, lines: [ok.lines[0], { ...ok.lines[1], reason: null }] }],
    ['can_submit missing', { lines: ok.lines, total: 270 }],
  ])('a malformed answer (%s) throws: never a guessed figure', (_label, data) => {
    expect(() => parsePriceCart(data, 2)).toThrow()
  })
})

describe('priceCart (the rpc call)', () => {
  it('sends p_lines as given to price_cart', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { lines: [{ index: 0, ok: true, unit_price: 50, line_total: 50, reason: null }], total: 50, can_submit: true },
      error: null,
    })
    const result = await priceCart({ rpc } as never, [LINE])
    expect(rpc).toHaveBeenCalledWith('price_cart', { p_lines: [LINE] })
    expect(result.total).toBe(50)
  })

  it('an rpc error throws', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { code: '', message: 'Failed to fetch' } })
    await expect(priceCart({ rpc } as never, [LINE])).rejects.toThrow()
  })
})

describe('createPricer: debounce + drop late answers', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  type Deferred = { input: string; resolve: (v: number) => void; reject: (e: unknown) => void }

  function setup() {
    const calls: Deferred[] = []
    const states: PriceState<string, number>[] = []
    const pricer = createPricer<string, number>({
      fetch: (input) =>
        new Promise<number>((resolve, reject) => {
          calls.push({ input, resolve, reject })
        }),
      onChange: (s) => states.push(s),
    })
    return { calls, states, pricer, last: () => states[states.length - 1] }
  }

  it('waits about 300ms', () => {
    expect(PRICE_DEBOUNCE_MS).toBeGreaterThanOrEqual(250)
    expect(PRICE_DEBOUNCE_MS).toBeLessThanOrEqual(350)
  })

  it('shows "loading" at once (the old figure is gone), asks after the pause', async () => {
    const { calls, pricer, last } = setup()
    pricer.request('a')
    expect(last()).toEqual({ status: 'loading', input: 'a' })
    expect(calls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    expect(calls.map((c) => c.input)).toEqual(['a'])
    calls[0].resolve(100)
    await vi.advanceTimersByTimeAsync(0)
    expect(last()).toEqual({ status: 'ready', input: 'a', value: 100 })
  })

  it('quick changes -> one request, for the latest input', async () => {
    const { calls, pricer } = setup()
    pricer.request('a')
    await vi.advanceTimersByTimeAsync(100)
    pricer.request('b')
    await vi.advanceTimersByTimeAsync(100)
    pricer.request('c')
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    expect(calls.map((c) => c.input)).toEqual(['c'])
  })

  it('an older answer arriving after a newer request is thrown away', async () => {
    const { calls, pricer, last, states } = setup()
    pricer.request('a')
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    pricer.request('b')
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    expect(calls.map((c) => c.input)).toEqual(['a', 'b'])

    calls[1].resolve(200) // b first
    await vi.advanceTimersByTimeAsync(0)
    calls[0].resolve(100) // then the slow a
    await vi.advanceTimersByTimeAsync(0)

    expect(last()).toEqual({ status: 'ready', input: 'b', value: 200 })
    expect(states.some((s) => s.status === 'ready' && s.value === 100)).toBe(false)
  })

  it('an older answer arriving while the newer one is still pending is thrown away too', async () => {
    const { calls, pricer, last } = setup()
    pricer.request('a')
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    pricer.request('b')
    calls[0].resolve(100)
    await vi.advanceTimersByTimeAsync(0)
    expect(last()).toEqual({ status: 'loading', input: 'b' })
  })

  it('a failure -> "failed" (no figure); retry asks again for the same input', async () => {
    const { calls, pricer, last } = setup()
    pricer.request('a')
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    calls[0].reject(new TypeError('Failed to fetch'))
    await vi.advanceTimersByTimeAsync(0)
    expect(last()).toEqual({ status: 'failed', input: 'a' })

    pricer.retry()
    expect(last()).toEqual({ status: 'loading', input: 'a' })
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    expect(calls.map((c) => c.input)).toEqual(['a', 'a'])
  })

  it('a late failure of an old request does not hide the new answer', async () => {
    const { calls, pricer, last } = setup()
    pricer.request('a')
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    pricer.request('b')
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    calls[1].resolve(200)
    await vi.advanceTimersByTimeAsync(0)
    calls[0].reject(new Error('late'))
    await vi.advanceTimersByTimeAsync(0)
    expect(last()).toEqual({ status: 'ready', input: 'b', value: 200 })
  })

  it('cancel: nothing more is reported', async () => {
    const { calls, pricer, states } = setup()
    pricer.request('a')
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    const before = states.length
    pricer.cancel()
    calls[0].resolve(100)
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    expect(states.length).toBe(before)
  })
})
