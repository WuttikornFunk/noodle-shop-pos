import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router'
import { toOrderLines, type CartLine, type Dining } from './cart'
import { awaitingResend, refreshOnReturn } from './cart-refresh'
import { browserStorage, readSavedCart, saveCart, type StorageScope } from './cart-storage'
import {
  OrderContext,
  type MenuPlace,
  type OrderContextValue,
  type OrderHeader,
  type OrderPaths,
  type OrderSender,
  type SendUi,
  type SentOrder,
} from './customer-context'
import type { CustomerSession } from './load-menu'
import { TOAST_MS, UNDO_TOAST_MS, visibleToast, type Toast, type ToastAction } from './toast'
import { usePricer } from './use-price'

// T5.3b / T7.2 (Q5ก): the state the menu, dish and cart pages share, once
// the table and menu are loaded: the cart (saved per table_id under
// `storageScope`, see cart-storage.ts), its price from price_cart (shared by
// the menu's cart bar and the cart page), the order just sent, the toast,
// and how the menu page was left. CustomerShell gives it the customer's
// paths, sender, header and keys; the waiter's order pages (part 3) give
// their own.
//
// The props paths, sender, header and storageScope must keep the same
// identity while they do not change (useMemo / module constants).

export function OrderProvider({
  session,
  paths,
  sender,
  header,
  storageScope,
  sendUi = null,
  defaultDining = 'dine_in',
  children,
}: {
  session: CustomerSession
  paths: OrderPaths
  sender: OrderSender
  header: OrderHeader
  storageScope: StorageScope
  /** T7.2: the cart's send texts; omitted = the customer's. */
  sendUi?: SendUi | null
  /** T7.3 (Q9ข): the default dining of a new dish; omitted = 'dine_in'. */
  defaultDining?: Dining
  children: ReactNode
}) {
  const tableId = session.tableId
  // Read once, when the table is known. Unreadable / expired = empty.
  const [cart, setCart] = useState<CartLine[]>(() => readSavedCart(browserStorage(), tableId, Date.now(), storageScope))
  const cartRef = useRef(cart)

  const updateCart = useCallback(
    (change: (cart: CartLine[]) => CartLine[]) => {
      const next = change(cartRef.current)
      if (next === cartRef.current) return
      cartRef.current = next
      setCart(next)
      saveCart(browserStorage(), tableId, next, Date.now(), storageScope)
    },
    [tableId, storageScope],
  )

  const cartOrderLines = useMemo(() => toOrderLines(cart), [cart])
  const [priceRefresh, setPriceRefresh] = useState(0)
  const repriceCart = useCallback(() => setPriceRefresh((n) => n + 1), [])
  const { view: cartPrice, refresh } = usePricer(cartOrderLines, priceRefresh)
  // T2.4 part 3 (Q5ข): price again when the cart page opens (CartPage) and when
  // the tab comes back, so a manager's change shows before sending.
  const refreshCartPrice = useCallback(
    (minGapMs?: number) => {
      const lines = toOrderLines(cartRef.current)
      if (awaitingResend(browserStorage(), tableId, Date.now(), storageScope, lines)) return
      refresh(minGapMs)
    },
    [tableId, storageScope, refresh],
  )
  useEffect(() => refreshOnReturn(document, refreshCartPrice), [refreshCartPrice])
  // T5.4b: the order just sent (memory only, so a reload of /sent goes to the menu).
  const [sent, setSent] = useState<SentOrder | null>(null)

  const [toast, setToast] = useState<Toast | null>(null)
  const timer = useRef(0)
  const announce = useCallback((text: string, path: string, action?: ToastAction) => {
    window.clearTimeout(timer.current)
    setToast({ text, path, action })
    timer.current = window.setTimeout(() => setToast(null), action ? UNDO_TOAST_MS : TOAST_MS)
  }, [])
  const runAction = (action: ToastAction) => {
    window.clearTimeout(timer.current)
    setToast(null)
    action.run()
  }
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const { pathname } = useLocation()
  const message = visibleToast(toast, pathname)

  // Sit just above the page's fixed bottom bar (or the bottom of the
  // screen when there is none), never over the middle or the header.
  const toastArea = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const area = toastArea.current
    if (!area || !message) return
    const bar = document.querySelector<HTMLElement>('.cm-bottombar, .cm-cartbar')
    area.style.setProperty('--cm-toast-bottom', `${bar ? bar.offsetHeight : 0}px`)
  }, [message, pathname])

  const menuScroll = useRef<MenuPlace | null>(null)

  const value = useMemo<OrderContextValue>(
    () => ({
      session,
      cart,
      cartOrderLines,
      updateCart,
      cartPrice,
      repriceCart,
      refreshCartPrice,
      sent,
      setSent,
      announce,
      menuScroll,
      paths,
      sender,
      header,
      storageScope,
      sendUi,
      defaultDining,
    }),
    [session, cart, cartOrderLines, updateCart, cartPrice, repriceCart, refreshCartPrice, sent, announce, paths, sender, header, storageScope, sendUi, defaultDining],
  )

  return (
    <OrderContext.Provider value={value}>
      {children}
      {/* Always in the page, so screen readers pick up the change. */}
      <div className="cm-toast-area" role="status" aria-live="polite" ref={toastArea}>
        {message && (
          <p className="cm-toast">
            <span>{message}</span>
            {toast?.action && (
              <button type="button" className="cm-toast-action" onClick={() => runAction(toast.action!)}>
                {toast.action.label}
              </button>
            )}
          </p>
        )}
      </div>
    </OrderContext.Provider>
  )
}
