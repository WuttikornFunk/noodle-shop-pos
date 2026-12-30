// The one place that decides narrow or wide (docs/design/waiter-ui.md 16).
// The same components stay mounted on both sides of the line, so turning a
// tablet never closes a sheet, forgets what was typed or sends twice; only
// the parts around them come and go. The styles follow data-wide, not a
// media query of their own.

import { useSyncExternalStore } from 'react'

export const WIDE_FROM = 1080
const QUERY = `(min-width: ${WIDE_FROM}px)`

function subscribe(changed: () => void): () => void {
  const media = window.matchMedia(QUERY)
  media.addEventListener('change', changed)
  return () => media.removeEventListener('change', changed)
}

export function useWide(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(QUERY).matches,
    () => false,
  )
}
