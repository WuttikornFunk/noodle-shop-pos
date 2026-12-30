// T6.3 (part 3b): keepScreenOn releases a lock that arrives after cleanup, asks
// again after the system releases it, and can report failure. navigator and
// document are fakes. keepScreenOn() with no argument is the kitchen's call.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keepScreenOn } from './wake-lock'

function sentinel() {
  const listeners: (() => void)[] = []
  const s = {
    released: false,
    release: vi.fn(async () => {
      s.released = true
    }),
    addEventListener: (_type: 'release', fn: () => void) => void listeners.push(fn),
    /** the system takes the lock back */
    drop() {
      s.released = true
      for (const fn of listeners) fn()
    },
  }
  return s
}

function fakeDocument() {
  const listeners = new Map<string, Set<() => void>>()
  return {
    visibilityState: 'visible',
    addEventListener: (type: string, fn: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener: (type: string, fn: () => void) => void listeners.get(type)?.delete(fn),
    emit(type: string) {
      for (const fn of listeners.get(type) ?? []) fn()
    },
    count: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
  }
}

let doc: ReturnType<typeof fakeDocument>
let locks: ReturnType<typeof sentinel>[]
let request: ReturnType<typeof vi.fn>
const settle = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  doc = fakeDocument()
  locks = []
  request = vi.fn(async () => {
    const s = sentinel()
    locks.push(s)
    return s
  })
  vi.stubGlobal('document', doc)
  vi.stubGlobal('navigator', { wakeLock: { request } })
})
afterEach(() => vi.unstubAllGlobals())

describe('keepScreenOn', () => {
  it('without a callback: asks once, releases on stop, leaves no listener', async () => {
    const stop = keepScreenOn()
    await settle()
    expect(request).toHaveBeenCalledTimes(1)
    stop()
    expect(locks[0].release).toHaveBeenCalledTimes(1)
    expect(doc.count()).toBe(0)
  })

  it('stopped while still asking: the lock that arrives is released', async () => {
    let arrive: (s: ReturnType<typeof sentinel>) => void = () => {}
    request.mockImplementationOnce(() => new Promise((r) => (arrive = r)))
    const stop = keepScreenOn()
    stop()
    const late = sentinel()
    arrive(late)
    await settle()
    expect(late.release).toHaveBeenCalledTimes(1)
  })

  it('reports held', async () => {
    const state = vi.fn()
    keepScreenOn(state)
    await settle()
    expect(state.mock.calls).toEqual([[true]])
  })

  it('reports a refused request, and tries again on a tap', async () => {
    request.mockRejectedValueOnce(new Error('NotAllowedError'))
    const state = vi.fn()
    keepScreenOn(state)
    await settle()
    doc.emit('click')
    await settle()
    expect(state.mock.calls).toEqual([[false], [true]])
  })

  it('reports a browser without the API', () => {
    vi.stubGlobal('navigator', {})
    const state = vi.fn()
    expect(() => keepScreenOn(state)()).not.toThrow()
    expect(state.mock.calls).toEqual([[false]])
  })

  it('released by the system while visible: reports it, asks again on a tap', async () => {
    const state = vi.fn()
    keepScreenOn(state)
    await settle()
    locks[0].drop()
    expect(state.mock.calls).toEqual([[true], [false]])
    expect(request).toHaveBeenCalledTimes(1)
    doc.emit('click')
    await settle()
    expect(request).toHaveBeenCalledTimes(2)
    expect(state).toHaveBeenLastCalledWith(true)
  })

  it('released because the tab was hidden: no failure; asks again when visible', async () => {
    const state = vi.fn()
    keepScreenOn(state)
    await settle()
    doc.visibilityState = 'hidden'
    locks[0].drop()
    doc.emit('visibilitychange')
    doc.emit('click')
    expect(request).toHaveBeenCalledTimes(1)
    doc.visibilityState = 'visible'
    doc.emit('visibilitychange')
    await settle()
    expect(request).toHaveBeenCalledTimes(2)
    expect(state.mock.calls).toEqual([[true], [true]])
  })

  it('while held (or still asking), taps do not ask again', async () => {
    keepScreenOn()
    doc.emit('click')
    await settle()
    doc.emit('click')
    await settle()
    expect(request).toHaveBeenCalledTimes(1)
  })
})
