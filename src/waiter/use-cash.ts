// T7.5 part 2: the cash sheet's state and its rpcs. Design:
// docs/design/waiter-ui.md 12.2-12.4.
//
// Every amount comes from the database (D3): "ยอดที่ต้องรับ", the change
// and "ยังขาด" from waiter_preview_cash; after recording, the bill page
// reads waiter_get_bill. The screen reads the cash box as a whole number and
// copies amount_due into the box for "พอดี"; nothing else.
//
// Phases:
//   edit      typing the cash; a preview 300 ms after the last change. Only
//             the answer of the newest request, for the amount now in the
//             box, is used; until it arrives "กำลังคำนวณ…" and confirm is
//             disabled.
//   saving    staff_record_payment(bill, 'cash', cash, expected_total =
//             the preview's amount_due), 20 s timeout. Nothing can be
//             pressed or closed. A second press is stopped twice: the
//             button is disabled and a ref refuses a second call.
//   unsure    no clear answer (bill_not_open, network, timeout, garbled,
//             unknown code): the money MAY be recorded. No confirm button
//             until "ตรวจสอบ".
//   checking  "ตรวจสอบ" = waiter_get_bill: paid -> the bill page ("บิลนี้
//             รับเงินแล้ว โดย {name}"); open -> back to edit with a new
//             preview; cancelled -> the "cancelled" phase; could not check
//             -> unsure again.
//   cancelled the bill was cancelled: nothing to take; only "กลับ".

import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { parseBillDoc, type BillDoc } from './bill'
import {
  PAY_TIMEOUT_MS,
  PREVIEW_DELAY_MS,
  checkOutcome,
  classifyPayResult,
  classifyPreviewError,
  parseCash,
  parsePreview,
  type CashPreview,
  type CheckOutcome,
} from './cash'
import { FETCH_TIMEOUT_MS } from './use-waiter-data'

export type CashPhase = 'edit' | 'saving' | 'unsure' | 'checking' | 'cancelled'

export type PreviewState =
  | { status: 'loading'; forText: string }
  | { status: 'ok'; forText: string; preview: CashPreview }
  | { status: 'failed'; forText: string }

export type CashSheet = {
  billId: number
  title: string
  phase: CashPhase
  /** what is in the cash box (digits only) */
  text: string
  preview: PreviewState
  /** amount_due of the newest preview that arrived (for "ยอดที่ต้องรับ" and "พอดี") */
  amountDue: number | null
  notice: 'total_changed' | 'checked_open' | null
  error: 'not_allowed' | null
}

type RpcError = { code?: string; message?: string }

/** One rpc with a timeout; a thrown error (network, abort) becomes an error without a code. Also used by use-transfer.ts. */
export async function callRpc(
  name: string,
  args: Record<string, unknown>,
  ms: number,
): Promise<{ data: unknown; error: RpcError | null }> {
  try {
    const { data, error } = await supabase.rpc(name, args).abortSignal(AbortSignal.timeout(ms))
    return { data, error }
  } catch (e) {
    return { data: null, error: { message: String(e) } }
  }
}

/** "ตรวจสอบ" (12.4): waiter_get_bill -> what happened to the bill. Shared with the transfer sheet (T7.6). */
export async function checkBill(billId: number): Promise<CheckOutcome> {
  const r = await callRpc('waiter_get_bill', { p_bill_id: billId }, FETCH_TIMEOUT_MS)
  let doc: { ok: true; doc: BillDoc | null } | { ok: false }
  if (r.error) doc = r.error.code === 'P0001' && r.error.message === 'bill_not_found' ? { ok: true, doc: null } : { ok: false }
  else {
    const parsed = parseBillDoc(r.data, billId)
    doc = parsed ? { ok: true, doc: parsed } : { ok: false }
  }
  return checkOutcome(doc)
}

