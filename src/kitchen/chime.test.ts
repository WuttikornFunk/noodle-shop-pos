// T6.3 (part 3b): the chime handles iOS' 'interrupted' as well as 'suspended',
// and says whether sound is ready. AudioContext and window are fakes.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createChime } from './chime'

class FakeContext {
  static made: FakeContext[] = []
  state = 'suspended'
  currentTime = 0
  destination = {}
  onstatechange: (() => void) | null = null
  resume = vi.fn(async () => this.set('running'))
  createOscillator = vi.fn(() => ({
    type: '',
    frequency: { value: 0 },
    connect: (node: unknown) => node,
    start: () => {},
    stop: () => {},
  }))
  createGain = vi.fn(() => ({
    gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
    connect: () => {},
  }))
  constructor() {
    FakeContext.made.push(this)
  }
  set(state: string) {
    this.state = state
    this.onstatechange?.()
  }
}

beforeEach(() => {
  FakeContext.made = []
  vi.stubGlobal('window', { AudioContext: FakeContext })
})
afterEach(() => vi.unstubAllGlobals())

describe('createChime', () => {
  it('is not ready before unlock; ready after, with one context', async () => {
    const chime = createChime()
    expect(chime.ready()).toBe(false)
    await chime.unlock()
    await chime.unlock()
    expect(chime.ready()).toBe(true)
    expect(FakeContext.made).toHaveLength(1)
  })

  it.each(['suspended', 'interrupted'])('%s: not ready, and play() asks it to resume', async (state) => {
    const chime = createChime()
    await chime.unlock()
    const ctx = FakeContext.made[0]
    ctx.set(state)
    expect(chime.ready()).toBe(false)
    ctx.resume.mockClear()
    chime.play()
    expect(ctx.resume).toHaveBeenCalledTimes(1)
  })

  it('running: play() makes the tones and does not resume', async () => {
    const chime = createChime()
    await chime.unlock()
    const ctx = FakeContext.made[0]
    ctx.resume.mockClear()
    chime.play()
    expect(ctx.resume).not.toHaveBeenCalled()
    expect(ctx.createOscillator).toHaveBeenCalledTimes(4)
  })

  it('tells listeners when the state changes, until they stop', async () => {
    const chime = createChime()
    const changed = vi.fn()
    const stop = chime.onChange(changed)
    await chime.unlock()
    expect(changed).toHaveBeenCalled()
    changed.mockClear()
    FakeContext.made[0].set('interrupted')
    expect(changed).toHaveBeenCalledTimes(1)
    stop()
    FakeContext.made[0].set('running')
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('a closed context is replaced on the next unlock', async () => {
    const chime = createChime()
    await chime.unlock()
    FakeContext.made[0].set('closed')
    await chime.unlock()
    expect(FakeContext.made).toHaveLength(2)
    expect(chime.ready()).toBe(true)
  })

  it('no Web Audio: never ready, nothing throws', async () => {
    vi.stubGlobal('window', {})
    const chime = createChime()
    await chime.unlock()
    expect(() => chime.play()).not.toThrow()
    expect(chime.ready()).toBe(false)
  })
})
