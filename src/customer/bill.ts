// T5.6: the customer's read-only bill (rpc customer_get_bill).
//
// Money rule D3: every figure shown is the answer's (line_total per dish,
// total). Nothing here adds, subtracts or multiplies money; the view only
// picks words and formats times.
//
// Answers are parsed strictly (as parsePlaceOrder): anything not exactly the
// agreed shape is "failed", never shown. A failed refresh after a good load
// keeps the old bill but marks it "ข้อมูลนี้อาจไม่ใช่ล่าสุด" (stale): an old
// total is never shown as if it were current.

import { classifyLoadError } from './load-menu.ts'
import { isReceiptToken } from './receipt.ts'

export type BillItem = {
  itemName: string
  variantName: string
  options: string[]
  quantity: number
  dining: 'dine_in' | 'takeaway'
  note: string | null
  lineTotal: number
  cancelled: boolean
}

export type BillRound = { round: number; orderedAt: string; items: BillItem[] }
export type Bill = { openedAt: string; rounds: BillRound[]; total: number }
/** T7.7 (C14): the receipt of the bill just paid. The token is a secret: only the link to /r/:token carries it. */
export type ReceiptLink = { token: string; paidAt: string }
/** bill: null = the table has no open bill. receipt: set for a short time after payment (the database decides). */
export type BillAnswer = { bill: Bill | null; receipt: ReceiptLink | null }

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
function isTime(x: unknown): x is string {
  return typeof x === 'string' && !Number.isNaN(Date.parse(x))
}

function parseItem(raw: unknown): BillItem | null {
  if (!isObject(raw)) return null
  if (!isName(raw.item_name) || !isName(raw.variant_name)) return null
  if (!isCount(raw.quantity) || !isMoney(raw.line_total) || typeof raw.cancelled !== 'boolean') return null
  if (raw.dining !== 'dine_in' && raw.dining !== 'takeaway') return null
  if (raw.note !== null && !isName(raw.note)) return null
  if (!Array.isArray(raw.options) || !raw.options.every(isName)) return null
  return {
    itemName: raw.item_name,
    variantName: raw.variant_name,
    options: raw.options as string[],
    quantity: raw.quantity,
    dining: raw.dining,
    note: raw.note,
    lineTotal: raw.line_total,
    cancelled: raw.cancelled,
  }
}

/** null, or exactly {token, paid_at}; undefined for anything else. */
function parseReceiptLink(raw: unknown): ReceiptLink | null | undefined {
  if (raw === null) return null
  if (!isObject(raw) || Object.keys(raw).length !== 2) return undefined
  if (typeof raw.token !== 'string' || !isReceiptToken(raw.token) || !isTime(raw.paid_at)) return undefined
  return { token: raw.token, paidAt: raw.paid_at }
}

