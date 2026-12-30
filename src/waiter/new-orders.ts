// T6.3: the pure part of the new-order alerts (design: docs/design/
// waiter-ui.md section 15).
//
// * rpc('waiter_get_new_orders') is read strictly, as the other waiter
//   answers: every key and type, no unknown key; anything else is a failed
//   load (nothing changes on screen).
// * Announced: the orders of the latest answer that are not the caller's own
//   and whose id is not remembered. An order that left the answer (all
//   cancelled, bill closed) is simply no longer there.
// * Q3 ค: localStorage keeps the acknowledged order ids of one account, at
//   most 200. Numbers only: no name, dish, money or token.

import { scopePrefix, staffScope, type StorageLike } from '../customer/cart-storage'
import { hasKeys, isCount, isDining, isLabel, isObject, isText, time } from '../kitchen/board'
import type { KitchenScreen } from '../kitchen/connection'
import { parseTableId } from './order'
import { WAITER_TEXT as T } from './texts'

export const ACKED_MAX = 200

export type NewOrder = {
  orderId: number
  tableId: number
  tableName: string
  takeaway: boolean
  /** the takeaway customer's name; null for dine-in */
  label: string | null
  /** the logged-in account placed it */
  mine: boolean
}

const TOP_KEYS = ['server_now', 'orders']
const ORDER_KEYS = [
  'order_id',
  'table_id',
  'table_name',
  'table_kind',
  'customer_label',
  'source',
  'mine',
  'active_dishes',
  'ordered_at',
]

function parseOrder(raw: unknown): NewOrder | null {
  if (!isObject(raw) || !hasKeys(raw, ORDER_KEYS)) return null
  if (!isCount(raw.order_id) || !isCount(raw.table_id) || !isText(raw.table_name) || !isDining(raw.table_kind)) return null
  if (!isLabel(raw.customer_label) || (raw.source !== 'customer' && raw.source !== 'staff')) return null
  if (typeof raw.mine !== 'boolean' || !isCount(raw.active_dishes) || time(raw.ordered_at) === null) return null
  return {
    orderId: raw.order_id,
    tableId: raw.table_id,
    tableName: raw.table_name,
    takeaway: raw.table_kind === 'takeaway',
    label: raw.customer_label as string | null,
    mine: raw.mine,
  }
}

/** The orders of the answer (oldest first), or null for anything not exactly that shape. */
export function parseNewOrders(data: unknown): NewOrder[] | null {
  if (!isObject(data) || !hasKeys(data, TOP_KEYS)) return null
  if (time(data.server_now) === null || !Array.isArray(data.orders)) return null
  const orders: NewOrder[] = []
  const ids = new Set<number>()
  for (const raw of data.orders as unknown[]) {
    const order = parseOrder(raw)
    if (!order || ids.has(order.orderId)) return null
    ids.add(order.orderId)
    orders.push(order)
  }
  return orders
}

/** `acked` with the ids not yet in it at the end; the oldest past ACKED_MAX are dropped. */
export function remember(acked: readonly number[], ids: readonly number[]): number[] {
  return [...new Set([...acked, ...ids])].slice(-ACKED_MAX)
}

/** A table page's content: the orders (rounds) it is showing. */
export type ShownTable = { tableId: number; orderIds: number[] }

/**
 * What a table page has loaded and has on screen, else null: nothing while
 * loading, dropped (old data under the banner), "ลองใหม่", "ไม่พบโต๊ะนี้" or
 * without an open bill.
 */
export function shownTable(
  tableId: number,
  screen: KitchenScreen,
  notFound: boolean,
  bill: { rounds: readonly { orderId: number }[] } | null,
): ShownTable | null {
  if (screen.kind !== 'board' || screen.stale || notFound || !bill) return null
  return { tableId, orderIds: bill.rounds.map((r) => r.orderId) }
}

/** `shown` if the waiter can be seeing it: its own page is open and the tab visible (Q4 ก). */
export function seenTable(shown: ShownTable | null, pathname: string, visible: boolean): ShownTable | null {
  return shown && visible && viewedTableId(pathname) === shown.tableId ? shown : null
}

/**
 * What to announce after an answer. acked null = nothing remembered on this
 * phone yet: silent, everything counts as seen. `viewing` is the table seen on
 * screen (seenTable): its orders are acknowledged at once (Q4 ก), only those
 * in `shownIds` when given, so an order the page does not show yet stays.
 */
export function nextAlerts(
  acked: readonly number[] | null,
  orders: readonly NewOrder[],
  viewing: number | null,
  shownIds?: readonly number[],
): { acked: number[]; unread: NewOrder[] } {
  if (acked === null) return { acked: remember([], orders.map((o) => o.orderId)), unread: [] }
  const known = new Set(acked)
  const fresh = orders.filter((o) => !o.mine && !known.has(o.orderId))
  const seen = (o: NewOrder) => o.tableId === viewing && (!shownIds || shownIds.includes(o.orderId))
  return {
    acked: remember(
      acked,
      fresh.filter(seen).map((o) => o.orderId),
    ),
    unread: fresh.filter((o) => !seen(o)),
  }
}

/** One key per account; null when userId is not a uuid. */
export function ackedKey(userId: string): string | null {
  const scope = staffScope(userId)
  return scope && scopePrefix(scope, 'acked-orders', 'acked-orders')
}

/** The remembered ids, or null when there is nothing usable (or no storage). */
export function readAcked(storage: StorageLike | null, userId: string): number[] | null {
  const key = ackedKey(userId)
  if (!storage || !key) return null
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? 'null')
    return Array.isArray(value) && value.every(isCount) ? value : null
  } catch {
    return null
  }
}

export function saveAcked(storage: StorageLike | null, userId: string, ids: readonly number[]): void {
  const key = ackedKey(userId)
  if (!storage || !key) return
  try {
    storage.setItem(key, JSON.stringify(ids.slice(-ACKED_MAX)))
  } catch {
    // Blocked or full: the ids stay in memory while the app is open.
  }
}

/** Signing out. */
export function forgetAcked(storage: StorageLike | null, userId: string): void {
  const key = ackedKey(userId)
  if (!storage || !key) return
  try {
    storage.removeItem(key)
  } catch {
    // Blocked: nothing could have been saved either.
  }
}

/** "ออเดอร์ใหม่: โต๊ะ 2 · ห่อกลับ 1 (คุณเอ)": each table once, no money. */
export function alertText(orders: readonly NewOrder[]): string {
  const names = new Map<number, string>()
  for (const o of orders) {
    names.set(o.tableId, o.takeaway && o.label ? `${o.tableName} (${o.label})` : o.tableName)
  }
  return T.newOrders([...names.values()].join(' · '))
}

export function tabTitle(count: number): string {
  return T.newOrdersTitle(count)
}

/** The table whose own page is open (not its order pages), else null. */
export function viewedTableId(pathname: string): number | null {
  const match = /^\/waiter\/table\/([^/]+)\/?$/.exec(pathname)
  return match ? parseTableId(match[1]) : null
}
