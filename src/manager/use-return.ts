// When the manager's screens read again: the tab is visible again, or the
// phone is back online. Shared by the overview and the menu.

import { useSyncExternalStore } from 'react'

/** After a load that failed. */
export const RETRY_MS = 5_000

export function onReturn(reload: () => void): () => void {
  const visible = () => {
    if (document.visibilityState === 'visible') reload()
  }
  document.addEventListener('visibilitychange', visible)
  window.addEventListener('online', reload)
  return () => {
    document.removeEventListener('visibilitychange', visible)
    window.removeEventListener('online', reload)
  }
}

function subscribe(changed: () => void): () => void {
  window.addEventListener('online', changed)
  window.addEventListener('offline', changed)
  return () => {
    window.removeEventListener('online', changed)
    window.removeEventListener('offline', changed)
  }
}

/** Only an explicit false is offline. */
export const useOnline = () =>
  useSyncExternalStore(
    subscribe,
    () => navigator.onLine !== false,
    () => true,
  )
