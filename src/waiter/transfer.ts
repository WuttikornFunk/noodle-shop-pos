// T7.6 part 4a: the transfer sheet's pure logic. Design:
// docs/design/waiter-ui.md 13.2-13.6. Tested by transfer.test.ts.
//
// Money rule D3: the screen never adds, subtracts or compares money. The
// amount on the sheet and inside the QR is waiter_preview_transfer's
// amount_due; the confirm sends that same amount as expected_total, and the
// database answers bill_total_changed if the bill moved. "QR ที่แสดง" is the
// amount of the QR that was shown, "ยอดตอนนี้" the amount of the next
// preview: two values from the database, no difference computed.
//
// Privacy (13.7): the recipient is only in the states that can show a QR
// (qr, confirming, saving, and a "changed" box holding the next preview).
// Every other state drops it, and nothing here stores, logs or puts it in
// an error. This file imports no QR code at run time (only a type), so it
// may be loaded with any screen; the QR text is built in the sheet, which
// is loaded on demand (part 4b).

import { hasKeys, isObject } from '../kitchen/board'
import type { PromptPayRecipient } from '../lib/promptpay'
import type { CheckOutcome } from './cash'

export const TRANSFER_CONFIRM_TIMEOUT_MS = 20_000
/** The cap of promptpay.ts and of the database (transfer_amount_too_large above it). */
export const TRANSFER_MAX_BAHT = 99999

export type TransferPreview = { amountDue: number; recipient: PromptPayRecipient }

type RpcError = { code?: string; message?: string }

function isTransferAmount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= TRANSFER_MAX_BAHT
}

/** The recipient as promptpay.ts takes it; anything else (other kinds, dashes, +66) is not read. */
function readRecipient(v: unknown): PromptPayRecipient | null {
  if (!isObject(v) || !hasKeys(v, ['kind', 'value'])) return null
  const { kind, value } = v
  if (typeof value !== 'string') return null
  if (kind === 'mobile' && /^0[0-9]{9}$/.test(value)) return { kind, value }
  if (kind === 'nationalId' && /^[0-9]{13}$/.test(value)) return { kind, value }
  return null
}

/** waiter_preview_transfer's answer, exactly {amount_due, recipient: {kind, value}}, or null. */
export function parseTransferPreview(data: unknown): TransferPreview | null {
  if (!isObject(data) || !hasKeys(data, ['amount_due', 'recipient'])) return null
  if (!isTransferAmount(data.amount_due)) return null
  const recipient = readRecipient(data.recipient)
  return recipient ? { amountDue: data.amount_due, recipient } : null
}

export type PreviewProblem = 'zero' | 'too_large' | 'not_configured' | 'bill_closed' | 'not_allowed' | 'failed'

/** A refused preview (13.2): the reason code, or "failed" (network, anything unknown). */
export function classifyTransferPreviewError(err: RpcError): PreviewProblem {
  if (err.code === 'P0001') {
    switch (err.message) {
      case 'transfer_amount_zero':
        return 'zero'
      case 'transfer_amount_too_large':
        return 'too_large'
      case 'promptpay_not_configured':
        return 'not_configured'
      case 'bill_not_open':
      case 'bill_not_found':
        return 'bill_closed'
      case 'staff_not_allowed':
        return 'not_allowed'
    }
  }
  return 'failed'
}

export type ConfirmOutcome =
  | { kind: 'received'; amountDue: number }
  | { kind: 'total_changed' }
  | { kind: 'not_allowed' }
  | { kind: 'unsure' }

/**
 * waiter_confirm_transfer's answer (13.3). Exactly {amount_due} is
 * "received"; bill_total_changed and staff_not_allowed are clear refusals.
 * Anything else, bill_not_open included (another device, or ours with the
 * answer lost), is "unsure": the money MAY be recorded.
 */
export function classifyConfirmResult(r: { data: unknown; error: RpcError | null }): ConfirmOutcome {
  if (r.error) {
    if (r.error.code === 'P0001') {
      if (r.error.message === 'bill_total_changed') return { kind: 'total_changed' }
      if (r.error.message === 'staff_not_allowed') return { kind: 'not_allowed' }
    }
    return { kind: 'unsure' }
  }
  if (!isObject(r.data) || !hasKeys(r.data, ['amount_due']) || !isTransferAmount(r.data.amount_due)) {
    return { kind: 'unsure' }
  }
  return { kind: 'received', amountDue: r.data.amount_due }
}

// ---------------------------------------------------------------------------
// The sheet's states
// ---------------------------------------------------------------------------
export type BlockReason = 'zero' | 'too_large' | 'not_configured' | 'bad_recipient' | 'not_allowed' | 'cancelled'

