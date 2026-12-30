// T8.1 / T7.7 part 2: asks for the receipt link when the sheet opens. The token
// lives in this hook's state only: it is gone when the sheet closes
// (unmount), and an answer that arrives after that is dropped. Never logged,
// stored, or put in a URL, label or attribute.
//
// One request per opening, also under React StrictMode (dev runs a mount
// effect twice): `started` survives that simulated remount, and `alive` is
// only false while really unmounted.

import { useCallback, useEffect, useRef, useState } from 'react'
import { classifyLinkResult, type LinkOutcome } from './receipt-link'
import { callRpc } from './use-cash'
import { FETCH_TIMEOUT_MS } from './use-waiter-data'

export type LinkState = { phase: 'loading' } | { phase: 'done'; outcome: LinkOutcome }

export function useReceiptLink(billId: number): { state: LinkState; retry: () => void } {
  const [state, setState] = useState<LinkState>({ phase: 'loading' })
  const latest = useRef(0)
  const alive = useRef(false)
  const started = useRef(false)

  const load = useCallback(() => {
    const mine = ++latest.current
    void callRpc('waiter_get_receipt_link', { p_bill_id: billId }, FETCH_TIMEOUT_MS).then((r) => {
      if (alive.current && latest.current === mine) setState({ phase: 'done', outcome: classifyLinkResult(r) })
    })
  }, [billId])

  useEffect(() => {
    alive.current = true
    if (!started.current) {
      started.current = true
      load()
    }
    return () => {
      alive.current = false
    }
  }, [load])

  const retry = () => {
    setState({ phase: 'loading' })
    load()
  }
  return { state, retry }
}
