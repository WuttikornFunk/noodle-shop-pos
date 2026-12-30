// T6.3: watches for new orders while any waiter page is open. Its own loader
// and Realtime channel (src/live/connect-live.ts), apart from the page's.
// A failed or malformed answer changes nothing.

import { useCallback, useEffect, useRef, useState } from 'react'
import { browserStorage } from '../customer/cart-storage'
import { supabase } from '../lib/supabase'
import { connectLive } from '../live/connect-live'
import { alertDevice } from './alert-device'
import { nextAlerts, parseNewOrders, readAcked, remember, saveAcked, seenTable, type NewOrder, type ShownTable } from './new-orders'
import { rpcData } from './use-waiter-data'

async function fetchNewOrders(): Promise<NewOrder[] | null> {
  try {
    return parseNewOrders(await rpcData('waiter_get_new_orders'))
  } catch {
    return null
  }
}

const NONE: NewOrder[] = []

/** userId null = not watching. */
export function useNewOrders(userId: string | null, pathname: string) {
  const [state, setState] = useState<{ userId: string; unread: NewOrder[] } | null>(null)
  const latest = useRef<NewOrder[] | null>(null)
  const memory = useRef<number[] | null>(null)
  const path = useRef(pathname)
  const shown = useRef<ShownTable | null>(null)

  const returning = useRef(false)

  const apply = useCallback((back = false) => {
    if (!userId || !latest.current) return
    const storage = browserStorage()
    const stored = readAcked(storage, userId)
    const acked = stored === null && memory.current === null ? null : remember(stored ?? [], memory.current ?? [])
    const seen = seenTable(shown.current, path.current, document.visibilityState === 'visible')
    const next = nextAlerts(acked, latest.current, seen?.tableId ?? null, seen?.orderIds)
    memory.current = next.acked
    saveAcked(storage, userId, next.acked)
    setState({ userId, unread: next.unread })
    // Rings for what is new, even if the page on screen acknowledged it now.
    const fresh = acked === null ? [] : nextAlerts(acked, latest.current, null).unread
    alertDevice.announce(
      fresh.map((o) => o.orderId),
      next.unread.map((o) => o.orderId),
      back,
    )
  }, [userId])

  useEffect(() => {
    path.current = pathname
    apply()
  }, [pathname, apply])

  useEffect(() => {
    if (!userId) return
    const live = connectLive<NewOrder[] | null>({
      channelName: 'waiter-alerts',
      client: supabase,
      window,
      document,
      fetch: fetchNewOrders,
      onResult: (orders) => {
        if (orders) latest.current = orders
        const back = returning.current
        returning.current = false
        if (orders || back) apply(back)
      },
      onChannel: () => {},
      onOnline: () => {},
      onVisible: () => {
        // The first answer after coming back reminds once (Q5 ค).
        returning.current = true
        apply()
      },
    })
    return () => {
      live.dispose()
      latest.current = null
      memory.current = null
    }
  }, [userId, apply])

  const acknowledge = useCallback(
    (orders: readonly NewOrder[]) => {
      memory.current = remember(
        memory.current ?? [],
        orders.map((o) => o.orderId),
      )
      apply()
    },
    [apply],
  )

  /** A table page says what it has on screen (null: nothing). */
  const show = useCallback(
    (table: ShownTable | null) => {
      shown.current = table
      apply()
    },
    [apply],
  )

  const unread = userId && state?.userId === userId ? state.unread : NONE
  return { unread, acknowledge, show }
}
