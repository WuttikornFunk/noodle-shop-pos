// T7.5 part 2: the cash sheet's pure functions. Design:
// docs/design/waiter-ui.md 12.2-12.4.
//
// Money rule D3: the screen never adds, subtracts or compares money. The
// amount due, the change and "short by" come from waiter_preview_cash; the
// change after recording from staff_record_payment; "who received it" from
// waiter_get_bill. Here: the cash box read as a whole number (text ->
// integer), the shape of each answer, and what happened.

import { hasKeys, isCount, isObject } from '../kitchen/board'
import { livePayment, type BillDoc } from './bill'
import { isWhole } from './tables'

export const CASH_MAX_DIGITS = 6
export const PREVIEW_DELAY_MS = 300
export const PAY_TIMEOUT_MS = 20_000
/** Shortcuts that PUT the amount in the box (Q5ก: never added up). */
export const QUICK_CASH = [100, 500, 1000] as const

/** What the cash box keeps of what was typed: ASCII digits only, 6 at most. */
export function cashDigits(raw: string): string {
  return raw.replace(/[^0-9]/g, '').slice(0, CASH_MAX_DIGITS)
}

/** The box as whole baht, or null (empty / not 1-6 digits): confirm stays disabled. */
export function parseCash(text: string): number | null {
  return /^[0-9]{1,6}$/.test(text) ? Number(text) : null
}

export type CashPreview =
  | { amountDue: number; cashReceived: number; enough: true; changeGiven: number; shortBy: null }
  | { amountDue: number; cashReceived: number; enough: false; changeGiven: null; shortBy: number }

const PREVIEW_KEYS = ['amount_due', 'cash_received', 'enough', 'change_given', 'short_by']

/**
 * waiter_preview_cash's answer for `cash`, or null. An answer for another
 * amount (the box changed while it was on its way) is not used.
 */
export function parsePreview(data: unknown, cash: number): CashPreview | null {
  if (!isObject(data) || !hasKeys(data, PREVIEW_KEYS)) return null
  const { amount_due, cash_received, enough, change_given, short_by } = data
  if (!isWhole(amount_due) || cash_received !== cash) return null
  if (enough === true && isWhole(change_given) && short_by === null) {
    return { amountDue: amount_due, cashReceived: cash, enough: true, changeGiven: change_given, shortBy: null }
  }
  if (enough === false && change_given === null && isCount(short_by)) {
    return { amountDue: amount_due, cashReceived: cash, enough: false, changeGiven: null, shortBy: short_by }
  }
  return null
}

type RpcError = { code?: string; message?: string }

/** A failed preview: the bill is not open any more / not this account / could not load. */
export function classifyPreviewError(err: RpcError): 'bill_closed' | 'not_allowed' | 'failed' {
  if (err.code === 'P0001') {
    if (err.message === 'bill_not_open' || err.message === 'bill_not_found') return 'bill_closed'
    if (err.message === 'staff_not_allowed') return 'not_allowed'
  }
  return 'failed'
}

export type PayOutcome =
  | { kind: 'ok'; amountDue: number; changeGiven: number }
  | { kind: 'total_changed' }
  | { kind: 'cash_insufficient' }
  | { kind: 'not_allowed' }
  | { kind: 'unsure' }

const PAY_KEYS = ['payment_id', 'amount_due', 'change_given']

/**
 * staff_record_payment's answer (12.3). Anything without a clear answer,
 * bill_not_open included (paid by another device, or by us with the answer
 * lost), is "unsure": the money MAY have been recorded, so the screen never
 * says it failed, and never says it worked without the database's row.
 */
export function classifyPayResult(r: { data: unknown; error: RpcError | null }): PayOutcome {
  if (r.error) {
    if (r.error.code === 'P0001') {
      if (r.error.message === 'bill_total_changed') return { kind: 'total_changed' }
      if (r.error.message === 'cash_insufficient') return { kind: 'cash_insufficient' }
      if (r.error.message === 'staff_not_allowed') return { kind: 'not_allowed' }
    }
    return { kind: 'unsure' }
  }
  if (!Array.isArray(r.data) || r.data.length !== 1) return { kind: 'unsure' }
  const row: unknown = r.data[0]
  if (!isObject(row) || !hasKeys(row, PAY_KEYS)) return { kind: 'unsure' }
  if (!isCount(row.payment_id) || !isWhole(row.amount_due) || !isWhole(row.change_given)) return { kind: 'unsure' }
  return { kind: 'ok', amountDue: row.amount_due, changeGiven: row.change_given }
}

export type CheckOutcome =
  | { kind: 'paid'; byName: string; at: number }
  | { kind: 'open' }
  | { kind: 'cancelled' }
  | { kind: 'unsure' }

/** "ตรวจสอบ" (12.4): the bill's status decides; a failed or empty check stays unsure. */
export function checkOutcome(r: { ok: true; doc: BillDoc | null } | { ok: false }): CheckOutcome {
  if (!r.ok || r.doc === null) return { kind: 'unsure' }
  const status = r.doc.bill.status
  if (status === 'open') return { kind: 'open' }
  if (status === 'cancelled') return { kind: 'cancelled' }
  const live = livePayment(r.doc)
  return live ? { kind: 'paid', byName: live.receivedByName, at: live.receivedAt } : { kind: 'unsure' }
}
