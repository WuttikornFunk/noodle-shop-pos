// T7.2: the waiter's "ส่งเข้าครัว", rpc waiter_place_order (part 1).
// Design: docs/design/waiter-ui.md 9.5. Pure functions: the screen is part 3.
//
// Every answer becomes one of five outcomes (classifyWaiterResult):
//   sent           a strictly well-formed answer (exactly its five keys,
//                  bill_opened included; replayed or not)
//   refused        the database refused a dish / the cart (the customer's
//                  reason codes); nothing was saved
//   table_blocked  table_inactive / table_not_found; T7.3: takeaway_needs_label
//                  (a takeaway slot without an open bill: open it by name)
//   not_allowed    staff_not_allowed (this account cannot order)
//   unsure         anything else: no network, timeout (20 s), a garbled
//                  answer, order_failed, invalid_request_id, an unknown code,
//                  an expired session (401). The order MAY have reached the
//                  kitchen, so it is never shown as sent; the request id is
//                  kept, and a retry with it cannot order twice.
// The customer's send (src/customer/send-order.ts) is reused as is: its
// strict item parse, its timeout, and its RpcClient type.
// Money rule D3: the figures shown come from the answer only.

import type { OrderLine } from '../customer/cart'
import { parsePlaceOrder, SEND_TIMEOUT_MS, type PlacedOrder, type RpcClient } from '../customer/send-order'

export type WaiterPlacedOrder = PlacedOrder & {
  /** The table had no open bill before this order (owner's Q7ก). Always false on a replay. */
  billOpened: boolean
}

export type WaiterSendOutcome =
  | { kind: 'sent'; order: WaiterPlacedOrder }
  | { kind: 'refused'; code: string }
  | { kind: 'table_blocked'; code: 'table_inactive' | 'table_not_found' | 'takeaway_needs_label' }
  | { kind: 'not_allowed' }
  | { kind: 'unsure' }

export const WAITER_SEND_TIMEOUT_MS = SEND_TIMEOUT_MS

const ANSWER_KEYS = ['order_id', 'replayed', 'bill_opened', 'items', 'order_total']
const ITEM_KEYS = ['item_name', 'variant_name', 'quantity', 'line_total']

/** The sqlstates of our own reason codes (raise exception ... using errcode). */
const REASON_STATES = new Set(['22023', 'P0001'])

/** Codes of a dish or of the cart (price_line / place_order): "ส่งไม่สำเร็จ" + refusedText. */
const REFUSED_CODES = new Set([
  'item_not_found',
  'item_needs_confirm',
  'variant_not_sold',
  'variant_needs_confirm',
  'option_not_on_item',
  'option_needs_confirm',
  'option_quantity_over_max',
  'invalid_option_quantity',
  'invalid_options',
  'duplicate_option',
  'group_below_min',
  'group_above_max',
  'group_needs_confirm',
  'quantity_over_max',
  'invalid_quantity',
  'invalid_dining',
  'invalid_note',
  'invalid_lines',
  'total_over_max',
])
const SOLD_OUT = /^[a-z]+_unavailable$/

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function hasExactly(x: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(x)
  return own.length === keys.length && keys.every((k) => Object.hasOwn(x, k))
}

/** waiter_place_order's answer, or null for anything not exactly that shape. */
export function parseWaiterPlaceOrder(data: unknown): WaiterPlacedOrder | null {
  if (!isObject(data) || !hasExactly(data, ANSWER_KEYS)) return null
  if (typeof data.bill_opened !== 'boolean') return null
  if (!Array.isArray(data.items) || !data.items.every((it) => isObject(it) && hasExactly(it, ITEM_KEYS))) return null
  const order = parsePlaceOrder(data)
  return order ? { ...order, billOpened: data.bill_opened } : null
}

/** One rpc answer ({ data, error } of supabase-js) -> one outcome. */
export function classifyWaiterResult(result: { data?: unknown; error?: unknown }): WaiterSendOutcome {
  const { data, error } = result
  if (error !== null && error !== undefined) {
    if (!isObject(error)) return { kind: 'unsure' }
    const { code, message } = error
    if (typeof code !== 'string' || !REASON_STATES.has(code) || typeof message !== 'string') return { kind: 'unsure' }
    if (message === 'staff_not_allowed') return { kind: 'not_allowed' }
    if (message === 'table_inactive' || message === 'table_not_found' || message === 'takeaway_needs_label') {
      return { kind: 'table_blocked', code: message }
    }
    if (REFUSED_CODES.has(message) || SOLD_OUT.test(message)) return { kind: 'refused', code: message }
    return { kind: 'unsure' }
  }
  const order = parseWaiterPlaceOrder(data)
  return order ? { kind: 'sent', order } : { kind: 'unsure' }
}

/** Keep the request id for the next press? Only while the order may exist (unsure). */
export function keepsWaiterPending(outcome: WaiterSendOutcome): boolean {
  return outcome.kind === 'unsure'
}

export async function sendWaiterOrder(
  client: RpcClient,
  req: { tableId: number; lines: OrderLine[]; requestId: string },
  timeoutMs: number = WAITER_SEND_TIMEOUT_MS,
): Promise<WaiterSendOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const result = await client
      .rpc('waiter_place_order', { p_table_id: req.tableId, p_lines: req.lines, p_request_id: req.requestId })
      .abortSignal(controller.signal)
    // The error itself is not kept or logged.
    return classifyWaiterResult(result)
  } catch {
    return { kind: 'unsure' }
  } finally {
    clearTimeout(timer)
  }
}