/** customer_get_bill's answer, or null for anything not exactly that shape. */
export function parseBill(data: unknown): BillAnswer | null {
  if (!isObject(data) || !('bill' in data) || !('receipt' in data)) return null
  const receipt = parseReceiptLink(data.receipt)
  if (receipt === undefined) return null
  const raw = data.bill
  if (raw === null) return { bill: null, receipt }
  if (!isObject(raw) || !isTime(raw.opened_at) || !isMoney(raw.total) || !Array.isArray(raw.rounds)) return null
  const rounds: BillRound[] = []
  for (const [i, r] of (raw.rounds as unknown[]).entries()) {
    // Rounds are numbered 1, 2, 3 ... in the order they come.
    if (!isObject(r) || r.round !== i + 1 || !isTime(r.ordered_at)) return null
    if (!Array.isArray(r.items) || r.items.length === 0) return null
    const items: BillItem[] = []
    for (const it of r.items as unknown[]) {
      const item = parseItem(it)
      if (!item) return null
      items.push(item)
    }
    rounds.push({ round: i + 1, orderedAt: r.ordered_at, items })
  }
  return { bill: { openedAt: raw.opened_at, rounds, total: raw.total }, receipt }
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

export type BillOutcome = { kind: 'ok'; answer: BillAnswer } | { kind: 'invalid' } | { kind: 'failed' }

export const BILL_TIMEOUT_MS = 15_000

type RpcAnswer = PromiseLike<{ data: unknown; error: unknown }>
/** The part of the Supabase client used here (rpc(...).abortSignal(...)). */
export type BillClient = {
  rpc(fn: string, args: Record<string, unknown>): { abortSignal(signal: AbortSignal): RpcAnswer }
}

/** One rpc answer ({ data, error }) -> one outcome. The error itself is never kept. */
export function classifyBillResult(result: { data?: unknown; error?: unknown }): BillOutcome {
  if (result.error !== null && result.error !== undefined) {
    return classifyLoadError(result.error) === 'invalid' ? { kind: 'invalid' } : { kind: 'failed' }
  }
  const answer = parseBill(result.data)
  return answer ? { kind: 'ok', answer } : { kind: 'failed' }
}

export async function fetchBill(
  client: BillClient,
  token: string,
  timeoutMs: number = BILL_TIMEOUT_MS,
): Promise<BillOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const result = await client.rpc('customer_get_bill', { p_token: token }).abortSignal(controller.signal)
    return classifyBillResult(result)
  } catch {
    return { kind: 'failed' }
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// Screen state: loading / failed / stale
// ---------------------------------------------------------------------------

export type BillState =
  | { phase: 'loading' }
  | { phase: 'invalid' }
  | { phase: 'failed' }
  | { phase: 'ready'; answer: BillAnswer; updatedAt: number; stale: boolean; refreshing: boolean }

export type BillEvent =
  | { type: 'start' }
  | { type: 'done'; outcome: BillOutcome; at: number }

export const BILL_INITIAL: BillState = { phase: 'loading' }

export function nextBillState(prev: BillState, event: BillEvent): BillState {
  if (event.type === 'start') {
    // A refresh keeps what is on screen; anything else starts from "loading".
    return prev.phase === 'ready' ? { ...prev, refreshing: true } : { phase: 'loading' }
  }
  const { outcome, at } = event
  if (outcome.kind === 'ok') {
    return { phase: 'ready', answer: outcome.answer, updatedAt: at, stale: false, refreshing: false }
  }
  if (outcome.kind === 'invalid') return { phase: 'invalid' }
  // failed: after a good load keep the old bill but say it may be old.
  if (prev.phase === 'ready') return { ...prev, stale: true, refreshing: false }
  return { phase: 'failed' }
}

// ---------------------------------------------------------------------------
// Display (words and times only; money is shown as it was read)
// ---------------------------------------------------------------------------

const SHOP_TIME = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Asia/Bangkok',
})

/** "HH:MM" in the shop's time (Thailand), whatever the phone's zone. '' for an unreadable time. */
export function clockText(time: string | number): string {
  const ms = typeof time === 'number' ? time : Date.parse(time)
  return Number.isNaN(ms) ? '' : SHOP_TIME.format(ms)
}

/** The one-price variant is not shown, as in the cart. */
export const SINGLE_PRICE_VARIANT = 'ราคาเดียว'

export type BillLine = {
  name: string
  variant: string | null
  options: string[]
  note: string | null
  dining: 'dine_in' | 'takeaway'
  quantity: number
  price: number
  cancelled: boolean
}
export type BillRoundView = { round: number; time: string; lines: BillLine[] }

export function billRoundsView(bill: Bill): BillRoundView[] {
  return bill.rounds.map((r) => ({
    round: r.round,
    time: clockText(r.orderedAt),
    lines: r.items.map((it) => ({
      name: it.itemName,
      variant: it.variantName === SINGLE_PRICE_VARIANT ? null : it.variantName,
      options: it.options,
      note: it.note,
      dining: it.dining,
      quantity: it.quantity,
      price: it.lineTotal,
      cancelled: it.cancelled,
    })),
  }))
}
