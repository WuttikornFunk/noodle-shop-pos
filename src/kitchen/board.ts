// T6.1: the answer of rpc('kitchen_get_board') and small helpers for the cards.
//
// The parse is strict: every field has its type, and an object with a key
// the screen does not know is refused (a price or a staff name added to the
// answer by mistake makes the screen say "cannot load", it is never drawn).
// The database side is held to the same keys by pgTAP 18.

export type Dining = 'dine_in' | 'takeaway'
export type KitchenStatus = 'pending' | 'cooking'

export type KitchenItem = {
  itemName: string
  variantName: string
  /** Saved option copies, e.g. "เส้นเล็ก", "ข้อ × 2". */
  options: string[]
  quantity: number
  dining: Dining
  note: string | null
  cancelled: boolean
}

export type KitchenOrder = {
  orderId: number
  tableName: string
  tableKind: Dining
  /** T7.3: the takeaway customer's name or queue number; null for dine-in (and unnamed bills). Always set by the parser; optional only so values built by hand elsewhere stay valid. */
  customerLabel?: string | null
  /** ms since epoch, server clock */
  orderedAt: number
  kitchenStatus: KitchenStatus
  items: KitchenItem[]
}

export type Board = {
  /** ms since epoch, the server's now() when it answered */
  serverNow: number
  orders: KitchenOrder[]
}

/** The variant name of a one-price dish; not shown. */
export const SINGLE_PRICE = 'ราคาเดียว'

const TOP_KEYS = ['server_now', 'orders']
const ORDER_KEYS = ['order_id', 'table_name', 'table_kind', 'customer_label', 'ordered_at', 'kitchen_status', 'items']
export const ITEM_KEYS = ['item_name', 'variant_name', 'options', 'quantity', 'dining', 'note', 'cancelled']

export function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

/** Exactly these keys, no more, no fewer. */
export function hasKeys(x: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(x)
  return own.length === keys.length && keys.every((k) => Object.hasOwn(x, k))
}

export function isText(x: unknown): x is string {
  return typeof x === 'string' && x.trim() !== ''
}

export function isCount(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 1
}

export function isDining(x: unknown): x is Dining {
  return x === 'dine_in' || x === 'takeaway'
}

/**
 * T7.3: customer_label is the takeaway customer's name (null for dine-in).
 * Only a string or null is accepted (anything else: a malformed answer).
 */
export function isLabel(x: unknown): x is string | null {
  return x === null || typeof x === 'string'
}

export function time(x: unknown): number | null {
  if (typeof x !== 'string') return null
  const ms = Date.parse(x)
  return Number.isFinite(ms) ? ms : null
}

export function parseItem(raw: unknown): KitchenItem | null {
  if (!isObject(raw) || !hasKeys(raw, ITEM_KEYS)) return null
  const { item_name, variant_name, options, quantity, dining, note, cancelled } = raw
  if (!isText(item_name) || !isText(variant_name) || !isCount(quantity) || !isDining(dining)) return null
  if (!Array.isArray(options) || !options.every(isText)) return null
  if (note !== null && typeof note !== 'string') return null
  if (typeof cancelled !== 'boolean') return null
  return {
    itemName: item_name,
    variantName: variant_name,
    options: [...(options as string[])],
    quantity,
    dining,
    note,
    cancelled,
  }
}

function parseOrder(raw: unknown): KitchenOrder | null {
  if (!isObject(raw) || !hasKeys(raw, ORDER_KEYS)) return null
  const orderedAt = time(raw.ordered_at)
  const status = raw.kitchen_status
  if (!isCount(raw.order_id) || !isText(raw.table_name) || !isDining(raw.table_kind) || orderedAt === null) return null
  if (status !== 'pending' && status !== 'cooking') return null
  if (!isLabel(raw.customer_label)) return null
  if (!Array.isArray(raw.items)) return null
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
    kitchenStatus: status,
    items,
  }
}

/** kitchen_get_board's answer, or null for anything not exactly that shape. */
export function parseBoard(data: unknown): Board | null {
  if (!isObject(data) || !hasKeys(data, TOP_KEYS)) return null
  const serverNow = time(data.server_now)
  if (serverNow === null || !Array.isArray(data.orders)) return null
  const orders: KitchenOrder[] = []
  const ids = new Set<number>()
  for (const raw of data.orders as unknown[]) {
    const order = parseOrder(raw)
    if (!order || ids.has(order.orderId)) return null
    ids.add(order.orderId)
    orders.push(order)
  }
  return { serverNow, orders }
}

/** "ก๋วยเตี๋ยวไก่ตุ๋น พิเศษ"; a one-price dish shows its name only. */
export function dishTitle(item: KitchenItem): string {
  return item.variantName === SINGLE_PRICE ? item.itemName : `${item.itemName} ${item.variantName}`
}

export function cancelledCount(order: KitchenOrder): number {
  return order.items.filter((i) => i.cancelled).length
}

/** T7.3 (Q6ก): the takeaway customer's name to show, or null (dine-in / unnamed). */
export function takeawayLabel(order: { tableKind: Dining; customerLabel?: string | null }): string | null {
  return order.tableKind === 'takeaway' && order.customerLabel ? order.customerLabel : null
}

/** T7.3: what the undo bar names: "{table} · {name}" for a named takeaway. */
export function pressName(order: { tableName: string; tableKind: Dining; customerLabel?: string | null }): string {
  const label = takeawayLabel(order)
  return label ? `${order.tableName} · ${label}` : order.tableName
}

/** The whole order goes home: a takeaway "table", or every dish takeaway. */
export function wholeOrderTakeaway(order: KitchenOrder): boolean {
  if (order.tableKind === 'takeaway') return true
  return order.items.length > 0 && order.items.every((i) => i.dining === 'takeaway')
}