export function useCash(opts: {
  /** after our own payment / after "ตรวจสอบ" found it paid */
  onPaid: (billId: number, arrived: 'paid' | 'checked') => void
  /** the table page loads again (its total changed) */
  reload: () => void
}) {
  const { onPaid, reload } = opts
  const [sheet, setSheet] = useState<CashSheet | null>(null)
  const sheetRef = useRef<CashSheet | null>(null)
  const seq = useRef(0)
  const inFlight = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const openerRef = useRef<HTMLElement | null>(null)

  const set = useCallback((next: CashSheet | null) => {
    sheetRef.current = next
    setSheet(next)
  }, [])
  const patch = useCallback(
    (p: Partial<CashSheet>) => {
      const s = sheetRef.current
      if (s) set({ ...s, ...p })
    },
    [set],
  )

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
      seq.current++
    },
    [],
  )

  async function check() {
    const s = sheetRef.current
    if (!s || (s.phase !== 'unsure' && s.phase !== 'edit')) return
    patch({ phase: 'checking', error: null })
    const outcome = await checkBill(s.billId)
    if (sheetRef.current?.billId !== s.billId) return
    if (outcome.kind === 'paid') {
      set(null)
      onPaid(s.billId, 'checked')
    } else if (outcome.kind === 'open') {
      patch({ phase: 'edit', notice: 'checked_open' })
      requestPreview(0)
    } else if (outcome.kind === 'cancelled') {
      patch({ phase: 'cancelled', notice: null })
    } else {
      patch({ phase: 'unsure' })
    }
  }

  /** Ask for a preview of what is in the box now, after `delay` ms. */
  function requestPreview(delay: number) {
    const s = sheetRef.current
    if (!s) return
    if (timer.current) clearTimeout(timer.current)
    const forText = s.text
    const mine = ++seq.current
    set({ ...s, preview: { status: 'loading', forText } })
    timer.current = setTimeout(async () => {
      timer.current = null
      // An empty box still asks (with 0) for "ยอดที่ต้องรับ"; its change is not shown.
      const cash = parseCash(forText) ?? 0
      const billId = s.billId
      const r = await callRpc('waiter_preview_cash', { p_bill_id: billId, p_cash_received: cash }, FETCH_TIMEOUT_MS)
      const now = sheetRef.current
      if (mine !== seq.current || !now || now.billId !== billId || now.text !== forText) return
      if (r.error) {
        const kind = classifyPreviewError(r.error)
        if (kind === 'bill_closed') {
          // paid or cancelled meanwhile (maybe by another device): check the bill
          set({ ...now, preview: { status: 'failed', forText } })
          void check()
        } else if (kind === 'not_allowed') {
          set({ ...now, preview: { status: 'failed', forText }, error: 'not_allowed' })
        } else {
          set({ ...now, preview: { status: 'failed', forText } })
        }
        return
      }
      const preview = parsePreview(r.data, cash)
      if (!preview) {
        set({ ...now, preview: { status: 'failed', forText } })
        return
      }
      set({ ...now, preview: { status: 'ok', forText, preview }, amountDue: preview.amountDue })
    }, delay)
  }

  function open(billId: number, title: string, opener: HTMLElement | null) {
    openerRef.current = opener
    inFlight.current = false
    set({
      billId,
      title,
      phase: 'edit',
      text: '',
      preview: { status: 'loading', forText: '' },
      amountDue: null,
      notice: null,
      error: null,
    })
    requestPreview(0)
  }

  function close() {
    const s = sheetRef.current
    if (!s || s.phase === 'saving' || s.phase === 'checking') return
    if (timer.current) clearTimeout(timer.current)
    seq.current++
    set(null)
    const opener = openerRef.current
    openerRef.current = null
    setTimeout(() => {
      if (opener && opener.isConnected) opener.focus()
    }, 0)
  }

  function setText(text: string) {
    const s = sheetRef.current
    if (!s || s.phase !== 'edit' || s.text === text) return
    set({ ...s, text })
    requestPreview(PREVIEW_DELAY_MS)
  }

  /** The preview that confirm would use: for the amount in the box, and enough. */
  function ready(s: CashSheet): { cash: number; expected: number } | null {
    const cash = parseCash(s.text)
    if (cash === null || s.preview.status !== 'ok' || s.preview.forText !== s.text || !s.preview.preview.enough) return null
    return { cash, expected: s.preview.preview.amountDue }
  }

  async function confirm() {
    const s = sheetRef.current
    if (!s || s.phase !== 'edit' || inFlight.current) return
    const go = ready(s)
    if (!go) return
    inFlight.current = true
    set({ ...s, phase: 'saving', error: null })
    const r = await callRpc(
      'staff_record_payment',
      { p_bill_id: s.billId, p_method: 'cash', p_cash_received: go.cash, p_expected_total: go.expected },
      PAY_TIMEOUT_MS,
    )
    inFlight.current = false
    if (sheetRef.current?.billId !== s.billId) return
    const outcome = classifyPayResult(r)
    switch (outcome.kind) {
      case 'ok':
        set(null)
        onPaid(s.billId, 'paid')
        return
      case 'total_changed':
        patch({ phase: 'edit', notice: 'total_changed' })
        requestPreview(0)
        reload()
        return
      case 'cash_insufficient':
        patch({ phase: 'edit', notice: null })
        requestPreview(0)
        return
      case 'not_allowed':
        patch({ phase: 'edit', error: 'not_allowed' })
        return
      case 'unsure':
        patch({ phase: 'unsure', notice: null })
        return
    }
  }

  function retryPreview() {
    const s = sheetRef.current
    if (s && s.phase === 'edit') requestPreview(0)
  }

  return {
    sheet,
    ready: sheet ? ready(sheet) : null,
    open,
    close,
    setText,
    confirm: () => void confirm(),
    check: () => void check(),
    retryPreview,
  }
}
