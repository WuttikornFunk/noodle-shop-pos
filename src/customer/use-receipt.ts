// T8.1: React glue for the receipt (receipt.ts). Loads when the page opens, on
// "ลองใหม่" and when the tab comes back to the front (a voided receipt then
// reads "ไม่พบใบเสร็จ"; a failed refetch keeps what is on screen). A token of
// the wrong format is "not found" at once and no request is made. The token
// is never logged or stored.

import { useCallback, useEffect, useReducer, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { RECEIPT_INITIAL, fetchReceipt, isReceiptToken, nextReceiptState, type ReceiptState } from './receipt'

export function useReceipt(token: string | undefined): { state: ReceiptState; retry: () => void } {
  const valid = isReceiptToken(token)
  const [state, dispatch] = useReducer(nextReceiptState, valid ? RECEIPT_INITIAL : ({ phase: 'notFound' } as ReceiptState))
  const latest = useRef(0)

  const load = useCallback(() => {
    if (!isReceiptToken(token)) return
    const mine = ++latest.current
    dispatch({ type: 'start' })
    void fetchReceipt(supabase, token).then((outcome) => {
      if (latest.current === mine) dispatch({ type: 'done', outcome })
    })
  }, [token])

  useEffect(() => {
    load()
    const onVisible = () => {
      if (document.visibilityState === 'visible') load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      latest.current += 1
    }
  }, [load])

  return { state, retry: load }
}
