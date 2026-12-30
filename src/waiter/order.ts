// T7.2: the waiter orders for a table. Design: docs/design/waiter-ui.md
// section 9. Pure functions of the order pages (WaiterOrderShell), the
// "โต๊ะว่าง" section of /waiter and the bars on the table page after a send.
//
// The menu, dish and cart pages are the customer's (OrderProvider /
// useOrder); nothing here prices, adds or multiplies money (D3). The only
// money shown is the answer's order_total, compared with the total the
// cart showed (totalChanged), never computed.

import type { OrderPaths } from '../customer/customer-context'
import { refusedText } from '../customer/reason-text'
import { totalChanged } from '../customer/send-order'
import type { SendPhase } from '../customer/use-send-order'
import type { TablesDoc } from './tables'
import { WAITER_TEXT as T } from './texts'

/** A table id in a URL: 1-15 digits, no leading 0 (as the table page). */
export function parseTableId(raw: string | undefined): number | null {
  return raw !== undefined && /^[1-9][0-9]{0,14}$/.test(raw) ? Number(raw) : null
}

export function tablePath(tableId: number): string {
  return `/waiter/table/${tableId}`
}

export function orderPath(tableId: number): string {
  return `${tablePath(tableId)}/order`
}

/** The paths of the shared order pages for this table (9.1). No "ดูบิล" (9.3). */
export function waiterOrderPaths(tableId: number): OrderPaths {
  const base = orderPath(tableId)
  return {
    menu: base,
    item: (itemId, editKey) => {
      const p = `${base}/item/${itemId}`
      return editKey ? `${p}?edit=${encodeURIComponent(editKey)}` : p
    },
    cart: `${base}/cart`,
    // A redirect inside the order pages to the table page, carrying the bars.
    afterSend: `${base}/sent`,
    bill: null,
  }
}

export type FreeTable = { tableId: number; name: string }

/** "โต๊ะว่าง": dine-in tables without an open bill, in the answer's order (Q3ก, Q4ก). */
export function freeTables(doc: TablesDoc): FreeTable[] {
  return doc.tables.filter((t) => t.bill === null && t.kind === 'dine_in').map((t) => ({ tableId: t.tableId, name: t.name }))
}

/** How many dishes were sent (a count of the answer's quantities, not money). */
export function dishCount(rows: readonly { quantity: number }[]): number {
  return rows.reduce((n, r) => n + r.quantity, 0)
}

/** What the table page shows after a send. */
export type AfterSend = {
  orderId: number
  /** The bottom bar, 4 s: "ส่งเข้าครัวแล้ว (n ชิ้น)" [+ " · เปิดบิลใหม่"]. */
  success: string
  /** Q7ก: the orange alert "บิลเดิมของโต๊ะนี้ปิดไปแล้ว…" (stays until closed). */
  reopened: boolean
  /** "ราคาปรับตามเมนูล่าสุด ยอดรอบนี้ n บาท" or null. */
  priceNote: string | null
}

/**
 * Q7ก: hadOpenBill = the table had an open bill when the order pages loaded
 * (waiter_get_table, i.e. entered through "สั่งเพิ่ม"). Then a new bill
 * means the old one was closed meanwhile: the orange alert. Otherwise a new
 * bill is expected: " · เปิดบิลใหม่" in the normal bar.
 */
export function afterSendBanner(s: {
  orderId: number
  dishes: number
  billOpened: boolean
  hadOpenBill: boolean
  orderTotal: number
  shownTotal: number | null
}): AfterSend {
  const reopened = s.billOpened && s.hadOpenBill
  const newBill = s.billOpened && !s.hadOpenBill
  return {
    orderId: s.orderId,
    success: T.sentDishes(s.dishes) + (newBill ? T.newBill : ''),
    reopened,
    priceNote: totalChanged(s.shownTotal, s.orderTotal) ? T.priceAdjusted(s.orderTotal) : null,
  }
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

/** The location.state the order pages leave for the table page: { waiterSent: AfterSend }. */
export function parseAfterSend(state: unknown): AfterSend | null {
  if (!isObject(state) || !isObject(state.waiterSent)) return null
  const s = state.waiterSent
  if (typeof s.orderId !== 'number' || !Number.isSafeInteger(s.orderId) || s.orderId < 1) return null
  if (typeof s.success !== 'string' || s.success === '' || typeof s.reopened !== 'boolean') return null
  if (s.priceNote !== null && typeof s.priceNote !== 'string') return null
  return { orderId: s.orderId, success: s.success, reopened: s.reopened, priceNote: s.priceNote }
}

export type WaiterSendMessage = { title: string; text: string | null; backToTables: boolean }

/** The message under the waiter's cart for the last press (9.5); null = none. */
export function waiterSendMessage(phase: SendPhase): WaiterSendMessage | null {
  switch (phase.kind) {
    case 'refused':
      return { title: T.sendRefused, text: refusedText(phase.code), backToTables: false }
    case 'table_blocked':
      return {
        title:
          phase.code === 'table_inactive'
            ? T.tableInactive
            : phase.code === 'takeaway_needs_label'
              ? T.takeawayNeedsLabel
              : T.tableNotFound,
        text: null,
        backToTables: true,
      }
    case 'not_allowed':
      return { title: T.orderNotAllowed, text: null, backToTables: false }
    case 'unsure':
      return { title: T.sendUnsure, text: T.sendUnsureHint, backToTables: false }
    default:
      return null
  }
}
