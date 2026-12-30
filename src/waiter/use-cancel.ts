// T7.1: the cancel dialog's state and its rpc (staff_cancel_order_item /
// staff_cancel_order). Design: docs/design/waiter-ui.md sections 3-4.
//
// Phases:
//   edit      choosing the reason (an error of the last try may be shown)
//   sending   the rpc is on its way (10 s timeout); nothing can be closed
//   waiting   the database answered (cancelled, or "the screen is behind");
//             the table is loading again. The dialog closes when an answer
//             loaded AFTER that arrives (or after 10 s), then a bar says
//             what happened. Nothing is guessed in advance.
//   unsure    no clear answer: it MAY have been cancelled. The dialog stays
//             as it is until the waiter presses "ตรวจสอบ" (the page behind
//             it still updates; a signal or a reconnect does not close or
//             change the dialog under the waiter's hand).
//   checking  "ตรวจสอบ" pressed: the table is loaded again and that load
//             decides: cancelled -> close with "รายการนี้ถูกยกเลิกแล้ว";
//             still active -> back to edit (the reason is kept; pressing
//             again cannot cancel twice); not in the open bill any more ->
//             close. A failed load goes back to unsure.

import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { formatCancelReason, type ReasonChoice } from './cancel-reason'
import { cancelMessage, classifyCancelResult, reloadAfter } from './cancel-result'
import { targetState, type CancelTargetRef, type TableDoc } from './table'
import { WAITER_TEXT as T } from './texts'
import { FETCH_TIMEOUT_MS, type LoadEvent } from './use-waiter-data'

export type CancelTarget =
  | { kind: 'item'; orderItemId: number; title: string; quantity: number; kitchenStarted: boolean }
  | { kind: 'order'; orderId: number; round: number; titles: string[]; kitchenStarted: boolean }

export type Phase = 'edit' | 'sending' | 'waiting' | 'unsure' | 'checking'

export type DialogState = {
  target: CancelTarget
  choice: ReasonChoice | null
  note: string
  phase: Phase
  /** an error of the last try, shown in the dialog */
  error: string | null
  /** local time from which a loaded table decides (waiting / unsure / checking) */
  since: number
  /** the bar to show when the dialog closes after "waiting" */
  closingToast: Toast | null
}

export type Toast = { text: string; tone: 'ok' | 'warn' }

const TOAST_MS = 4_000
const WAIT_MAX_MS = 10_000

function ref(target: CancelTarget): CancelTargetRef {
  return target.kind === 'item' ? { kind: 'item', orderItemId: target.orderItemId } : { kind: 'order', orderId: target.orderId }
}

export function useCancel(opts: {
  reload: () => void
  onLoad: (listener: (e: LoadEvent<TableDoc>) => void) => () => void
}) {
  const { reload, onLoad } = opts
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [toast, setToast] = useState<Toast | null>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const dialogRef = useRef<DialogState | null>(null)
  useEffect(() => {
    dialogRef.current = dialog
  }, [dialog])

  const close = useCallback((next: Toast | null) => {
    dialogRef.current = null
    setDialog(null)
    if (next) setToast(next)
    const opener = openerRef.current
    openerRef.current = null
    // Focus back to the button that opened the dialog (if it is still there).
    setTimeout(() => {
      if (opener && opener.isConnected) opener.focus()
    }, 0)
  }, [])

  // The toast goes away by itself.
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), TOAST_MS)
    return () => clearTimeout(t)
  }, [toast])

  // A table loaded after `since` ends "waiting" and decides "checking"; a
  // failed load sends "checking" back to unsure.
  useEffect(
    () =>
      onLoad((e) => {
        const d = dialogRef.current
        if (!d || e.at < d.since) return
        if (!e.ok) {
          if (d.phase === 'checking') setDialog({ ...d, phase: 'unsure' })
          return
        }
        if (d.phase === 'waiting') {
          close(d.closingToast)
          return
        }
        if (d.phase !== 'checking') return
        const state = e.data === null ? 'gone' : targetState(e.data, ref(d.target))
        if (state === 'cancelled') close({ text: T.nowCancelled, tone: 'ok' })
        else if (state === 'gone') close(null)
        else setDialog({ ...d, phase: 'edit', error: null })
      }),
    [onLoad, close],
  )

  // Waiting too long for the table (it cannot load): close with the bar anyway.
  useEffect(() => {
    if (dialog?.phase !== 'waiting') return
    const t = setTimeout(() => close(dialog.closingToast), WAIT_MAX_MS)
    return () => clearTimeout(t)
  }, [dialog, close])

  function open(target: CancelTarget, opener: HTMLElement | null) {
    openerRef.current = opener
    setToast(null)
    setDialog({ target, choice: null, note: '', phase: 'edit', error: null, since: 0, closingToast: null })
  }

  function update(patch: Partial<Pick<DialogState, 'choice' | 'note'>>) {
    setDialog((d) => (d && d.phase === 'edit' ? { ...d, ...patch, error: null } : d))
  }

  /** "กลับ", Esc, "ปิด": not while the request is on its way or the table is loading. */
  function dismiss() {
    if (!dialog || dialog.phase === 'sending' || dialog.phase === 'waiting' || dialog.phase === 'checking') return
    close(null)
  }

  async function confirm() {
    if (!dialog || dialog.phase !== 'edit') return
    const reason = formatCancelReason(dialog.choice, dialog.note)
    if (!reason.ok) return
    const target = dialog.target
    setDialog({ ...dialog, phase: 'sending', error: null })

    let result: { data: unknown; error: { code?: string; message?: string } | null }
    try {
      const call =
        target.kind === 'item'
          ? supabase.rpc('staff_cancel_order_item', { p_order_item_id: target.orderItemId, p_reason: reason.reason })
          : supabase.rpc('staff_cancel_order', { p_order_id: target.orderId, p_reason: reason.reason })
      result = await call.abortSignal(AbortSignal.timeout(FETCH_TIMEOUT_MS))
    } catch (e) {
      result = { data: null, error: { message: String(e) } }
    }

    const outcome = classifyCancelResult(result, target)
    const now = Date.now()
    if (reloadAfter(outcome)) {
      const toastText =
        outcome.kind === 'ok'
          ? target.kind === 'item'
            ? { text: T.doneItem(target.title), tone: 'ok' as const }
            : { text: T.doneRound(target.round, outcome.count), tone: 'ok' as const }
          : { text: cancelMessage(outcome, target) ?? '', tone: 'warn' as const }
      setDialog((d) =>
        d && {
          ...d,
          phase: 'waiting',
          since: now,
          error: outcome.kind === 'ok' ? null : toastText.text,
          closingToast: toastText,
        },
      )
      reload()
      return
    }
    if (outcome.kind === 'unsure') {
      setDialog((d) => d && { ...d, phase: 'unsure', since: now, error: null })
      return
    }
    setDialog((d) => d && { ...d, phase: 'edit', error: cancelMessage(outcome, target) })
  }

  function check() {
    if (!dialog || dialog.phase !== 'unsure') return
    setDialog({ ...dialog, phase: 'checking', since: Date.now() })
    reload()
  }

  return { dialog, toast, open, update, dismiss, confirm, check, dismissToast: () => setToast(null) }
}
