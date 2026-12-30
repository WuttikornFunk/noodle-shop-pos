// T7.3 part 2: "ส่งเข้าครัว" of a NEW takeaway, rpc waiter_open_takeaway (part 1).
// Design: docs/design/waiter-ui.md 10.5 / 10.7.
//
// The database picks the slot, opens its bill with the name and places the
// first order in one transaction. What is sent: the name, the cart's lines
// and the request id. Never a table id (the draft's table id 0 lives in
// localStorage keys only, 10.10 ข้อ 1).
//
// Outcomes (the waiter's of T7.2 plus two reason codes):
//   sent     a strictly well-formed answer (exactly its seven keys)
//   refused  takeaway_full / invalid_customer_label, or a dish / cart code
//   not_allowed, unsure: as waiter_place_order (classifyWaiterResult)
// Money rule D3: the figures shown come from the answer only.

import type { OrderLine } from '../customer/cart'
import { parsePlaceOrder, SEND_TIMEOUT_MS, type PlacedOrder, type RpcClient } from '../customer/send-order'
import { isCount, isText } from '../kitchen/board'
import { classifyWaiterResult } from './send-order'

export type TakeawayOpened = PlacedOrder & {
  /** The slot the database chose. */
  tableId: number
  tableName: string
  /** The name saved on the bill (trimmed by the database). */
  customerLabel: string
}

export type TakeawaySendOutcome =
  | { kind: 'sent'; order: TakeawayOpened }
  | { kind: 'refused'; code: string }
  | { kind: 'not_allowed' }
  | { kind: 'unsure' }

const ANSWER_KEYS = ['order_id', 'replayed', 'table_id', 'table_name', 'customer_label', 'items', 'order_total']
const ITEM_KEYS = ['item_name', 'variant_name', 'quantity', 'line_total']
const REASON_STATES = new Set(['22023', 'P0001'])
const TAKEAWAY_CODES = new Set(['takeaway_full', 'invalid_customer_label'])

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function hasExactly(x: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(x)
  return own.length === keys.length && keys.every((k) => Object.hasOwn(x, k))
}

/** waiter_open_takeaway's answer, or null for anything not exactly that shape. */
export function parseTakeawayOpen(data: unknown): TakeawayOpened | null {
  if (!isObject(data) || !hasExactly(data, ANSWER_KEYS)) return null
  if (!isCount(data.table_id) || !isText(data.table_name) || !isText(data.customer_label)) return null
  if (!Array.isArray(data.items) || !data.items.every((it) => isObject(it) && hasExactly(it, ITEM_KEYS))) return null
  const order = parsePlaceOrder(data)
  if (!order) return null
  return { ...order, tableId: data.table_id, tableName: data.table_name, customerLabel: data.customer_label }
}

/** One rpc answer ({ data, error } of supabase-js) -> one outcome. */
export function classifyTakeawayResult(result: { data?: unknown; error?: unknown }): TakeawaySendOutcome {
  const { data, error } = result
  if (error !== null && error !== undefined) {
    if (
      isObject(error) &&
      typeof error.code === 'string' &&
      REASON_STATES.has(error.code) &&
      typeof error.message === 'string' &&
      TAKEAWAY_CODES.has(error.message)
    ) {
      return { kind: 'refused', code: error.message }
    }
    const other = classifyWaiterResult({ data: null, error })
    // table_blocked cannot come from waiter_open_takeaway (no table is sent).
    return other.kind === 'table_blocked' || other.kind === 'sent' ? { kind: 'unsure' } : other
  }
  const order = parseTakeawayOpen(data)
  return order ? { kind: 'sent', order } : { kind: 'unsure' }
}

export async function sendTakeawayOpen(
  client: RpcClient,
  req: { label: string; lines: OrderLine[]; requestId: string },
  timeoutMs: number = SEND_TIMEOUT_MS,
): Promise<TakeawaySendOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const result = await client
      .rpc('waiter_open_takeaway', { p_customer_label: req.label, p_lines: req.lines, p_request_id: req.requestId })
      .abortSignal(controller.signal)
    return classifyTakeawayResult(result)
  } catch {
    return { kind: 'unsure' }
  } finally {
    clearTimeout(timer)
  }
}
