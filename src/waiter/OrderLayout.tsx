import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { totalDishes } from '../customer/cart'
import { CartPanel } from '../customer/CartPanel'
import { useOrder, type FromState } from '../customer/customer-context'
import { SharedSendContext } from '../customer/send-context'
import { useSendOrder } from '../customer/use-send-order'
import { TableBill } from './TableBill'
import { WAITER_TEXT as T } from './texts'

// The order pages of a table and of a new takeaway (docs/design/waiter-ui.md
// 16.3). Narrow: only the page in the middle, as it was. Wide: the left part,
// the menu or dish page, "ยังไม่ส่ง" (the cart, header.aside) and "ส่งแล้ว"
// (the table's bill). The two totals are two answers of the database and are
// never added (D3).

export function OrderLayout({
  wide,
  nav,
  tableId,
  children,
}: {
  wide: boolean
  /** the left part; shown only when wide */
  nav: ReactNode
  /** null: a new takeaway, which has no bill yet */
  tableId: number | null
  children: ReactNode
}) {
  const { header } = useOrder()
  // The send is kept here, above the cart page and the cart beside the menu:
  // the screen can turn while an order is on its way.
  const sender = useSendOrder()
  const sending = sender.phase.kind === 'sending'
  useCartOnScreen(wide, sender)

  return (
    <SharedSendContext value={sender}>
      {wide && nav}
      {/* What is sent is what is shown: no dish goes in the cart meanwhile. */}
      <div className="wo-middle" inert={wide && sending}>
        {children}
      </div>
      {header.aside}
      {tableId !== null && <OrderBill tableId={tableId} wide={wide} sending={sending} />}
    </SharedSendContext>
  )
}

/**
 * The cart is on screen when the screen is wide, or on the cart page. When a
 * send is on its way (or its answer was lost) and the screen gets narrow over
 * the menu, the cart page opens to show it. Leaving the cart page of a narrow
 * screen ends the send's messages, as it always did.
 */
function useCartOnScreen(wide: boolean, sender: ReturnType<typeof useSendOrder>) {
  const { paths } = useOrder()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const onCart = pathname.replace(/\/+$/, '') === paths.cart
  const onMenu = pathname.replace(/\/+$/, '') === paths.menu
  const wasWide = useRef(wide)
  const kind = sender.phase.kind
  const act = useRef(() => {})
  useLayoutEffect(() => {
    act.current = () => {
      const narrowed = wasWide.current && !wide
      wasWide.current = wide
      if (wide || onCart) return
      if (narrowed && (kind === 'sending' || (onMenu && kind !== 'idle'))) {
        const from: FromState = { from: 'menu' }
        navigate(paths.cart, { state: from })
      } else sender.leave()
    }
  })
  useLayoutEffect(() => act.current(), [wide, onCart])
}

/** "ยังไม่ส่ง": the cart beside the pages (header.aside of the two shells). */
export function CartAside() {
  const { cart, paths, refreshCartPrice } = useOrder()
  const sender = useContext(SharedSendContext)
  const navigate = useNavigate()
  const location = useLocation()

  // As the cart page does when it opens.
  useEffect(() => {
    refreshCartPrice()
  }, [refreshCartPrice])

  if (!sender) return null
  return (
    <aside className="wo-cart" aria-labelledby="wo-cart-h">
      <h2 id="wo-cart-h" className="wo-cart-title">
        {T.unsentHeading}
      </h2>
      {cart.length === 0 ? (
        <p className="wo-cart-empty">{T.unsentEmpty}</p>
      ) : (
        <CartPanel
          sender={sender}
          onEdit={(line) => {
            // "Back" of the dish page leads to the menu, also from one dish to another.
            const onDish = location.pathname.startsWith(`${paths.menu}/item/`)
            const from: FromState = { from: 'menu' }
            navigate(paths.item(line.item_id, line.key), onDish ? { replace: true, state: location.state } : { state: from })
          }}
        />
      )}
    </aside>
  )
}

/** "ส่งแล้ว". On a narrow screen it is there only while one of its sheets is open. */
function OrderBill({ tableId, wide, sending }: { tableId: number; wide: boolean; sending: boolean }) {
  const { cart, updateCart } = useOrder()
  const [busy, setBusy] = useState(false)
  if (!wide && !busy) return null
  return (
    <div className="wb">
      <TableBill
        key={tableId}
        tableId={tableId}
        place="order"
        shown={wide}
        onBusy={setBusy}
        unsent={totalDishes(cart)}
        onForget={() => updateCart(() => [])}
        sending={sending}
      />
    </div>
  )
}
