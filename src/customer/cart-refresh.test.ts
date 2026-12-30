// T2.4 part 3 (Q5ข): the cart is priced again when the cart page opens and when
// the user comes back to the tab, so a price changed (or a dish switched off)
// in the middle of a meal shows before "ส่งออเดอร์". The refresh is quiet: the
// figure on screen stays until a newer answer of price_cart replaces it, and
// a failure changes nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrderLine } from './cart'
import type { StorageLike } from './cart-storage'
import { awaitingResend, refreshOnReturn, RETURN_GAP_MS } from './cart-refresh'
import { cartSignature, clearPending, savePending } from './pending-request'
import { createPricer, PRICE_DEBOUNCE_MS, type PriceState } from './price-cart'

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
  const last = () => states[states.length - 1]
  /** A cart priced once: 'a' costs 25. */
  const priced = async () => {
    pricer.request('a')
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    calls[calls.length - 1].resolve(25)
    await vi.advanceTimersByTimeAsync(0)
  }
  return { calls, states, pricer, last, priced }
}

const settle = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('pricer.refresh: the cart page opens', () => {
  it('asks again for the same cart at once; the old figure stays until the answer', async () => {
    const { calls, states, pricer, last, priced } = setup()
    await priced()
    const before = states.length
    pricer.refresh()
    await settle()
    expect(calls.map((c) => c.input)).toEqual(['a', 'a'])
    expect(states.length).toBe(before) // no "loading"
    calls[1].resolve(27)
    await settle()
    expect(last()).toEqual({ status: 'ready', input: 'a', value: 27 })
  })

  it('a failure keeps what was there', async () => {
    const { calls, states, pricer, priced } = setup()
    await priced()
    const before = states.length
    pricer.refresh()
    await settle()
    calls[1].reject(new TypeError('Failed to fetch'))
    await settle()
    expect(states.length).toBe(before)
    // and the next one may ask again
    pricer.refresh()
    await settle()
    expect(calls).toHaveLength(3)
  })

  it('after "failed", a good answer shows the price', async () => {
    const { calls, pricer, last } = setup()
    pricer.request('a')
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    calls[0].reject(new Error('offline'))
    await settle()
    pricer.refresh()
    await settle()
    expect(last()).toEqual({ status: 'failed', input: 'a' })
    calls[1].resolve(25)
    await settle()
    expect(last()).toEqual({ status: 'ready', input: 'a', value: 25 })
  })
})

describe('pricer.refresh: not more than needed', () => {
  it('nothing asked yet: nothing', async () => {
    const { calls, pricer } = setup()
    pricer.refresh()
    await settle()
    expect(calls).toHaveLength(0)
  })

  it('an empty cart (cancelled): nothing', async () => {
    const { calls, pricer, priced } = setup()
    await priced()
    pricer.cancel()
    pricer.refresh()
    await settle()
    expect(calls).toHaveLength(1)
  })

  it('not while a request waits its pause or its answer', async () => {
    const { calls, pricer, priced } = setup()
    pricer.request('a')
    pricer.refresh()
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    expect(calls).toHaveLength(1)
    pricer.refresh()
    await settle()
    expect(calls).toHaveLength(1)
    calls[0].resolve(25)
    await settle()
    await priced()
    pricer.refresh()
    pricer.refresh()
    await settle()
    expect(calls).toHaveLength(3) // the two requests above and one refresh
  })

  it('with a gap: not soon after the last request, yes later', async () => {
    const { calls, pricer, priced } = setup()
    await priced()
    pricer.refresh(RETURN_GAP_MS)
    await settle()
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(RETURN_GAP_MS)
    pricer.refresh(RETURN_GAP_MS)
    await settle()
    expect(calls).toHaveLength(2)
    calls[1].resolve(25)
    await settle()
    pricer.refresh(RETURN_GAP_MS)
    await settle()
    expect(calls).toHaveLength(2)
  })
})

describe('pricer.refresh: late answers', () => {
  it('the answer of a refresh is dropped once the cart changed', async () => {
    const { calls, states, pricer, last, priced } = setup()
    await priced()
    pricer.refresh()
    await settle()
    pricer.request('b')
    await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS)
    calls[2].resolve(50)
    await settle()
    calls[1].resolve(27) // the slow refresh of 'a'
    await settle()
    expect(last()).toEqual({ status: 'ready', input: 'b', value: 50 })
    expect(states.some((s) => s.status === 'ready' && s.value === 27)).toBe(false)
  })

  it('the answer of a refresh is dropped after cancel', async () => {
    const { calls, states, pricer, priced } = setup()
    await priced()
    pricer.refresh()
    await settle()
    const before = states.length
    pricer.cancel()
    calls[1].resolve(27)
    await settle()
    expect(states.length).toBe(before)
  })
})

describe('refreshOnReturn: back to the tab', () => {
  function fakeDocument(state: string) {
    const listeners = new Set<() => void>()
    return {
      visibilityState: state,
      addEventListener: (_type: 'visibilitychange', l: () => void) => void listeners.add(l),
      removeEventListener: (_type: 'visibilitychange', l: () => void) => void listeners.delete(l),
      fire(next: string) {
        this.visibilityState = next
        for (const l of listeners) l()
      },
    }
  }

  it('only when visible, with the gap; stops when asked', () => {
    const doc = fakeDocument('visible')
    const refresh = vi.fn()
    const stop = refreshOnReturn(doc, refresh)
    expect(refresh).not.toHaveBeenCalled()
    doc.fire('hidden')
    expect(refresh).not.toHaveBeenCalled()
    doc.fire('visible')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith(RETURN_GAP_MS)
    stop()
    doc.fire('visible')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('awaitingResend: an order that may exist keeps its price on screen', () => {
  const line: OrderLine = { item_id: 1, variant_id: 11, options: [], quantity: 1, dining: 'dine_in', note: null }
  const ID = '00000000-0000-4000-8000-000000000000'
  const memory = (): StorageLike => {
    const map = new Map<string, string>()
    return {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
      removeItem: (k) => void map.delete(k),
    }
  }

  it('yes only while a request is pending for exactly this cart', () => {
    const storage = memory()
    expect(awaitingResend(storage, 5, 1000, undefined, [line])).toBe(false)
    savePending(storage, 5, { requestId: ID, signature: cartSignature([line]) }, 1000)
    expect(awaitingResend(storage, 5, 1000, undefined, [line])).toBe(true)
    expect(awaitingResend(storage, 5, 1000, undefined, [{ ...line, quantity: 2 }])).toBe(false)
    clearPending(storage, 5)
    expect(awaitingResend(storage, 5, 1000, undefined, [line])).toBe(false)
  })

  it('no storage: no', () => {
    expect(awaitingResend(null, 5, 1000, undefined, [line])).toBe(false)
  })
})
