import { useCallback, useEffect, useMemo, useState } from 'react'
import { Outlet, useLocation, useParams } from 'react-router'
import { DemoAbout, DemoFirstDishNotice } from '../demo/DemoNotices'
import { supabase } from '../lib/supabase'
import { CUSTOMER_SCOPE } from './cart-storage'
import { customerPaths, CustomerTokenContext, type OrderHeader, type OrderSender } from './customer-context'
import { MenuSkeleton } from './CustomerMenuPage'
import { FreeBanner } from './FreeBanner'
import { loadCustomerSession, SCREEN_TEXT, type CustomerSession, type SessionResult } from './load-menu'
import { OrderProvider } from './OrderProvider'
import { Header, Message, SeatBox } from './parts'
import { sendOrder } from './send-order'
import './fonts'
import './customer.css'

// T5.3b: the layout route of every customer page:
//   /t/:token              menu (T5.2)
//   /t/:token/item/:id     choose options (?edit=<line key> edits a cart line)
//   /t/:token/cart         cart
//   /t/:token/sent         "ส่งออเดอร์แล้ว" (T5.4b)
// The token is resolved and the menu loaded ONCE here, not again on every
// page change; the "QR นี้ใช้ไม่ได้" and "try again" screens are T5.2's.
// The cart, its price and the toast live in OrderProvider (shared with the
// waiter's order pages, T7.2 Q5ก); this shell gives it the customer's paths
// (/t/:token/...), sender (customer_place_order), header and localStorage
// keys. Public: no login, the staff session is never read (AppRoutes.tsx).
//
// The token never appears on screen or in the console.

type View = { kind: 'loading' } | SessionResult

export function CustomerShell() {
  const { token } = useParams()
  const [view, setView] = useState<View>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    void loadCustomerSession(supabase, token).then((result) => {
      if (!cancelled) setView(result)
    })
    return () => {
      cancelled = true
    }
  }, [token, attempt])

  const retry = () => {
    setView({ kind: 'loading' })
    setAttempt((n) => n + 1)
  }

  return (
    <div className="cm">
      {view.kind === 'loading' && <LoadingScreen />}
      {view.kind === 'invalid' && <Message text={SCREEN_TEXT.invalid} />}
      {view.kind === 'failed' && <Message text={SCREEN_TEXT.failed} onRetry={retry} />}
      {view.kind === 'ready' && token !== undefined && <Ready token={token} session={view.session} />}
    </div>
  )
}

function LoadingScreen() {
  const { pathname } = useLocation()
  if (/\/t\/[^/]+\/?$/.test(pathname)) return <MenuSkeleton />
  return (
    <>
      <Header tableName={null} />
      <main className="cm-page cm-message" aria-busy="true">
        <p className="cm-message-text" role="status">
          กำลังโหลด…
        </p>
      </main>
    </>
  )
}

// The customer's header pieces (module constant: same identity every render).
const CUSTOMER_HEADER: OrderHeader = {
  menu: (tableName) => <Header tableName={tableName} action={<DemoAbout />} />,
  cartSeat: (tableName) => <SeatBox tableName={tableName} />,
  welcome: <FreeBanner />,
}

function Ready({ token, session }: { token: string; session: CustomerSession }) {
  const paths = useMemo(() => customerPaths(token), [token])
  const sender = useCallback<OrderSender>(
    ({ lines, requestId }) => sendOrder(supabase, { token, lines, requestId }),
    [token],
  )
  return (
    <OrderProvider session={session} paths={paths} sender={sender} header={CUSTOMER_HEADER} storageScope={CUSTOMER_SCOPE}>
      <CustomerTokenContext.Provider value={token}>
        <Outlet />
      </CustomerTokenContext.Provider>
      <DemoFirstDishNotice />
    </OrderProvider>
  )
}
