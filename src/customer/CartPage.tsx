import { useContext, useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { CartPanel } from './CartPanel'
import { cameFrom, useOrder, type FromState } from './customer-context'
import { CustomerMenuScreen } from './CustomerMenuPage'
import { BackIcon } from './parts'
import { SharedSendContext } from './send-context'
import { useSendOrder, type SendView } from './use-send-order'

// T5.3b: /t/:token/cart. Design: docs/design/customer-ui.md ("ตะกร้า").
//
// The lines, the total and the send button are CartPanel.tsx, which is also
// the waiter's cart beside the menu on a wide screen.
// T7.2 (Q5ก): links and the header's right-hand side come from useOrder.

export function CartPage() {
  const { header } = useOrder()
  const shared = useContext(SharedSendContext)
  // The cart is beside the pages already: its address shows the menu.
  if (header.aside) return <CustomerMenuScreen />
  return shared ? <CartScreen sender={shared} /> : <CartWithSend />
}

function CartWithSend() {
  return <CartScreen sender={useSendOrder()} />
}

function CartScreen({ sender }: { sender: SendView }) {
  const { paths, header, session, cart, refreshCartPrice } = useOrder()
  const navigate = useNavigate()
  const location = useLocation()
  const fromMenu = cameFrom(location.state) === 'menu'

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [])

  // T2.4 part 3: the manager may have changed a price since the cart was priced.
  useEffect(() => {
    refreshCartPrice()
  }, [refreshCartPrice])

  const toMenu = () => {
    if (fromMenu) navigate(-1)
    else navigate(paths.menu, { replace: true })
  }

  return (
    <>
      <header className="cm-header">
        <div className="cm-header-inner cc-head">
          <button type="button" className="cc-back" onClick={toMenu} aria-label="กลับไปหน้าเมนู">
            <BackIcon />
          </button>
          <h1 className="cc-title">ตะกร้า</h1>
          {header.cartSeat(session.tableName)}
        </div>
      </header>

      {cart.length === 0 ? (
        <main className="cm-page cm-message">
          <p className="cm-message-text">ยังไม่มีอะไรในตะกร้า</p>
          <button type="button" className="cm-button" onClick={toMenu}>
            กลับไปเลือกเมนู
          </button>
        </main>
      ) : (
        <CartPanel
          sender={sender}
          onEdit={(line) => {
            const from: FromState = { from: 'cart' }
            navigate(paths.item(line.item_id, line.key), { state: from })
          }}
          onMore={toMenu}
        />
      )}
    </>
  )
}
