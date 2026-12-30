// T7.7 part 3 (Q11ข): the customer's bill page asks again every 20 seconds while
// the tab is visible, and at once when it comes back, until it has the receipt.
// There is no Realtime for the customer (anon reads no table).
// The 20-second request is quiet: no 'start', so the screen does not change
// until the answer. "อัปเดต" and coming back to the tab say they are loading.

import type { BillEvent, BillOutcome, BillState } from './bill'

export const BILL_POLL_MS = 20_000

/** Not with a receipt (nothing left to wait for) or a QR that does not work. */
export function shouldPollBill(state: BillState): boolean {
  if (state.phase === 'invalid') return false
  return state.phase !== 'ready' || state.answer.receipt === null
}

/** The part of `document` used here. */
export type PollDocument = {
  readonly visibilityState: string
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

/**
 * Starts the polling; returns the function that stops it. `refresh` runs when
 * the tab comes back, `poll` on the timer.
 */
export function startBillPoll(refresh: () => void, doc: PollDocument, poll: () => void = refresh): () => void {
  const whenVisible = (ask: () => void) => () => {
    if (doc.visibilityState === 'visible') ask()
  }
  const onReturn = whenVisible(refresh)
  const timer = setInterval(whenVisible(poll), BILL_POLL_MS)
  doc.addEventListener('visibilitychange', onReturn)
  return () => {
    clearInterval(timer)
    doc.removeEventListener('visibilitychange', onReturn)
  }
}

/**
 * The page's requests. Only the answer of the newest one is used (a slow first
 * answer never overwrites a newer one).
 */
export function createBillRequests(fetch: () => Promise<BillOutcome>, dispatch: (event: BillEvent) => void) {
  let latest = 0
  let waiting = 0
  const send = () => {
    const mine = ++latest
    waiting += 1
    void fetch().then((outcome) => {
      waiting -= 1
      if (latest === mine) dispatch({ type: 'done', outcome, at: Date.now() })
    })
  }
  return {
    refresh() {
      dispatch({ type: 'start' })
      send()
    },
    /** Quiet; skipped while a request is waiting, so it never overtakes "อัปเดต". */
    poll() {
      if (waiting === 0) send()
    },
    /** The page is left: no answer on the way is used. */
    drop() {
      latest += 1
    },
  }
}
