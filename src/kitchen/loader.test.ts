import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLoader } from './loader'

// A fetch whose answers the test releases by hand.
function manualFetch() {
  const pending: { resolve: (v: string) => void; reject: (e: unknown) => void }[] = []
  const fetch = vi.fn(
    () =>
      new Promise<string>((resolve, reject) => {
        pending.push({ resolve, reject })
      }),
  )
  return { fetch, pending }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0))

describe('createLoader: signals are merged', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('many signals within the window give ONE fetch, after the window', () => {
    const { fetch } = manualFetch()
    const loader = createLoader({ fetch, onResult: () => {}, coalesceMs: 300 })
    loader.signal()
    vi.advanceTimersByTime(100)
    loader.signal()
    loader.signal()
    vi.advanceTimersByTime(150)
    loader.signal()
    expect(fetch).toHaveBeenCalledTimes(0)
    vi.advanceTimersByTime(50)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('a steady stream of signals still fetches every window (never starves)', () => {
    const { fetch } = manualFetch()
    const loader = createLoader({ fetch, onResult: () => {}, coalesceMs: 300 })
    for (let t = 0; t < 1000; t += 50) {
      loader.signal()
      vi.advanceTimersByTime(50)
    }
    expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it('a signal after the window starts a new window', () => {
    const { fetch } = manualFetch()
    const loader = createLoader({ fetch, onResult: () => {}, coalesceMs: 300 })
    loader.signal()
    vi.advanceTimersByTime(300)
    loader.signal()
    vi.advanceTimersByTime(300)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('now() fetches at once and takes the pending signal with it', () => {
    const { fetch } = manualFetch()
    const loader = createLoader({ fetch, onResult: () => {}, coalesceMs: 300 })
    loader.signal()
    loader.now()
    expect(fetch).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1000)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('dispose() stops a pending signal', () => {
    const { fetch } = manualFetch()
    const loader = createLoader({ fetch, onResult: () => {}, coalesceMs: 300 })
    loader.signal()
    loader.dispose()
    vi.advanceTimersByTime(1000)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('createLoader: late answers are dropped', () => {
  it('an answer that arrives after a newer request was sent is dropped', async () => {
    const { fetch, pending } = manualFetch()
    const onResult = vi.fn()
    const loader = createLoader({ fetch, onResult, coalesceMs: 300 })
    loader.now() // request 1
    loader.now() // request 2
    pending[1].resolve('new')
    await flush()
    pending[0].resolve('old')
    await flush()
    expect(onResult.mock.calls).toEqual([['new']])
  })

  it('an older answer that arrives first is dropped too (a newer request is on its way)', async () => {
    const { fetch, pending } = manualFetch()
    const onResult = vi.fn()
    const loader = createLoader({ fetch, onResult, coalesceMs: 300 })
    loader.now()
    loader.now()
    pending[0].resolve('old')
    await flush()
    expect(onResult).not.toHaveBeenCalled()
    pending[1].resolve('new')
    await flush()
    expect(onResult.mock.calls).toEqual([['new']])
  })

  it('the only answer is used', async () => {
    const { fetch, pending } = manualFetch()
    const onResult = vi.fn()
    const loader = createLoader({ fetch, onResult, coalesceMs: 300 })
    loader.now()
    pending[0].resolve('only')
    await flush()
    expect(onResult.mock.calls).toEqual([['only']])
  })

  it('a fetch that throws gives no result and does not break the next one', async () => {
    const { fetch, pending } = manualFetch()
    const onResult = vi.fn()
    const loader = createLoader({ fetch, onResult, coalesceMs: 300 })
    loader.now()
    pending[0].reject(new Error('boom'))
    await flush()
    loader.now()
    pending[1].resolve('ok')
    await flush()
    expect(onResult.mock.calls).toEqual([['ok']])
  })

  it('no answer after dispose()', async () => {
    const { fetch, pending } = manualFetch()
    const onResult = vi.fn()
    const loader = createLoader({ fetch, onResult, coalesceMs: 300 })
    loader.now()
    loader.dispose()
    pending[0].resolve('late')
    await flush()
    expect(onResult).not.toHaveBeenCalled()
  })
})
