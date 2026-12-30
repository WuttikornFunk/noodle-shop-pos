// T6.3 (part 3b): the waiter's sound, vibration and screen lock. The chime, the
// wake lock, vibration and storage are fakes.
//   * nothing sounds before a tap on this page load; the lock is asked only
//     after it, and only while a waiter page is open
//   * one ring per group of new orders; once more on coming back to the tab
//     while some are unacknowledged; never again for what was announced
//   * muted: no sound, no vibration (remembered on this phone)

import { describe, expect, it, vi } from 'vitest'
import { ALERT_PREF_KEY, createAlertDevice, readPref, savePref } from './alert-sound'

const USER = '11111111-2222-3333-4444-555555555555'
const OTHER = '99999999-2222-3333-4444-555555555555'

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  }
}

function setup(storage = memoryStorage()) {
  let ready = true
  const listeners = new Set<() => void>()
  const chime = {
    unlock: vi.fn(async () => {}),
    play: vi.fn(),
    ready: () => ready,
    onChange: (fn: () => void) => {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
  }
  let report: (held: boolean) => void = () => {}
  const stopLock = vi.fn()
  const keepScreenOn = vi.fn((fn: (held: boolean) => void) => {
    report = fn
    return stopLock
  })
  const vibrate = vi.fn()
  const device = createAlertDevice({ chime, keepScreenOn, vibrate, storage: () => storage })
  return {
    device,
    storage,
    chime,
    keepScreenOn,
    stopLock,
    vibrate,
    snap: () => device.getSnapshot(),
    setReady(value: boolean) {
      ready = value
      for (const fn of listeners) fn()
    },
    lock: (held: boolean) => report(held),
  }
}

describe('the remembered setting (not order data)', () => {
  it('off and not muted by default; saved and read back', () => {
    const s = memoryStorage()
    expect(readPref(s)).toEqual({ on: false, muted: false })
    savePref(s, { on: true, muted: true })
    expect(JSON.parse(s.map.get(ALERT_PREF_KEY)!)).toEqual({ on: true, muted: true })
    expect(readPref(s)).toEqual({ on: true, muted: true })
  })

  it.each(['no', '[]', '{"on":"yes"}', 'null'])('unreadable (%s) -> off', (value) => {
    const s = memoryStorage()
    s.map.set(ALERT_PREF_KEY, value)
    expect(readPref(s)).toEqual({ on: false, muted: false })
  })

  it('no storage: nothing throws', () => {
    expect(readPref(null)).toEqual({ on: false, muted: false })
    expect(() => savePref(null, { on: true, muted: false })).not.toThrow()
  })
})

describe('turning alerts on', () => {
  it('before a tap: off, no sound, no vibration, no lock', () => {
    const t = setup()
    t.device.attach(USER)
    t.device.announce([1], [1], false)
    expect(t.snap()).toMatchObject({ view: 'off', chimes: 0 })
    expect(t.chime.play).not.toHaveBeenCalled()
    expect(t.vibrate).not.toHaveBeenCalled()
    expect(t.keepScreenOn).not.toHaveBeenCalled()
  })

  it('the tap unlocks, plays the sample at once and asks for the lock', () => {
    const t = setup()
    t.device.attach(USER)
    t.device.enable()
    expect(t.chime.unlock).toHaveBeenCalledTimes(1)
    expect(t.chime.play).toHaveBeenCalledTimes(1)
    expect(t.keepScreenOn).toHaveBeenCalledTimes(1)
    expect(t.snap()).toMatchObject({ view: 'on', chimes: 1, wakeFailed: false })
    expect(t.vibrate).not.toHaveBeenCalled()
  })

  it('a refused lock is reported, and cleared when it is got', () => {
    const t = setup()
    t.device.attach(USER)
    t.device.enable()
    t.lock(false)
    expect(t.snap().wakeFailed).toBe(true)
    t.lock(true)
    expect(t.snap().wakeFailed).toBe(false)
  })

  it('leaving the waiter pages releases the lock; coming back asks again', () => {
    const t = setup()
    const leave = t.device.attach(USER)
    t.device.enable()
    leave()
    expect(t.stopLock).toHaveBeenCalledTimes(1)
    t.device.attach(USER)
    expect(t.keepScreenOn).toHaveBeenCalledTimes(2)
    expect(t.snap().view).toBe('on')
  })

  it('another account has to tap again', () => {
    const t = setup()
    t.device.attach(USER)()
    t.device.attach(USER)
    t.device.enable()
    t.device.attach(OTHER)
    expect(t.snap().view).toBe('lost')
  })

  it('after a page load, or when the sound drops: "lost" until tapped', () => {
    const storage = memoryStorage()
    savePref(storage, { on: true, muted: false })
    const t = setup(storage)
    t.device.attach(USER)
    expect(t.snap().view).toBe('lost')
    expect(t.keepScreenOn).not.toHaveBeenCalled()
    t.device.enable()
    expect(t.snap().view).toBe('on')
    t.setReady(false)
    expect(t.snap().view).toBe('lost')
    t.setReady(true)
    expect(t.snap().view).toBe('on')
  })

  it('"ลองเสียง" plays', () => {
    const t = setup()
    t.device.attach(USER)
    t.device.enable()
    t.device.test()
    expect(t.snap().chimes).toBe(2)
  })
})

describe('ringing', () => {
  function on() {
    const t = setup()
    t.device.attach(USER)
    t.device.enable()
    t.chime.play.mockClear()
    return t
  }

  it('once for a group of new orders, with vibration', () => {
    const t = on()
    t.device.announce([1, 2, 3], [1, 2, 3], false)
    expect(t.chime.play).toHaveBeenCalledTimes(1)
    expect(t.vibrate).toHaveBeenCalledTimes(1)
  })

  it('not again for the same orders, also after reconnecting; once for the newly arrived', () => {
    const t = on()
    t.device.announce([1], [1], false)
    t.device.announce([1], [1], false)
    t.device.announce([1, 2, 3], [1, 2, 3], false)
    expect(t.chime.play).toHaveBeenCalledTimes(2)
  })

  it('an order seen at once on its table page still rings once', () => {
    const t = on()
    t.device.announce([5], [], false)
    t.device.announce([], [], false)
    expect(t.chime.play).toHaveBeenCalledTimes(1)
  })

  it('back to the tab: once more while some are unacknowledged, only once together with new ones', () => {
    const t = on()
    t.device.announce([1], [1], false)
    t.device.announce([1], [1], true)
    t.device.announce([1, 2], [1, 2], true)
    expect(t.chime.play).toHaveBeenCalledTimes(3)
  })

  it('back to the tab with nothing unacknowledged: quiet', () => {
    const t = on()
    t.device.announce([], [], true)
    expect(t.chime.play).not.toHaveBeenCalled()
  })

  it('what was announced is kept across the waiter pages, not across accounts', () => {
    const t = on()
    t.device.announce([1], [1], false)
    t.device.attach(USER)
    t.device.announce([1], [1], false)
    expect(t.chime.play).toHaveBeenCalledTimes(1)
  })

  it('muted: no sound, no vibration, and nothing owed after unmuting', () => {
    const t = on()
    t.device.mute()
    expect(t.snap().view).toBe('muted')
    expect(readPref(t.storage)).toEqual({ on: true, muted: true })
    t.device.announce([1], [1], false)
    t.device.announce([1], [1], true)
    expect(t.chime.play).not.toHaveBeenCalled()
    expect(t.vibrate).not.toHaveBeenCalled()
    t.device.enable()
    t.chime.play.mockClear()
    t.device.announce([1], [1], false)
    expect(t.chime.play).not.toHaveBeenCalled()
  })

  it('muted after a page load: the lock can be asked without unmuting', () => {
    const storage = memoryStorage()
    savePref(storage, { on: true, muted: true })
    const t = setup(storage)
    t.device.attach(USER)
    expect(t.snap()).toMatchObject({ view: 'muted', activated: false })
    t.device.keepAwake()
    expect(t.snap()).toMatchObject({ view: 'muted', activated: true, chimes: 0 })
    expect(t.keepScreenOn).toHaveBeenCalledTimes(1)
  })
})
