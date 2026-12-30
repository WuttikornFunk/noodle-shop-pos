// T7.1: the answer of rpc('waiter_get_table') and helpers for the table page.
//
// Strict parse (see tables.ts). The answer must be for the table that was
// asked for; rounds must be numbered 1, 2, 3 ... in order and every id may
// appear once. A cancelled dish carries {reason, by_name, at,
// after_cooking}; those are shown to the waiter / manager only (owner's 2ก).
//
// Money rule D3: total and line_total are shown as the database sent them.
//
// T7.4: each round carries ordered_by_name (the staff name, null for a
// customer round) and the bill carries payments (every payment of the open
// bill, all voided: bills_guard), both checked strictly. part 2 shows them:
// the name in the round heading, the payments in the voided-payment box
// (docs/design/waiter-ui.md 11.1). Every amount is shown as sent; nothing
// is added, subtracted or compared here.

import { hasKeys, isCount, isDining, isLabel, isObject, isText, SINGLE_PRICE, time, type Dining } from '../kitchen/board'
import { formatClock } from '../kitchen/clock'
import { isWhole } from './tables'
import { WAITER_TEXT as T } from './texts'

export type KitchenState = 'pending' | 'cooking' | 'done'

export type CancelInfo = { reason: string; byName: string; at: number; afterCooking: boolean }

export type WaiterItem = {
  orderItemId: number
  itemName: string
  variantName: string
  options: string[]
  quantity: number
  dining: Dining
  note: string | null
  /** order_item_prices.line_total, baht */
  lineTotal: number
  cancelled: CancelInfo | null
}

export type WaiterRound = {
  round: number
  orderId: number
  orderedAt: number
  source: 'customer' | 'staff'
  /** T7.4: the staff member's name copied when they ordered; null for a customer round. */
  orderedByName: string | null
  kitchenStatus: KitchenState
  items: WaiterItem[]
}

export type VoidInfo = { reason: string; byName: string; at: number }

/** T7.4: one payment of the open bill, values as the database sent them (baht). */
export type PaymentInfo = {
  method: 'cash' | 'transfer'
  amountDue: number
  cashReceived: number | null
  changeGiven: number | null
  receivedByName: string
  receivedAt: number
  voided: VoidInfo
}

export type TableBillDetail = {
  billId: number
  /** T7.3: the takeaway customer's name or queue number; null for dine-in (and unnamed bills). Always set by the parser; optional only so values built by hand elsewhere stay valid. */
  customerLabel?: string | null
  openedAt: number
  total: number
  rounds: WaiterRound[]
  /** T7.4: every payment of the open bill (all voided), by time. Always set by the parser; optional only so values built by hand elsewhere stay valid. */
  payments?: PaymentInfo[]
}

export type TableDoc = {
  serverNow: number
  table: { tableId: number; name: string; kind: Dining }
  bill: TableBillDetail | null
}

const TOP_KEYS = ['server_now', 'table', 'bill']
const TABLE_KEYS = ['table_id', 'name', 'kind']
const BILL_KEYS = ['bill_id', 'customer_label', 'opened_at', 'total', 'rounds', 'payments']
const ROUND_KEYS = ['round', 'order_id', 'ordered_at', 'source', 'ordered_by_name', 'kitchen_status', 'items']
const PAYMENT_KEYS = [
  'method',
  'amount_due',
  'cash_received',
  'change_given',
  'received_by_name',
  'received_at',
  'voided',
]
const VOIDED_KEYS = ['reason', 'by_name', 'at']
const ITEM_KEYS = [
  'order_item_id',
  'item_name',
  'variant_name',
  'options',
  'quantity',
  'dining',
  'note',
  'line_total',
  'cancelled',
]
const CANCEL_KEYS = ['reason', 'by_name', 'at', 'after_cooking']

function parseCancel(raw: unknown): CancelInfo | null {
  if (!isObject(raw) || !hasKeys(raw, CANCEL_KEYS)) return null
  const at = time(raw.at)
  if (!isText(raw.reason) || !isText(raw.by_name) || at === null || typeof raw.after_cooking !== 'boolean') return null
  return { reason: raw.reason, byName: raw.by_name, at, afterCooking: raw.after_cooking }
}

function parseItem(raw: unknown): WaiterItem | null {
  if (!isObject(raw) || !hasKeys(raw, ITEM_KEYS)) return null
  const { order_item_id, item_name, variant_name, options, quantity, dining, note, line_total } = raw
  if (!isCount(order_item_id) || !isText(item_name) || !isText(variant_name)) return null
  if (!Array.isArray(options) || !options.every(isText)) return null
  if (!isCount(quantity) || !isDining(dining) || !isWhole(line_total)) return null
  if (note !== null && !isText(note)) return null
  const cancelled = raw.cancelled === null ? null : parseCancel(raw.cancelled)
  if (raw.cancelled !== null && cancelled === null) return null
  return {
    orderItemId: order_item_id,
    itemName: item_name,
    variantName: variant_name,
    options: options as string[],
    quantity,
    dining,
    note,
    lineTotal: line_total,
    cancelled,
  }
}

