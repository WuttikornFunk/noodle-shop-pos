// T5.4b: React glue for sending the cart (send-order.ts, pending-request.ts).
// Design: docs/design/customer-ui.md ("ส่งออเดอร์").
//
// Two locks against a double send: the "sending" state (the button is
// disabled and says "กำลังส่ง…") and a guard that changes at once (two taps
// in one frame both see the old state; only the first passes the guard).
//
// T7.2 (Q5ก): the rpc (sender), the page after a send (paths.afterSend) and
// the localStorage keys (storageScope) come from useOrder.

import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import type { OrderLine } from './cart'
import { browserStorage, clearSavedCart } from './cart-storage'
import { useOrder } from './customer-context'
import { cartSignature, chooseRequestId, clearPending, newRequestId, readPending, savePending } from './pending-request'
import { canSend, createSendGuard, keepsPending, secondsLeft, sentRows } from './send-order'

export type SendPhase =
  | { kind: 'idle' }
  | { kind: 'sending' }
  | { kind: 'too_soon'; until: number; seconds: number }
  // The messages below belong to the cart they were about: once the cart
  // changes they are no longer shown.
  | { kind: 'refused'; code: string; lines: OrderLine[] }
  | { kind: 'table_blocked'; code?: string; lines: OrderLine[] }
  // T7.2: only the waiter's sender answers this (staff_not_allowed).
  | { kind: 'not_allowed'; lines: OrderLine[] }
  | { kind: 'unsure'; lines: OrderLine[] }

export type SendView = {
  phase: SendPhase
  /** Seconds left while too_soon. */
  waitSeconds: number
  canPress: boolean
  send: () => void
  /**
   * The cart is no longer on screen: the same as closing the cart page (no
   * message, and an answer on its way opens no page). For a caller that stays.
   */
  leave: () => void
}

const TICK_MS = 250

export function useSendOrder(): SendView {
  const { paths, sender, storageScope, session, cart, cartOrderLines, cartPrice, updateCart, repriceCart, setSent } =
    useOrder()
  const navigate = useNavigate()
  const location = useLocation()
  const [firstGuard] = useState(createSendGuard)
  const guardRef = useRef(firstGuard)
  const [phase, setPhase] = useState<SendPhase>({ kind: 'idle' })
  const [now, setNow] = useState(() => Date.now())
  // One stretch of time with the cart on screen; null when there is none.
  const visit = useRef<object | null>(null)

  useEffect(() => {
    visit.current = {}
    return () => {
      visit.current = null
    }
  }, [])

  // The too_soon countdown; back to idle (the button works again) at 0.
  useEffect(() => {
    if (phase.kind !== 'too_soon') return
    const id = window.setInterval(() => {
      const t = Date.now()
      setNow(t)
      if (t >= phase.until) setPhase({ kind: 'idle' })
    }, TICK_MS)
    return () => window.clearInterval(id)
  }, [phase])

  const sending = phase.kind === 'sending'
  const waitUntil = phase.kind === 'too_soon' ? phase.until : null
  const canPress = canSend({ lineCount: cart.length, price: cartPrice, sending, waitUntil, now })

  const send = () => {
    const guard = guardRef.current
    if (!canPress || !guard.tryStart()) return
    const mine = visit.current
    const lines = cartOrderLines
    const sentCart = cart
    const shownTotal = cartPrice.status === 'ready' ? cartPrice.price.total : null
    const storage = browserStorage()
    const tableId = session.tableId
    const pending = readPending(storage, tableId, Date.now(), storageScope)
    const request = chooseRequestId(pending, cartSignature(lines), () => newRequestId())
    savePending(storage, tableId, request, Date.now(), storageScope)
    setPhase({ kind: 'sending' })

    void sender({ lines, requestId: request.requestId }).then((outcome) => {
      guard.finish()
      const here = mine !== null && visit.current === mine
      if (!keepsPending(outcome)) clearPending(storage, tableId, storageScope)
      switch (outcome.kind) {
        case 'sent': {
          setSent({
            rows: sentRows(outcome.order.items, sentCart),
            orderTotal: outcome.order.orderTotal,
            shownTotal,
            orderId: outcome.order.orderId,
            billOpened: outcome.order.billOpened,
          })
          // Replace the cart in history: "back" never shows the sent cart.
          if (here) navigate(paths.afterSend, { replace: true, state: location.state })
          updateCart(() => [])
          clearSavedCart(storage, tableId, storageScope)
          if (here) setPhase({ kind: 'idle' })
          return
        }
        case 'refused':
          if (here) setPhase({ kind: 'refused', code: outcome.code, lines })
          // The database does not say which line; price_cart marks it.
          repriceCart()
          return
        case 'too_soon': {
          if (!here) return
          const t = Date.now()
          setNow(t)
          setPhase({ kind: 'too_soon', until: t + outcome.seconds * 1000, seconds: outcome.seconds })
          return
        }
        case 'table_blocked':
          if (here) setPhase({ kind: 'table_blocked', code: outcome.code, lines })
          return
        case 'not_allowed':
          if (here) setPhase({ kind: 'not_allowed', lines })
          return
        case 'unsure':
          if (here) setPhase({ kind: 'unsure', lines })
          return
      }
    })
  }

  const leave = () => {
    visit.current = {}
    guardRef.current = createSendGuard()
    setPhase({ kind: 'idle' })
  }

  // A message about another cart is not shown (the customer changed it since).
  const shown: SendPhase = 'lines' in phase && phase.lines !== cartOrderLines ? { kind: 'idle' } : phase
  const waitSeconds = phase.kind === 'too_soon' ? secondsLeft(phase.until, now) : 0
  return { phase: shown, waitSeconds, canPress, send, leave }
}
