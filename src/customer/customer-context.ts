// T5.3b: what the customer pages share (CustomerShell provides it): the
// table and menu loaded once per visit, the cart, and the cart's prices.
//
// T7.2 (Q5ก, docs/design/waiter-ui.md 9.1): the menu, dish and cart pages
// and the send hook are shared with the waiter's order pages (part 3). They
// read the shared part (OrderContext, useOrder): where each page is
// (paths), how the cart is sent (sender), the header pieces that differ
// (header) and whose localStorage keys the cart uses (storageScope). They
// never read the token. Only the customer's own pages (sent, bill) read it,
// through useCustomer.

import { createContext, useContext, useMemo, type ReactNode, type RefObject } from 'react'
import type { CartLine, Dining, OrderLine } from './cart'
import type { StorageScope } from './cart-storage'
import type { CustomerSession } from './load-menu'
import type { ToastAction } from './toast'
import type { PlacedOrder, SentRow } from './send-order'
import type { PriceView } from './use-price'
import type { SendView } from './use-send-order'

/** Money rule D3: rows and orderTotal are customer_place_order's answer; shownTotal is price_cart's, for comparing only. */
export type SentOrder = {
  rows: SentRow[]
  orderTotal: number
  shownTotal: number | null
  /** T7.2: the answer's order_id (the waiter's table page scrolls to it). */
  orderId?: number
  /** T7.2: the answer's bill_opened (waiter_place_order only). */
  billOpened?: boolean
}

/**
 * What a sender answers. The customer's sendOrder gives SendOutcome (a
 * subset); T7.2 adds what waiter_place_order can say: not_allowed, the code
 * of table_blocked, and bill_opened on a sent order.
 */
export type OrderSendOutcome =
  | { kind: 'sent'; order: PlacedOrder & { billOpened?: boolean } }
  | { kind: 'refused'; code: string }
  | { kind: 'too_soon'; seconds: number }
  | { kind: 'table_blocked'; code?: string }
  | { kind: 'not_allowed' }
  | { kind: 'unsure' }

/**
 * T7.2: the texts of the cart's send area for someone other than the
 * customer (the waiter: "ส่งเข้าครัว", "ส่งอีกครั้ง", its own messages).
 * null in the context = the customer's own (CartPage), unchanged.
 */
export type SendUi = {
  send: string
  sending: string
  /** The button after an "unsure" answer (the same request id is sent again). */
  resend: string
  /** The line under the total. */
  hint: string
  /** The message of the last press; null = the customer's messages. */
  message: ((view: SendView) => ReactNode) | null
}

/** Where the shared order pages are, and where they lead. */
export type OrderPaths = {
  menu: string
  item: (itemId: number, editKey?: string) => string
  cart: string
  /** Where a sent order goes (replacing the cart in history). */
  afterSend: string
  /** The menu's "ดูบิล" link; null = no such link. */
  bill: string | null
}

/** Sends the cart's lines with this request id; never throws. */
export type OrderSender = (req: { lines: OrderLine[]; requestId: string }) => Promise<OrderSendOutcome>

/** The header pieces that differ between the customer's and the waiter's pages. */
export type OrderHeader = {
  /** The top of the menu page. */
  menu: (tableName: string) => ReactNode
  /** The right-hand side of the cart page's header. */
  cartSeat: (tableName: string) => ReactNode
  /**
   * The cart beside the pages on a wide screen, placed by whoever gives it.
   * With it the menu has no cart bar and the cart's address shows the menu.
   * Omitted: the cart is a page of its own.
   */
  aside?: ReactNode
  /**
   * On top of the first category, scrolled with its dishes. It takes the place
   * of the self-service line at that category's end. Omitted: every category
   * ends with the line.
   */
  welcome?: ReactNode
}

/** The menu page as it was left: the category, each category's own scroll position, and the search. */
export type MenuPlace = {
  categoryId: number | null
  tops: Record<number, number>
  query: string
  /** Scroll position of the search results. */
  foundTop: number
}

export type OrderContextValue = {
  session: CustomerSession
  cart: CartLine[]
  /** The cart as p_lines (same array while the cart does not change). */
  cartOrderLines: OrderLine[]
  updateCart: (change: (cart: CartLine[]) => CartLine[]) => void
  cartPrice: PriceView
  /** T5.4b: ask price_cart again for the same cart (after a refused order). */
  repriceCart: () => void
  /** T2.4 part 3: price again quietly (the old figure stays until the answer). */
  refreshCartPrice: (minGapMs?: number) => void
  /** T5.4b: the order just sent, for the "ส่งออเดอร์แล้ว" page (memory only: a reload forgets it). */
  sent: SentOrder | null
  setSent: (sent: SentOrder) => void
  /**
   * A short message ("ใส่ตะกร้าแล้ว") shown and read out on the page at
   * `path` (see toast.ts); with an action ("เลิกทำ") it stays 5 seconds.
   */
  announce: (text: string, path: string, action?: ToastAction) => void
  /** How the menu page was left, kept while another page is open (a reload starts again). */
  menuScroll: RefObject<MenuPlace | null>
  paths: OrderPaths
  sender: OrderSender
  header: OrderHeader
  storageScope: StorageScope
  /** T7.2: the cart's send texts; null = the customer's. */
  sendUi: SendUi | null
  /** T7.3 (Q9ข): "ทานที่ร้าน" / "ห่อกลับ" of a new dish; the customer's is 'dine_in'. */
  defaultDining: Dining
}

export type CustomerContextValue = OrderContextValue & { token: string }

export const OrderContext = createContext<OrderContextValue | null>(null)

/** Only the customer's pages have a token (never stored, never shown). */
export const CustomerTokenContext = createContext<string | null>(null)

export function useOrder(): OrderContextValue {
  const value = useContext(OrderContext)
  if (!value) throw new Error('useOrder outside an order provider')
  return value
}

/** The customer's own pages (sent, bill): the shared part and the token. */
export function useCustomer(): CustomerContextValue {
  const order = useContext(OrderContext)
  const token = useContext(CustomerTokenContext)
  const value = useMemo(() => (order && token !== null ? { ...order, token } : null), [order, token])
  if (!value) throw new Error('useCustomer outside CustomerShell')
  return value
}

export function menuPath(token: string): string {
  return `/t/${token}`
}

export function itemPath(token: string, itemId: number, editKey?: string): string {
  const base = `/t/${token}/item/${itemId}`
  return editKey ? `${base}?edit=${encodeURIComponent(editKey)}` : base
}

export function cartPath(token: string): string {
  return `/t/${token}/cart`
}

export function sentPath(token: string): string {
  return `/t/${token}/sent`
}

export function billPath(token: string): string {
  return `/t/${token}/bill`
}

/** The customer's paths under /t/:token. */
export function customerPaths(token: string): OrderPaths {
  return {
    menu: menuPath(token),
    item: (itemId, editKey) => itemPath(token, itemId, editKey),
    cart: cartPath(token),
    afterSend: sentPath(token),
    bill: billPath(token),
  }
}

/** location.state of a page opened from inside the app, so "back" can be history back. */
export type FromState = { from: 'menu' | 'cart' | 'sent' }

export function cameFrom(state: unknown): FromState['from'] | null {
  if (typeof state === 'object' && state !== null && 'from' in state) {
    const from = (state as { from: unknown }).from
    if (from === 'menu' || from === 'cart' || from === 'sent') return from
  }
  return null
}
