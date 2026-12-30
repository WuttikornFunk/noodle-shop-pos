// T6.1: ask the screen to stay on (Screen Wake Lock API) where the browser
// has it. The lock is dropped by the browser when the tab is hidden, so it is
// asked again when the tab is visible. The screen works without it.
//
// T6.3: also asked again on a tap when the system has taken it back (or
// refused it); a lock that arrives after stop() is released; onState (the
// waiter's screen) says whether it is held. The kitchen calls it without.

type WakeLockSentinelLike = {
  released?: boolean
  release(): Promise<void>
  addEventListener?(type: 'release', listener: () => void): void
}
type WakeLockLike = { request(type: 'screen'): Promise<WakeLockSentinelLike> }

export function keepScreenOn(onState?: (held: boolean) => void): () => void {
  const wakeLock = (navigator as Navigator & { wakeLock?: WakeLockLike }).wakeLock
  let sentinel: WakeLockSentinelLike | null = null
  let asking = false
  let stopped = false
  if (!wakeLock) onState?.(false)

  async function request(): Promise<void> {
    if (!wakeLock || stopped || asking || document.visibilityState !== 'visible') return
    if (sentinel && !sentinel.released) return
    asking = true
    try {
      const got = await wakeLock.request('screen')
      if (stopped) {
        void got.release().catch(() => {})
        return
      }
      sentinel = got
      got.addEventListener?.('release', () => {
        if (sentinel !== got) return
        sentinel = null
        // Released because the tab was hidden: asked again when it is back.
        if (!stopped && document.visibilityState === 'visible') onState?.(false)
      })
      onState?.(true)
    } catch {
      sentinel = null
      if (!stopped) onState?.(false)
    } finally {
      asking = false
    }
  }

  const retry = () => void request()
  document.addEventListener('visibilitychange', retry)
  document.addEventListener('click', retry)
  void request()

  return () => {
    stopped = true
    document.removeEventListener('visibilitychange', retry)
    document.removeEventListener('click', retry)
    void sentinel?.release().catch(() => {})
    sentinel = null
  }
}
