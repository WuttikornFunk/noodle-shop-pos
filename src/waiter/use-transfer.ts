// T7.6 part 4b: the transfer sheet's rpcs around the state machine of
// transfer.ts (part 4a). Design: docs/design/waiter-ui.md 13.3-13.6.
// Loaded with TransferSheet.tsx only (a lazy chunk): the customer's pages
// never load it.
//
// The state is transferReducer's; this hook only asks the database and
// feeds the answers in:
//   preview   waiter_preview_transfer(bill) -> preview_ok / preview_error
//             (a "bill_closed" answer goes straight to "ตรวจสอบ", as cash)
//   confirm   waiter_confirm_transfer(bill, expected_total = amount_due of
//             the preview that drew the QR), 20 s, a ref refuses a second
//             press -> confirm_result; total_changed asks for a new preview
//             and reloads the table page
//   check     checkBill (waiter_get_bill, shared with cash) -> check_result
// Money rule D3: nothing here adds, subtracts or compares money.
//
// Privacy (13.7): the recipient lives in this hook's state only, never in
// a context, the router, storage or the console. Unmounting (closing the
// sheet, leaving the page) drops it; the reducer drops it on
// total_changed, unsure and every refusal. Late answers after unmounting
// are ignored.

import { useEffect, useRef, useState } from 'react'
import { appMode } from '../demo/mode'
import { previewEvent } from '../demo/recipient'
import {
  TRANSFER_CONFIRM_TIMEOUT_MS,
  canConfirm,
  canPressReceived,
  classifyConfirmResult,
  classifyTransferPreviewError,
  parseTransferPreview,
  transferReducer,
  transferStart,
  type TransferEvent,
  type TransferState,
} from './transfer'
import { callRpc, checkBill } from './use-cash'
import { FETCH_TIMEOUT_MS } from './use-waiter-data'

export function useTransfer(opts: {
  /** the sheet is mounted once per bill (it never changes while mounted) */
  billId: number
  /** the table page is offline or stale: nothing can be recorded */
  offline: boolean
  /** after our own confirm / after "ตรวจสอบ" found it paid */
  onPaid: (billId: number, arrived: 'paid' | 'checked') => void
  /** the bill is known to be paid; also when the sheet is gone by then ("back" while saving) */
  onRecorded?: () => void
  /** the table page loads again (its total changed) */
  reload: () => void
}) {
  const { billId, offline } = opts
  const [state, setState] = useState<TransferState>(transferStart)
  const ref = useRef<TransferState>(state)
  const alive = useRef(false)
  const seq = useRef(0)
  const inFlight = useRef(false)
  const callbacks = useRef({ onPaid: opts.onPaid, onRecorded: opts.onRecorded, reload: opts.reload })
  useEffect(() => {
    callbacks.current = { onPaid: opts.onPaid, onRecorded: opts.onRecorded, reload: opts.reload }
  }, [opts.onPaid, opts.onRecorded, opts.reload])

  function send(e: TransferEvent): TransferState {
    const next = transferReducer(ref.current, e)
    ref.current = next
    setState(next)
    return next
  }

  async function requestPreview() {
    const mine = ++seq.current
    const r = await callRpc('waiter_preview_transfer', { p_bill_id: billId }, FETCH_TIMEOUT_MS)
    if (!alive.current || mine !== seq.current) return
    if (r.error) {
      const next = send({ type: 'preview_error', problem: classifyTransferPreviewError(r.error) })
      if (next.phase === 'checking') void runCheck()
      return
    }
    // src/demo: a number that does not belong to the mode stops here.
    send(previewEvent(appMode(), parseTransferPreview(r.data)))
  }

  async function runCheck() {
    const outcome = await checkBill(billId)
    if (outcome.kind === 'paid') callbacks.current.onRecorded?.()
    if (!alive.current) return
    const next = send({ type: 'check_result', outcome })
    if (next.phase === 'done') callbacks.current.onPaid(billId, 'checked')
    else if (next.phase === 'loading') void requestPreview()
  }

  async function confirm() {
    const s = ref.current
    if (s.phase !== 'confirming' || !canConfirm(s, offline) || inFlight.current) return
    inFlight.current = true
    const expected = s.preview.amountDue
    send({ type: 'confirm' })
    const r = await callRpc(
      'waiter_confirm_transfer',
      { p_bill_id: billId, p_expected_total: expected },
      TRANSFER_CONFIRM_TIMEOUT_MS,
    )
    inFlight.current = false
    const outcome = classifyConfirmResult(r)
    if (outcome.kind === 'received') callbacks.current.onRecorded?.()
    if (!alive.current) return
    const next = send({ type: 'confirm_result', outcome })
    if (next.phase === 'done') callbacks.current.onPaid(billId, 'paid')
    else if (next.phase === 'changed') {
      void requestPreview()
      callbacks.current.reload()
    }
  }

  // Once per sheet: the first preview; on unmount the recipient goes with it.
  useEffect(() => {
    const live = alive
    const counter = seq
    const current = ref
    live.current = true
    void requestPreview()
    return () => {
      live.current = false
      counter.current++
      current.current = transferStart()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mounted sheet (one bill)
  }, [])

  return {
    state,
    received: () => {
      if (canPressReceived(ref.current, offline)) send({ type: 'received' })
    },
    notYet: () => void send({ type: 'not_yet' }),
    confirm: () => void confirm(),
    showNewQr: () => void send({ type: 'show_new_qr' }),
    retry: () => {
      const s = ref.current
      if (s.phase === 'failed' || (s.phase === 'changed' && s.nextFailed)) {
        send({ type: 'retry' })
        void requestPreview()
      }
    },
    check: () => {
      if (ref.current.phase !== 'unsure') return
      send({ type: 'check' })
      void runCheck()
    },
    payloadInvalid: () => void send({ type: 'payload_invalid' }),
  }
}