/** T7.5: a payment as waiter_get_bill sends it: voided null for the live one. */
export type AnyPayment = Omit<PaymentInfo, 'voided'> & { voided: VoidInfo | null }

/** One payment of the open bill (T7.4): exact keys, money as sent, voided {reason, by_name, at}. */
function parsePayment(raw: unknown): PaymentInfo | null {
  const p = parsePaymentRow(raw)
  // design 11.5: a payment that is not voided cannot be on an open bill
  return p && p.voided !== null ? { ...p, voided: p.voided } : null
}

/**
 * One payment row (T7.4, T7.5): exact keys, money as sent (cash: received and
 * change; transfer: neither), voided null or {reason, by_name, at}.
 */
export function parsePaymentRow(raw: unknown): AnyPayment | null {
  if (!isObject(raw) || !hasKeys(raw, PAYMENT_KEYS)) return null
  const { method, amount_due, cash_received, change_given, received_by_name, received_at, voided } = raw
  const receivedAt = time(received_at)
  if (!isWhole(amount_due) || !isText(received_by_name) || receivedAt === null) return null
  if (method === 'cash') {
    if (!isWhole(cash_received) || !isWhole(change_given)) return null
  } else if (method === 'transfer') {
    if (cash_received !== null || change_given !== null) return null
  } else return null
  const base = {
    method,
    amountDue: amount_due,
    cashReceived: cash_received as number | null,
    changeGiven: change_given as number | null,
    receivedByName: received_by_name,
    receivedAt,
  } as const
  if (voided === null) return { ...base, voided: null }
  if (!isObject(voided) || !hasKeys(voided, VOIDED_KEYS)) return null
  const at = time(voided.at)
  if (!isText(voided.reason) || !isText(voided.by_name) || at === null) return null
  return { ...base, voided: { reason: voided.reason, byName: voided.by_name, at } }
}

function isKitchenState(x: unknown): x is KitchenState {
  return x === 'pending' || x === 'cooking' || x === 'done'
}

function parseRound(raw: unknown, itemIds: Set<number>): WaiterRound | null {
  if (!isObject(raw) || !hasKeys(raw, ROUND_KEYS)) return null
  const orderedAt = time(raw.ordered_at)
  if (!isCount(raw.round) || !isCount(raw.order_id) || orderedAt === null) return null
  if ((raw.source !== 'customer' && raw.source !== 'staff') || !isKitchenState(raw.kitchen_status)) return null
  // T7.4: the staff name or null (null for a customer round in the database)
  if (raw.ordered_by_name !== null && !isText(raw.ordered_by_name)) return null
  if (!Array.isArray(raw.items)) return null
  const items: WaiterItem[] = []
  for (const it of raw.items as unknown[]) {
    const item = parseItem(it)
    if (!item || itemIds.has(item.orderItemId)) return null
    itemIds.add(item.orderItemId)
    items.push(item)
  }
  return {
    round: raw.round,
    orderId: raw.order_id,
    orderedAt,
    source: raw.source,
    orderedByName: raw.ordered_by_name as string | null,
    kitchenStatus: raw.kitchen_status,
    items,
  }
}

/** The rounds of a bill: numbered 1, 2, 3 ... in order, every order / dish id once. */
export function parseRounds(raw: unknown): WaiterRound[] | null {
  if (!Array.isArray(raw)) return null
  const rounds: WaiterRound[] = []
  const orderIds = new Set<number>()
  const itemIds = new Set<number>()
  for (const r of raw as unknown[]) {
    const round = parseRound(r, itemIds)
    if (!round || orderIds.has(round.orderId) || round.round !== rounds.length + 1) return null
    orderIds.add(round.orderId)
    rounds.push(round)
  }
  return rounds
}

function parseBill(raw: unknown): TableBillDetail | null {
  if (!isObject(raw) || !hasKeys(raw, BILL_KEYS)) return null
  const openedAt = time(raw.opened_at)
  if (!isCount(raw.bill_id) || openedAt === null || !isWhole(raw.total) || !Array.isArray(raw.rounds)) return null
  if (!isLabel(raw.customer_label)) return null
  if (!Array.isArray(raw.payments)) return null
  const payments: PaymentInfo[] = []
  for (const p of raw.payments as unknown[]) {
    const payment = parsePayment(p)
    if (!payment) return null
    payments.push(payment)
  }
  const rounds = parseRounds(raw.rounds)
  if (!rounds) return null
  return { billId: raw.bill_id, customerLabel: raw.customer_label as string | null, openedAt, total: raw.total, rounds, payments }
}

