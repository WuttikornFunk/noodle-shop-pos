// T2.4 part 3 (Q5ข): when the cart is priced again (OrderProvider.tsx). The
// manager may change a price or switch a dish off in the middle of a meal;
// the menu is loaded once per visit and the cart was priced only when it
// changed. Design: docs/design/manager-ui.md section 5.

import type { OrderLine } from './cart.ts'
import type { StorageLike, StorageScope } from './cart-storage.ts'
import { cartSignature, readPending } from './pending-request.ts'

/** Coming back to the tab again within this of the last request asks nothing. */
export const RETURN_GAP_MS = 3_000

/** The part of `document` used here. */
type ReturnDocument = {
  readonly visibilityState: string
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

/** `refresh` runs when the tab comes back; returns the function that stops it. */
export function refreshOnReturn(doc: ReturnDocument, refresh: (minGapMs: number) => void): () => void {
  const onChange = () => {
    if (doc.visibilityState === 'visible') refresh(RETURN_GAP_MS)
  }
  doc.addEventListener('visibilitychange', onChange)
  return () => doc.removeEventListener('visibilitychange', onChange)
}

/**
 * Is this very cart waiting to be sent again (unsure, or "wait")? Then it is
 * not priced again: the order may already exist, and a dish switched off since
 * would disable the button that resends it (the same request id cannot order
 * twice).
 */
export function awaitingResend(
  storage: StorageLike | null,
  tableId: number,
  now: number,
  scope: StorageScope | undefined,
  lines: readonly OrderLine[],
): boolean {
  return readPending(storage, tableId, now, scope)?.signature === cartSignature(lines)
}
