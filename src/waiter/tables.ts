// T7.1: the answer of rpc('waiter_get_tables') and the table cards of /waiter.
//
// Strict parse, as the kitchen board (src/kitchen/board.ts): every field has
// its type and an object with a key the screen does not know is refused, so
// a value added to the answer by mistake (a customer label, a payment) is
// never drawn. The database side is held to the same keys by pgTAP 21.
//
// Money rule D3: the total is shown exactly as the database sent it
// (bill_total); nothing here adds, subtracts or multiplies money.

import { hasKeys, isCount, isDining, isLabel, isObject, isText, time, type Dining } from '../kitchen/board'
import { formatClock } from '../kitchen/clock'
import { WAITER_TEXT as T } from './texts'

export type OrderCounts = { pending: number; cooking: number; done: number }

export type TableBill = {
  billId: number
  /** T7.3: the takeaway customer's name or queue number; null for dine-in (and unnamed bills). Always set by the parser; optional only so values built by hand elsewhere stay valid. */
  customerLabel?: string | null
  /** ms since epoch */
  openedAt: number
  /** bill_total, baht */
  total: number
  activeDishes: number
  cancelledDishes: number
  orders: OrderCounts
  /** ms since epoch; null for a bill without orders */
  lastOrderedAt: number | null
}

export type WaiterTable = { tableId: number; name: string; kind: Dining; bill: TableBill | null }
export type TablesDoc = { serverNow: number; tables: WaiterTable[] }

const TOP_KEYS = ['server_now', 'tables']
const TABLE_KEYS = ['table_id', 'name', 'kind', 'bill']
const BILL_KEYS = ['bill_id', 'customer_label', 'opened_at', 'total', 'active_dishes', 'cancelled_dishes', 'orders', 'last_ordered_at']
const COUNT_KEYS = ['pending', 'cooking', 'done']

/** A non-negative integer: money in baht, or a count. */
export function isWhole(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
}

function parseCounts(raw: unknown): OrderCounts | null {
  if (!isObject(raw) || !hasKeys(raw, COUNT_KEYS)) return null
  const { pending, cooking, done } = raw
  if (!isWhole(pending) || !isWhole(cooking) || !isWhole(done)) return null
  return { pending, cooking, done }
}

function parseBill(raw: unknown): TableBill | null {
  if (!isObject(raw) || !hasKeys(raw, BILL_KEYS)) return null
  const openedAt = time(raw.opened_at)
  const lastOrderedAt = raw.last_ordered_at === null ? null : time(raw.last_ordered_at)
  const orders = parseCounts(raw.orders)
  if (
    !isCount(raw.bill_id) ||
    !isLabel(raw.customer_label) ||
    openedAt === null ||
    !isWhole(raw.total) ||
    !isWhole(raw.active_dishes) ||
    !isWhole(raw.cancelled_dishes) ||
    orders === null ||
    (raw.last_ordered_at !== null && lastOrderedAt === null)
  ) {
    return null
  }
  return {
    billId: raw.bill_id,
    customerLabel: raw.customer_label as string | null,
    openedAt,
    total: raw.total,
    activeDishes: raw.active_dishes,
    cancelledDishes: raw.cancelled_dishes,
    orders,
    lastOrderedAt,
  }
}

function parseTable(raw: unknown): WaiterTable | null {
  if (!isObject(raw) || !hasKeys(raw, TABLE_KEYS)) return null
  if (!isCount(raw.table_id) || !isText(raw.name) || !isDining(raw.kind)) return null
  const bill = raw.bill === null ? null : parseBill(raw.bill)
  if (raw.bill !== null && bill === null) return null
  return { tableId: raw.table_id, name: raw.name, kind: raw.kind, bill }
}

/** waiter_get_tables's answer, or null for anything not exactly that shape. */
export function parseTables(data: unknown): TablesDoc | null {
  if (!isObject(data) || !hasKeys(data, TOP_KEYS)) return null
  const serverNow = time(data.server_now)
  if (serverNow === null || !Array.isArray(data.tables)) return null
  const tables: WaiterTable[] = []
  const ids = new Set<number>()
  for (const raw of data.tables as unknown[]) {
    const t = parseTable(raw)
    if (!t || ids.has(t.tableId)) return null
    ids.add(t.tableId)
    tables.push(t)
  }
  return { serverNow, tables }
}

export type KitchenChip = { status: keyof OrderCounts; text: string }

export type TableCard = {
  tableId: number
  name: string
  takeaway: boolean
  /** the tag "ห่อกลับ": only when the name does not say it already */
  takeawayTag: boolean
  /** T7.3: the takeaway customer's name (null for dine-in / unnamed). */
  label: string | null
  totalText: string
  dishesText: string
  cancelledText: string | null
  chips: KitchenChip[]
  timeText: string
}

function chipsFor(o: OrderCounts): KitchenChip[] {
  const all: KitchenChip[] = [
    { status: 'pending', text: T.chipPending(o.pending) },
    { status: 'cooking', text: T.chipCooking(o.cooking) },
    { status: 'done', text: T.chipDone(o.done) },
  ]
  return all.filter((c) => o[c.status] > 0)
}

/** One card per table with an open bill (owner's Q3: tables without one are hidden in T7.1). */
export function tableCards(doc: TablesDoc): TableCard[] {
  const cards: TableCard[] = []
  for (const t of doc.tables) {
    const b = t.bill
    if (b === null) continue
    cards.push({
      tableId: t.tableId,
      name: t.name,
      takeaway: t.kind === 'takeaway',
      takeawayTag: t.kind === 'takeaway' && !t.name.includes(T.takeaway),
      label: b.customerLabel ?? null,
      totalText: T.baht(b.total),
      dishesText: T.dishes(b.activeDishes),
      cancelledText: b.cancelledDishes > 0 ? T.cancelledCount(b.cancelledDishes) : null,
      chips: chipsFor(b.orders),
      timeText: T.cardTime(formatClock(b.openedAt), b.lastOrderedAt === null ? null : formatClock(b.lastOrderedAt)),
    })
  }
  return cards
}