/** waiter_get_table's answer for `tableId`, or null for anything not exactly that shape. */
export function parseTable(data: unknown, tableId: number): TableDoc | null {
  if (!isObject(data) || !hasKeys(data, TOP_KEYS)) return null
  const serverNow = time(data.server_now)
  if (serverNow === null) return null
  const t = data.table
  if (!isObject(t) || !hasKeys(t, TABLE_KEYS)) return null
  if (t.table_id !== tableId || !isText(t.name) || !isDining(t.kind)) return null
  const bill = data.bill === null ? null : parseBill(data.bill)
  if (data.bill !== null && bill === null) return null
  return { serverNow, table: { tableId, name: t.name, kind: t.kind }, bill }
}

export function activeItems(round: WaiterRound): WaiterItem[] {
  return round.items.filter((i) => i.cancelled === null)
}

/** "ยกเลิกทั้งรอบ" when at least 2 dishes are still active (one left: its own button). */
export function canCancelRound(round: WaiterRound): boolean {
  return activeItems(round).length >= 2
}

export function roundFullyCancelled(round: WaiterRound): boolean {
  return round.items.length > 0 && activeItems(round).length === 0
}

/** C2: the kitchen has started this round (the database sets the flag itself; the screen only warns). */
export function kitchenStarted(round: WaiterRound): boolean {
  return round.kitchenStatus !== 'pending'
}

export function roundHeading(round: WaiterRound): string {
  return T.roundHeading(
    round.round,
    formatClock(round.orderedAt),
    round.source === 'customer'
      ? T.sourceCustomer
      : round.orderedByName === null
        ? T.sourceStaff
        : T.sourceStaffBy(round.orderedByName),
  )
}

export type VoidedRow = { tag: string; amount: string; receivedBy: string; voidedBy: string; reason: string }
export type VoidedBox = { heading: string; rows: VoidedRow[]; footer: string }

/**
 * T7.4 (11.1): the box under the total box, or null when the bill has no
 * payment. Every payment in the order the database sent (by time, Q5ก).
 * Amounts are the database's values; the total now is always shown too
 * (owner, 28 Nov 2026: both values, nothing compared).
 */
export function voidedBox(bill: TableBillDetail): VoidedBox | null {
  const payments = bill.payments ?? []
  if (payments.length === 0) return null
  return { heading: T.voidedHeading, rows: voidedRows(payments), footer: T.reopened(bill.total) }
}

/** "เงินสด {due} บาท · รับ {r} · ทอน {c}" / "โอน {due} บาท", the payment's own values. */
export function paymentAmount(p: AnyPayment): string {
  return p.method === 'cash' && p.cashReceived !== null && p.changeGiven !== null
    ? T.payCash(p.amountDue, p.cashReceived, p.changeGiven)
    : T.payTransfer(p.amountDue)
}

/** The rows of the voided-payment box (11.1), also used on the bill page (12.5). */
export function voidedRows(payments: readonly (AnyPayment & { voided: VoidInfo })[]): VoidedRow[] {
  return payments.map((p) => ({
    tag: T.voidedTag,
    amount: paymentAmount(p),
    receivedBy: T.receivedBy(p.receivedByName, formatClock(p.receivedAt)),
    voidedBy: T.voidedBy(p.voided.byName, formatClock(p.voided.at)),
    reason: T.cancelledReason(p.voided.reason),
  }))
}

/** "กะเพรา หมูสับ"; a one-price dish shows its name only. */
export function itemTitle(item: WaiterItem): string {
  return item.variantName === SINGLE_PRICE ? item.itemName : `${item.itemName} ${item.variantName}`
}

export type CancelTargetRef = { kind: 'item'; orderItemId: number } | { kind: 'order'; orderId: number }

/** After "ตรวจสอบ": is the dish / round cancelled now, still active, or not in the open bill any more? */
export function targetState(doc: TableDoc, target: CancelTargetRef): 'cancelled' | 'active' | 'gone' {
  const rounds = doc.bill?.rounds ?? []
  if (target.kind === 'order') {
    const round = rounds.find((r) => r.orderId === target.orderId)
    if (!round) return 'gone'
    return activeItems(round).length === 0 ? 'cancelled' : 'active'
  }
  const item = rounds.flatMap((r) => r.items).find((i) => i.orderItemId === target.orderItemId)
  if (!item) return 'gone'
  return item.cancelled === null ? 'active' : 'cancelled'
}
