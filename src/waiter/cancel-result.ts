// T7.1: one rpc answer of staff_cancel_order_item / staff_cancel_order ->
// what happened (as send-order.ts does for the customer's order):
//   ok                the database cancelled; count = dishes it cancelled
//                     (staff_cancel_order's number; 1 for one dish)
//   already_cancelled another screen cancelled first (the screen is behind)
//   bill_closed       the bill was paid or cancelled meanwhile
//   not_found         the dish / round is not there
//   not_allowed       this account may not cancel
//   invalid_reason    the reason was refused (the screen checks first)
//   unsure            anything else: no network, the 10 s timeout, a
//                     garbled answer, an unknown code. The cancel MAY have
//                     happened, so it is never shown as done. Pressing again
//                     is safe: the database answers already_cancelled and
//                     changes nothing.

import { WAITER_TEXT as T } from './texts'

export type CancelKind = { kind: 'item' } | { kind: 'order' }

export type CancelOutcome =
  | { kind: 'ok'; count: number }
  | { kind: 'already_cancelled' }
  | { kind: 'bill_closed' }
  | { kind: 'not_found' }
  | { kind: 'not_allowed' }
  | { kind: 'invalid_reason' }
  | { kind: 'unsure' }

type RpcResult = { data: unknown; error: { code?: string; message?: string } | null }

const P0001: Record<string, CancelOutcome> = {
  item_already_cancelled: { kind: 'already_cancelled' },
  order_already_cancelled: { kind: 'already_cancelled' },
  bill_not_open: { kind: 'bill_closed' },
  order_item_not_found: { kind: 'not_found' },
  order_not_found: { kind: 'not_found' },
  staff_not_allowed: { kind: 'not_allowed' },
}

export function classifyCancelResult(r: RpcResult, target: CancelKind): CancelOutcome {
  if (r.error) {
    const { code, message } = r.error
    if (code === 'P0001' && message !== undefined && Object.hasOwn(P0001, message)) return P0001[message]
    if (code === '22023' && message === 'invalid_reason') return { kind: 'invalid_reason' }
    return { kind: 'unsure' }
  }
  if (target.kind === 'item') return r.data === null ? { kind: 'ok', count: 1 } : { kind: 'unsure' }
  const n = r.data
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 ? { kind: 'ok', count: n } : { kind: 'unsure' }
}

/** The Thai message for an outcome (null for ok: the success bar says it). */
export function cancelMessage(o: CancelOutcome, target: CancelKind): string | null {
  switch (o.kind) {
    case 'ok':
      return null
    case 'already_cancelled':
      return target.kind === 'item' ? T.alreadyItem : T.alreadyRound
    case 'bill_closed':
      return T.billClosed
    case 'not_found':
      return T.notFound
    case 'not_allowed':
      return T.notAllowed
    case 'invalid_reason':
      return T.invalidReason
    case 'unsure':
      return T.unsure
  }
}

/** Load the table again at once: after a cancel, or when the answer says the screen is behind. */
export function reloadAfter(o: CancelOutcome): boolean {
  return o.kind === 'ok' || o.kind === 'already_cancelled' || o.kind === 'bill_closed' || o.kind === 'not_found'
}
