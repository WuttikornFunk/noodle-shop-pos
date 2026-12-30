// T7.1, moved from WaiterScreen.tsx in T7.5 (shared with the bill page):
// the live badge's value and the "ยังเชื่อมต่อไม่ได้" retry.

import { useEffect, useRef } from 'react'
import type { KitchenScreen } from '../kitchen/connection'

export function liveOf(screen: KitchenScreen): boolean | null {
  return screen.kind === 'board' ? !screen.stale : screen.kind === 'connecting' ? null : false
}

/** "ยังเชื่อมต่อไม่ได้" until the first answer; tries again every 5 s and when back online. */
export function useRetryWhileCannotConnect(screen: KitchenScreen, reload: () => void) {
  const reloadRef = useRef(reload)
  useEffect(() => {
    reloadRef.current = reload
  }, [reload])
  const cannot = screen.kind === 'cannotConnect'
  useEffect(() => {
    if (!cannot) return
    const t = setInterval(() => reloadRef.current(), 5_000)
    return () => clearInterval(t)
  }, [cannot])
}