export type TransferState =
  /** waiting for a preview; notice after "ตรวจสอบ" found the bill still open */
  | { phase: 'loading'; notice: 'checked_open' | null }
  /** the preview could not be loaded: "ลองใหม่" */
  | { phase: 'failed' }
  /** the QR and "ได้รับเงินแล้ว" */
  | { phase: 'qr'; preview: TransferPreview; notice: 'checked_open' | null }
  /** the second step: "ยืนยันได้รับ {n} บาท" / "ยังไม่ได้รับ กลับไปที่ QR" */
  | { phase: 'confirming'; preview: TransferPreview }
  /** waiter_confirm_transfer is on its way */
  | { phase: 'saving'; preview: TransferPreview }
  /** bill_total_changed: no QR; the amount shown, then the next preview on "แสดง QR ยอดใหม่" */
  | { phase: 'changed'; shown: number; next: TransferPreview | null; nextFailed: boolean }
  /** nothing to take by transfer here (with "ไปเงินสด" where it helps) */
  | { phase: 'blocked'; reason: BlockReason }
  /** no clear answer: "ตรวจสอบ" before anything else */
  | { phase: 'unsure' }
  /** waiter_get_bill is on its way */
  | { phase: 'checking' }
  /** received: the bill page (after our confirm, or after "ตรวจสอบ" found it paid) */
  | { phase: 'done'; arrived: 'paid' | 'checked' }

export type TransferEvent =
  | { type: 'preview_ok'; preview: TransferPreview }
  | { type: 'preview_error'; problem: PreviewProblem }
  | { type: 'retry' }
  | { type: 'payload_invalid' }
  | { type: 'received' }
  | { type: 'not_yet' }
  | { type: 'confirm' }
  | { type: 'confirm_result'; outcome: ConfirmOutcome }
  | { type: 'show_new_qr' }
  | { type: 'check' }
  | { type: 'check_result'; outcome: CheckOutcome }

export function transferStart(): TransferState {
  return { phase: 'loading', notice: null }
}

/** A refused preview, from loading or from the "changed" box. */
function refused(problem: Exclude<PreviewProblem, 'failed'>): TransferState {
  return problem === 'bill_closed' ? { phase: 'checking' } : { phase: 'blocked', reason: problem }
}

/** The next state; an event that does not belong to the current state changes nothing. */
export function transferReducer(s: TransferState, e: TransferEvent): TransferState {
  switch (e.type) {
    case 'preview_ok':
      if (s.phase === 'loading') return { phase: 'qr', preview: e.preview, notice: s.notice }
      if (s.phase === 'changed') return { ...s, next: e.preview, nextFailed: false }
      return s
    case 'preview_error':
      if (s.phase === 'loading') return e.problem === 'failed' ? { phase: 'failed' } : refused(e.problem)
      if (s.phase === 'changed') return e.problem === 'failed' ? { ...s, next: null, nextFailed: true } : refused(e.problem)
      return s
    case 'retry':
      if (s.phase === 'failed') return { phase: 'loading', notice: null }
      if (s.phase === 'changed' && s.nextFailed) return { ...s, nextFailed: false }
      return s
    case 'payload_invalid':
      return s.phase === 'qr' ? { phase: 'blocked', reason: 'bad_recipient' } : s
    case 'received':
      return s.phase === 'qr' ? { phase: 'confirming', preview: s.preview } : s
    case 'not_yet':
      return s.phase === 'confirming' ? { phase: 'qr', preview: s.preview, notice: null } : s
    case 'confirm':
      return s.phase === 'confirming' ? { phase: 'saving', preview: s.preview } : s
    case 'confirm_result':
      if (s.phase !== 'saving') return s
      switch (e.outcome.kind) {
        case 'received':
          return { phase: 'done', arrived: 'paid' }
        case 'total_changed':
          return { phase: 'changed', shown: s.preview.amountDue, next: null, nextFailed: false }
        case 'not_allowed':
          return { phase: 'blocked', reason: 'not_allowed' }
        case 'unsure':
          return { phase: 'unsure' }
      }
      return s
    case 'show_new_qr':
      return s.phase === 'changed' && s.next ? { phase: 'qr', preview: s.next, notice: null } : s
    case 'check':
      return s.phase === 'unsure' ? { phase: 'checking' } : s
    case 'check_result':
      if (s.phase !== 'checking') return s
      switch (e.outcome.kind) {
        case 'paid':
          return { phase: 'done', arrived: 'checked' }
        case 'open':
          return { phase: 'loading', notice: 'checked_open' }
        case 'cancelled':
          return { phase: 'blocked', reason: 'cancelled' }
        case 'unsure':
          return { phase: 'unsure' }
      }
      return s
  }
  return s
}

/** "ได้รับเงินแล้ว": on the QR, and only online. */
export function canPressReceived(s: TransferState, offline: boolean): boolean {
  return s.phase === 'qr' && !offline
}

/** "ยืนยันได้รับ {n} บาท": in the confirm box, and only online. */
export function canConfirm(s: TransferState, offline: boolean): boolean {
  return s.phase === 'confirming' && !offline
}

/** The sheet can be closed except while the database is being asked. */
export function canClose(s: TransferState): boolean {
  return s.phase !== 'saving' && s.phase !== 'checking'
}
