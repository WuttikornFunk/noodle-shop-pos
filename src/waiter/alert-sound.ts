// T6.3 (part 3b): the waiter's alert sound, vibration and screen lock (design:
// docs/design/waiter-ui.md 15.4). No Web Push, no Notification permission.
// The chime, lock, vibration and storage are passed in (alert-sound.test.ts);
// the one instance the app uses is alert-device.ts.
//
// * Browsers start audio only after a tap: nothing sounds, vibrates or holds
//   the screen until a tap on this page load (enable / keepAwake).
// * One ring per group of orders not announced before; once more on coming
//   back to the tab while some are unacknowledged (Q5 ค).
// * Muted = no sound and no vibration (Q6 ก). The setting is remembered on
//   the phone; it is not order data.

import type { StorageLike } from '../customer/cart-storage'
import type { Chime } from '../kitchen/chime'

export const ALERT_PREF_KEY = 'noodle-shop.waiter-alerts.v1'

export type AlertPref = { on: boolean; muted: boolean }

const OFF: AlertPref = { on: false, muted: false }

export function readPref(storage: StorageLike | null): AlertPref {
  try {
    const value = JSON.parse(storage?.getItem(ALERT_PREF_KEY) ?? 'null') as Partial<AlertPref> | null
    return typeof value?.on === 'boolean' && typeof value.muted === 'boolean' ? { on: value.on, muted: value.muted } : OFF
  } catch {
    return OFF
  }
}

export function savePref(storage: StorageLike | null, pref: AlertPref): void {
  try {
    storage?.setItem(ALERT_PREF_KEY, JSON.stringify(pref))
  } catch {
    // Blocked or full: the setting lasts while the app is open.
  }
}

export type AlertSnapshot = {
  /** off: never turned on · lost: tap again for sound · muted · on */
  view: 'off' | 'lost' | 'muted' | 'on'
  /** tapped since this page load (sound unlocked, screen lock asked) */
  activated: boolean
  /** the screen lock was asked for and is not held */
  wakeFailed: boolean
  /** how many times the sound was played (shown as data-chimes, for tests) */
  chimes: number
}

export type AlertDevice = ReturnType<typeof createAlertDevice>

export function createAlertDevice(deps: {
  chime: Chime
  keepScreenOn: (onState: (held: boolean) => void) => () => void
  vibrate: () => void
  storage: () => StorageLike | null
}) {
  let pref = readPref(deps.storage())
  let activated = false
  let attached = false
  let account: string | null = null
  let announced = new Set<number>()
  let held: boolean | null = null
  let stopLock: (() => void) | null = null
  let chimes = 0
  const listeners = new Set<() => void>()

  function look(): AlertSnapshot {
    const view = !pref.on ? 'off' : pref.muted ? 'muted' : activated && deps.chime.ready() ? 'on' : 'lost'
    return { view, activated, wakeFailed: activated && held === false, chimes }
  }
  let snapshot = look()

  function update(): void {
    const next = look()
    if (
      next.view === snapshot.view &&
      next.activated === snapshot.activated &&
      next.wakeFailed === snapshot.wakeFailed &&
      next.chimes === snapshot.chimes
    ) {
      return
    }
    snapshot = next
    for (const l of listeners) l()
  }
  deps.chime.onChange(update)

  /** The screen lock is held only after a tap and while a waiter page is open. */
  function syncLock(): void {
    const want = attached && activated
    if (want && !stopLock) {
      stopLock = deps.keepScreenOn((now) => {
        held = now
        update()
      })
    } else if (!want && stopLock) {
      stopLock()
      stopLock = null
      held = null
    }
    update()
  }

  function setPref(next: AlertPref): void {
    pref = next
    savePref(deps.storage(), next)
  }

  function play(): void {
    deps.chime.play()
    chimes++
  }

  /** From a tap only. */
  function unlock(): void {
    activated = true
    void deps.chime.unlock().then(update)
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    getSnapshot: (): AlertSnapshot => snapshot,

    /** The waiter pages are open for this account; returns "left them". */
    attach(userId: string): () => void {
      if (account !== userId) {
        // Another account taps for itself, and has its own orders.
        if (account !== null) activated = false
        account = userId
        announced = new Set()
      }
      attached = true
      syncLock()
      return () => {
        attached = false
        syncLock()
      }
    },

    /** "เปิดการแจ้งเตือน", "แตะเพื่อเปิดเสียงอีกครั้ง", "เปิดเสียง": sound on, sample at once. */
    enable(): void {
      setPref({ on: true, muted: false })
      unlock()
      play()
      syncLock()
    },
    /** While muted after a page load: hold the screen without unmuting. */
    keepAwake(): void {
      unlock()
      syncLock()
    },
    mute(): void {
      setPref({ on: true, muted: true })
      update()
    },
    /** "ลองเสียง" */
    test(): void {
      play()
      update()
    },

    /**
     * After each look at the orders. fresh: ids not acknowledged before this
     * answer; unread: those still shown; returning: the tab just came back.
     */
    announce(fresh: readonly number[], unread: readonly number[], returning: boolean): void {
      const isNew = fresh.some((id) => !announced.has(id))
      for (const id of fresh) announced.add(id)
      if (!isNew && !(returning && unread.length > 0)) return
      if (!pref.on || pref.muted || !activated) return
      play()
      deps.vibrate()
      update()
    },
  }
}
