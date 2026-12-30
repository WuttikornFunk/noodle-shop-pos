// T6.2: pressing a status button.
//
// One request per card at a time: that card's buttons are disabled and
// marked aria-busy, other cards stay usable. Nothing moves before the
// database answers. After "ok" the board is loaded again, and the card stays
// busy until a board loaded AFTER the answer is on screen (so a second tap
// cannot be sent from the old status), or 10 s pass if that load never
// comes. A failure leaves the card where it was with a Thai message;
// pressing again is safe because the status the card saw is sent with it.

import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import {
  classifyStatusResult,
  outcomeMessage,
  shouldReload,
  transitionFor,
  type AnyKitchenStatus,
  type StatusAction,
} from './status'
import { offerUndo, type UndoBar } from './undo'

const PRESS_TIMEOUT_MS = 10_000
const BUSY_MAX_MS = 10_000
export const NOTICE_MS = 5_000

/** respondedAt null = the request is on its way. */
type Busy = { respondedAt: number | null }
export type Notice = { text: string; id: number }

export type StatusPress = {
  isBusy: (orderId: number) => boolean
  notice: Notice | null
  undo: UndoBar | null
  press: (order: { orderId: number; tableName: string }, current: AnyKitchenStatus, action: StatusAction) => void
  dismissNotice: () => void
}

/**
 * @param boardUpdatedAt local time (ms) of the last board answer on screen
 *   (useKitchenBoard's updatedAt).
 */
export function useStatusPress(reload: () => void, boardUpdatedAt: number | null): StatusPress {
  const [busy, setBusy] = useState<ReadonlyMap<number, Busy>>(new Map())
  const [notice, setNotice] = useState<Notice | null>(null)
  const [undo, setUndo] = useState<UndoBar | null>(null)
  // Requests on their way, kept in step synchronously: a second tap before
  // React re-renders must not send a second request.
  const inFlight = useRef(new Set<number>())
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>())

  useEffect(() => {
    const all = timers.current
    return () => {
      for (const t of all) clearTimeout(t)
    }
  }, [])

  const later = useCallback((fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.current.delete(t)
      fn()
    }, ms)
    timers.current.add(t)
  }, [])

  const clearBusy = useCallback((orderId: number) => {
    setBusy((m) => {
      if (!m.has(orderId)) return m
      const next = new Map(m)
      next.delete(orderId)
      return next
    })
  }, [])

  const press = useCallback<StatusPress['press']>(
    (order, current, action) => {
      const t = transitionFor(action, current)
      if (!t || inFlight.current.has(order.orderId)) return
      inFlight.current.add(order.orderId)
      setBusy((m) => new Map(m).set(order.orderId, { respondedAt: null }))

      void (async () => {
        let result: { data: unknown; error: { code?: string; message?: string } | null }
        try {
          const r = await supabase
            .rpc('kitchen_set_status', { p_order_id: order.orderId, p_from: t.from, p_to: t.to })
            .abortSignal(AbortSignal.timeout(PRESS_TIMEOUT_MS))
          result = { data: r.data, error: r.error }
        } catch {
          result = { data: null, error: { code: 'network' } }
        }
        inFlight.current.delete(order.orderId)
        const outcome = classifyStatusResult(result, { orderId: order.orderId, to: t.to })
        const text = outcomeMessage(outcome)
        const at = Date.now()
        setNotice(text ? { text, id: at } : null)
        if (outcome.kind === 'ok') {
          setBusy((m) => new Map(m).set(order.orderId, { respondedAt: at }))
          later(() => clearBusy(order.orderId), BUSY_MAX_MS)
          if (action === 'done') {
            const bar = offerUndo(order.orderId, order.tableName, at)
            setUndo(bar)
            later(() => setUndo((u) => (u === bar ? null : u)), bar.until - at)
          } else if (action === 'reopen') {
            setUndo((u) => (u?.orderId === order.orderId ? null : u))
          }
        } else {
          clearBusy(order.orderId)
        }
        if (text) later(() => setNotice((n) => (n?.id === at ? null : n)), NOTICE_MS)
        if (shouldReload(outcome)) reload()
      })()
    },
    [reload, clearBusy, later],
  )

  const isBusy = useCallback(
    (orderId: number) => {
      const b = busy.get(orderId)
      if (!b) return false
      if (b.respondedAt === null) return true
      return boardUpdatedAt === null || boardUpdatedAt < b.respondedAt
    },
    [busy, boardUpdatedAt],
  )

  return { isBusy, notice, undo, press, dismissNotice: () => setNotice(null) }
}
