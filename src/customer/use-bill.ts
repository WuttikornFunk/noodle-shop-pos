// T5.6: React glue for the bill (bill.ts): loads when the page opens and on
// "อัปเดต". T7.7: also polls until the receipt is there. Which answer is used,
// and what the screen says meanwhile, is in bill-poll.ts.

import { useEffect, useMemo, useReducer } from 'react'
import { supabase } from '../lib/supabase'
import { BILL_INITIAL, fetchBill, nextBillState, type BillState } from './bill'
import { createBillRequests, shouldPollBill, startBillPoll } from './bill-poll'

export function useBill(token: string): { state: BillState; refresh: () => void } {
  const [state, dispatch] = useReducer(nextBillState, BILL_INITIAL)
  const requests = useMemo(() => createBillRequests(() => fetchBill(supabase, token), dispatch), [token])

  useEffect(() => {
    requests.refresh()
    return () => requests.drop()
  }, [requests])

  const polling = shouldPollBill(state)
  useEffect(() => {
    if (polling) return startBillPoll(requests.refresh, document, requests.poll)
  }, [polling, requests])

  return { state, refresh: requests.refresh }
}
