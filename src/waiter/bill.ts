// T7.5 part 2: the answer of rpc('waiter_get_bill') and the bill page
// /waiter/bill/:billId. Design: docs/design/waiter-ui.md 12.5.
//
// Strict parse, as parseTable: exact keys, the answer is for the bill that
// was asked for, rounds and payments of waiter_get_table's shape (parsed by
// the same functions), and the status rules the database keeps
// (bills_guard): an open bill has no live payment and no closed_at; a paid
// bill has closed_at and exactly one live payment; a cancelled bill has
// closed_at and no live payment. Anything else = "could not load".
//
// T7.5 fix: bill.received_by_me (true / false on a paid bill, null without
// a live payment) says whether the CALLER received the live payment. Only
// then is the big change shown (12.5): someone else's payment gets the
// orange box instead, so nobody gives the change twice. Names can repeat,
// so the screen never compares names; the database decides.
//
// Money rule D3: every amount is shown as the database sent it.

import { hasKeys, isDining, isLabel, isObject, isText, time, type Dining } from '../kitchen/board'
import { formatClock } from '../kitchen/clock'
import { parseTableId } from './order'
import { paymentAmount, parsePaymentRow, parseRounds, voidedRows, type AnyPayment, type VoidedRow, type VoidInfo, type WaiterRound } from './table'
import { isWhole } from './tables'
import { WAITER_TEXT as T } from './texts'

export type BillStatus = 'open' | 'paid' | 'cancelled'
export type BillPayment = AnyPayment

export type BillDoc = {
  serverNow: number
  table: { tableId: number; name: string; kind: Dining }
  bill: {
    billId: number
    status: BillStatus
    customerLabel: string | null
    openedAt: number
    closedAt: number | null
    total: number
    rounds: WaiterRound[]
    payments: BillPayment[]
    /** T7.5 fix: the caller received the live payment; null without one */
    receivedByMe: boolean | null
  }
}

const TOP_KEYS = ['server_now', 'table', 'bill']
const TABLE_KEYS = ['table_id', 'name', 'kind']
const BILL_KEYS = [
  'bill_id',
  'status',
  'customer_label',
  'opened_at',
  'closed_at',
  'total',
  'rounds',
  'payments',
  'received_by_me',
]

/** A bill id from the URL: 1-15 digits, no leading zero (as parseTableId). */
export function parseBillId(raw: string | undefined): number | null {
  return parseTableId(raw)
}

export function billPath(billId: number): string {
  return `/waiter/bill/${billId}`
}

function isStatus(x: unknown): x is BillStatus {
  return x === 'open' || x === 'paid' || x === 'cancelled'
}

/** waiter_get_bill's answer for `billId`, or null for anything not exactly that shape. */
export function parseBillDoc(data: unknown, billId: number): BillDoc | null {
  if (!isObject(data) || !hasKeys(data, TOP_KEYS)) return null
  const serverNow = time(data.server_now)
  if (serverNow === null) return null
  const t = data.table
  if (!isObject(t) || !hasKeys(t, TABLE_KEYS)) return null
  if (typeof t.table_id !== 'number' || !Number.isSafeInteger(t.table_id) || t.table_id < 1) return null
  if (!isText(t.name) || !isDining(t.kind)) return null

  const b = data.bill
  if (!isObject(b) || !hasKeys(b, BILL_KEYS)) return null
  if (b.bill_id !== billId || !isStatus(b.status) || !isLabel(b.customer_label) || !isWhole(b.total)) return null
  const openedAt = time(b.opened_at)
  if (openedAt === null) return null
  const closedAt = b.closed_at === null ? null : time(b.closed_at)
  if (b.closed_at !== null && closedAt === null) return null
  if ((b.status === 'open') !== (closedAt === null)) return null

  const rounds = parseRounds(b.rounds)
  if (!rounds || !Array.isArray(b.payments)) return null
  const payments: BillPayment[] = []
  for (const raw of b.payments as unknown[]) {
    const p = parsePaymentRow(raw)
    if (!p) return null
    payments.push(p)
  }
  const live = payments.filter((p) => p.voided === null).length
  if (b.status === 'paid' ? live !== 1 : live !== 0) return null
  // a boolean exactly when there is a live payment (paid), else null
  if (b.status === 'paid' ? typeof b.received_by_me !== 'boolean' : b.received_by_me !== null) return null

  return {
    serverNow,
    table: { tableId: t.table_id, name: t.name, kind: t.kind },
    bill: {
      billId,
      status: b.status,
      customerLabel: b.customer_label as string | null,
      openedAt,
      closedAt,
      total: b.total,
      rounds,
      payments,
      receivedByMe: b.received_by_me as boolean | null,
    },
  }
}

/** The payment that is not voided (only on a paid bill). */
export function livePayment(doc: BillDoc): BillPayment | null {
  return doc.bill.payments.find((p) => p.voided === null) ?? null
}

export type BillView = {
  status: BillStatus
  tag: string
  /** "ปิดบิล HH:MM", null while open */
  closed: string | null
  /** the change of the live cash payment ("295 บาท"), shown big; null otherwise */
  change: string | null
  /** the live payment's line, as 11.1 */
  amount: string | null
  receivedBy: string | null
  /** payments voided before (the box of 11.1, without the "reopened" line) */
  voided: VoidedRow[]
}

export function billView(doc: BillDoc): BillView {
  const { bill } = doc
  const live = livePayment(doc)
  const voided = bill.payments.filter((p): p is BillPayment & { voided: VoidInfo } => p.voided !== null)
  return {
    status: bill.status,
    tag: bill.status === 'paid' ? T.billPaid : bill.status === 'cancelled' ? T.billCancelled : T.billOpen,
    closed: bill.closedAt === null ? null : T.closedAt(formatClock(bill.closedAt)),
    // the big change only for the one who received the money (T7.5 fix)
    change:
      live && bill.receivedByMe === true && live.method === 'cash' && live.changeGiven !== null
        ? T.baht(live.changeGiven)
        : null,
    amount: live ? paymentAmount(live) : null,
    receivedBy: live ? T.receivedBy(live.receivedByName, formatClock(live.receivedAt)) : null,
    voided: voidedRows(voided),
  }
}

/** How the page was reached: after our own payment, or after "ตรวจสอบ" (12.3, 12.4). */
export type Arrival = 'paid' | 'checked'

export function parseArrival(state: unknown): Arrival | null {
  if (typeof state !== 'object' || state === null) return null
  const a = (state as { arrived?: unknown }).arrived
  return a === 'paid' || a === 'checked' ? a : null
}

/**
 * The green bar at the top: only while the bill is paid and WE received it.
 * After "ตรวจสอบ" it says our payment was saved although the answer was
 * lost. Someone else's payment: no green bar (paidByOtherAlert says it).
 */
export function arrivalBar(arrived: Arrival | null, doc: BillDoc): string | null {
  if (arrived === null || doc.bill.status !== 'paid' || doc.bill.receivedByMe !== true) return null
  return arrived === 'paid' ? T.paidBar : T.paidCheckedMine
}

/** The orange box when another staff member received the money, however the page was reached. */
export function paidByOtherAlert(doc: BillDoc): string | null {
  const live = livePayment(doc)
  if (doc.bill.status !== 'paid' || doc.bill.receivedByMe !== false || !live) return null
  // T7.6: a transfer has no change to give back; the text says not to take it twice
  const text = live.method === 'transfer' ? T.paidByOtherAlertTransfer : T.paidByOtherAlert
  return text(live.receivedByName, formatClock(live.receivedAt))
}
