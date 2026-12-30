// T5.4b: sending the cart with the rpc customer_place_order (T5.4a).
//
// Every answer becomes one of five outcomes (classifySendResult):
//   sent           a strictly well-formed answer (replayed or not)
//   refused        the database refused the cart (a reason code, 22023 /
//                  P0001); nothing was saved
//   too_soon       one customer order per 10 s per table; wait `seconds`
//   table_blocked  the token / table cannot order (scan the QR again)
//   unsure         anything else: no network, timeout (20 s), a garbled
//                  answer, order_failed, an unknown code. The order MAY have
//                  reached the kitchen, so it is never shown as sent; the
//                  cart stays and a retry with the same request id cannot
//                  order twice.
// Money rule D3: the figures shown on the sent page are the answer's
// (line_total, order_total); nothing here adds or multiplies money.

import type { CartLine, OrderLine } from './cart.ts'
import type { PriceView } from './use-price.ts'

export type PlacedItem = { itemName: string; variantName: string; quantity: number; lineTotal: number }
export type PlacedOrder = { orderId: number; replayed: boolean; items: PlacedItem[]; orderTotal: number }

export type SendOutcome =
  | { kind: 'sent'; order: PlacedOrder }
  | { kind: 'refused'; code: string }
  | { kind: 'too_soon'; seconds: number }
  | { kind: 'table_blocked' }
  | { kind: 'unsure' }

export const SEND_TIMEOUT_MS = 20_000
/** too_soon without a readable number of seconds. */
export const DEFAULT_WAIT_SECONDS = 10
const MAX_WAIT_SECONDS = 3600

/** The table / token cannot order through this link. */
const TABLE_CODES = new Set(['invalid_token_format', 'invalid_token', 'table_inactive', 'table_not_found', 'table_not_dine_in'])
/** The sqlstates of the reason codes (our own raise exception). */
const REASON_STATES = new Set(['22023', 'P0001'])
const CODE = /^[a-z][a-z0-9_]*$/

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function isMoney(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
}

function isCount(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 1
}

function isName(x: unknown): x is string {
  return typeof x === 'string' && x.trim() !== ''
}

/** customer_place_order's answer, or null for anything not exactly that shape. */
export function parsePlaceOrder(data: unknown): PlacedOrder | null {
  if (!isObject(data)) return null
  if (!isCount(data.order_id) || typeof data.replayed !== 'boolean' || !isMoney(data.order_total)) return null
  if (!Array.isArray(data.items) || data.items.length === 0) return null
  const items: PlacedItem[] = []
  for (const raw of data.items as unknown[]) {
    if (!isObject(raw)) return null
    if (!isName(raw.item_name) || !isName(raw.variant_name) || !isCount(raw.quantity) || !isMoney(raw.line_total)) {
      return null
    }
    items.push({ itemName: raw.item_name, variantName: raw.variant_name, quantity: raw.quantity, lineTotal: raw.line_total })
  }
  return { orderId: data.order_id, replayed: data.replayed, items, orderTotal: data.order_total }
}

function waitSeconds(details: unknown): number {
  const text = typeof details === 'number' ? String(details) : details
  if (typeof text !== 'string' || !/^\d{1,4}$/.test(text)) return DEFAULT_WAIT_SECONDS
  const n = Number(text)
  return n >= 1 && n <= MAX_WAIT_SECONDS ? n : DEFAULT_WAIT_SECONDS
}

/** One rpc answer ({ data, error } of supabase-js) -> one outcome. */
export function classifySendResult(result: { data?: unknown; error?: unknown }): SendOutcome {
  const { data, error } = result
  if (error !== null && error !== undefined) {
    if (!isObject(error)) return { kind: 'unsure' }
    const { code, message } = error
    if (typeof code !== 'string' || !REASON_STATES.has(code)) return { kind: 'unsure' }
    if (typeof message !== 'string' || !CODE.test(message)) return { kind: 'unsure' }
    if (message === 'too_soon') return { kind: 'too_soon', seconds: waitSeconds(error.details) }
    if (TABLE_CODES.has(message)) return { kind: 'table_blocked' }
    return { kind: 'refused', code: message }
  }
  const order = parsePlaceOrder(data)
  return order ? { kind: 'sent', order } : { kind: 'unsure' }
}

/**
 * Keep the request id for the next press? Yes while the order may exist
 * (unsure) or the server asked to wait (too_soon: same id after the wait).
 * A sent order, or a clear refusal (nothing was saved), forgets it.
 */
// T7.2: takes any outcome with a kind (the waiter's sender answers more kinds).
export function keepsPending<T extends { kind: string }>(outcome: T): boolean {
  return outcome.kind === 'too_soon' || outcome.kind === 'unsure'
}

type RpcAnswer = PromiseLike<{ data: unknown; error: unknown }>

/** The part of the Supabase client used here (rpc(...).abortSignal(...)). */
export type RpcClient = {
  rpc(fn: string, args: Record<string, unknown>): { abortSignal(signal: AbortSignal): RpcAnswer }
}

export async function sendOrder(
  client: RpcClient,
  req: { token: string; lines: OrderLine[]; requestId: string },
  timeoutMs: number = SEND_TIMEOUT_MS,
): Promise<SendOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const result = await client
      .rpc('customer_place_order', { p_token: req.token, p_lines: req.lines, p_request_id: req.requestId })
      .abortSignal(controller.signal)
    // The error itself is not kept or logged (it never reaches the screen).
    return classifySendResult(result)
  } catch {
    return { kind: 'unsure' }
  } finally {
    clearTimeout(timer)
  }
}

/** Whole seconds left until `until` (rounded up), never below 0. */
export function secondsLeft(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000))
}

/**
 * The second lock against a double send, next to the "sending" state: a
 * state change only shows on the next render, so two taps in one frame
 * would both see "not sending". This flag changes at once.
 */
export function createSendGuard() {
  let running = false
  return {
    tryStart(): boolean {
      if (running) return false
      running = true
      return true
    },
    finish(): void {
      running = false
    },
    busy(): boolean {
      return running
    },
  }
}

/** Can "ส่งออเดอร์" be pressed? */
export function canSend(s: {
  lineCount: number
  price: PriceView
  sending: boolean
  waitUntil: number | null
  now: number
}): boolean {
  if (s.lineCount === 0 || s.sending) return false
  if (s.waitUntil !== null && s.now < s.waitUntil) return false
  return s.price.status === 'ready' && s.price.price.canSubmit
}

export type SentRow = { itemName: string; variantName: string | null; quantity: number; lineTotal: number }

/**
 * The rows of the sent page, from the answer. The answer's items come in
 * the order of the lines sent; when they line up with the cart that was
 * sent (same count, same names), a one-price dish hides its variant name
 * ("ราคาเดียว") as the cart did. Otherwise every name is shown as is.
 */
export function sentRows(items: readonly PlacedItem[], sentCart: readonly CartLine[]): SentRow[] {
  const aligned = items.length === sentCart.length && items.every((it, i) => it.itemName === sentCart[i].display.itemName)
  return items.map((it, i) => ({
    itemName: it.itemName,
    variantName: aligned && sentCart[i].display.variantName === null ? null : it.variantName,
    quantity: it.quantity,
    lineTotal: it.lineTotal,
  }))
}

/** Did the total change since the cart showed it? A comparison, not a computation. */
export function totalChanged(shownTotal: number | null, orderTotal: number): boolean {
  return shownTotal !== null && shownTotal !== orderTotal
}
