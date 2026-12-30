// T6.2: the answer of rpc('kitchen_get_done'), the "เสร็จแล้ววันนี้" tab.
// Same strict rules as parseBoard (board.ts): exact keys, typed fields.

import {
  hasKeys,
  isCount,
  isDining,
  isLabel,
  isObject,
  isText,
  parseItem,
  time,
  type Dining,
  type KitchenItem,
} from './board.ts'

export type DoneOrder = {
  orderId: number
  tableName: string
  tableKind: Dining
  /** T7.3: the takeaway customer's name or queue number; null for dine-in (and unnamed bills). Always set by the parser; optional only so values built by hand elsewhere stay valid. */
  customerLabel?: string | null
  orderedAt: number
  kitchenStatus: 'done'
  /** ms, server clock: the latest change to done */
  doneAt: number
  items: KitchenItem[]
}

export type DoneList = { serverNow: number; orders: DoneOrder[] }

const ORDER_KEYS = ['order_id', 'table_name', 'table_kind', 'customer_label', 'ordered_at', 'kitchen_status', 'done_at', 'items']

function parseDoneOrder(raw: unknown): DoneOrder | null {
  if (!isObject(raw) || !hasKeys(raw, ORDER_KEYS)) return null
  const orderedAt = time(raw.ordered_at)
  const doneAt = time(raw.done_at)
  if (!isCount(raw.order_id) || !isText(raw.table_name) || !isDining(raw.table_kind)) return null
  if (!isLabel(raw.customer_label)) return null
  if (orderedAt === null || doneAt === null || raw.kitchen_status !== 'done' || !Array.isArray(raw.items)) return null
  const items: KitchenItem[] = []
  for (const it of raw.items as unknown[]) {
    const item = parseItem(it)
    if (!item) return null
    items.push(item)
  }
  return {
    orderId: raw.order_id,
    tableName: raw.table_name,
    tableKind: raw.table_kind,
    customerLabel: raw.customer_label as string | null,
    orderedAt,
    kitchenStatus: 'done',
    doneAt,
    items,
  }
}

export function parseDoneList(data: unknown): DoneList | null {
  if (!isObject(data) || !hasKeys(data, ['server_now', 'orders'])) return null
  const serverNow = time(data.server_now)
  if (serverNow === null || !Array.isArray(data.orders)) return null
  const orders: DoneOrder[] = []
  const ids = new Set<number>()
  for (const raw of data.orders as unknown[]) {
    const order = parseDoneOrder(raw)
    if (!order || ids.has(order.orderId)) return null
    ids.add(order.orderId)
    orders.push(order)
  }
  return { serverNow, orders }
}
