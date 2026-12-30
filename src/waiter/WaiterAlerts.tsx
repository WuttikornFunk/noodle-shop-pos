// T6.3: the layout route around every /waiter page (AppRoutes.tsx): the
// new-order watcher, the bars above the page (sound: SoundBar.tsx), the tab
// title, and the tables the card page highlights. No Web Push and no
// Notification permission (D4).

import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router'
import { canAccess } from '../auth/access'
import { useAuth } from '../auth/auth-context'
import { alertDevice } from './alert-device'
import { alertText, tabTitle, type NewOrder } from './new-orders'
import { NewOrderTablesContext, ReportShownTableContext } from './new-orders-context'
import { tablePath } from './order'
import { SoundBar } from './SoundBar'
import { WAITER_TEXT as T } from './texts'
import { useNewOrders } from './use-new-orders'
import './waiter.css'

export function WaiterAlertsLayout() {
  const { state, userId } = useAuth()
  const watching = state.kind === 'signedIn' && canAccess(state.role, 'waiter') ? (userId ?? null) : null
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const { unread, acknowledge, show } = useNewOrders(watching, pathname)
  const tables = useMemo(() => new Set(unread.map((o) => o.tableId)), [unread])

  // The screen lock is held only while the waiter pages are open.
  useEffect(() => (watching ? alertDevice.attach(watching) : undefined), [watching])

  const count = unread.length
  useEffect(() => {
    if (count === 0) return
    const before = document.title
    document.title = tabTitle(count)
    return () => {
      document.title = before
    }
  }, [count])

  return (
    <NewOrderTablesContext.Provider value={tables}>
      <ReportShownTableContext.Provider value={show}>
        {watching && <SoundBar />}
        {watching && (
          <AlertBar
            orders={unread}
            // The table that has waited longest; opening it acknowledges it.
            onView={() => navigate(tablePath(unread[0].tableId))}
            onAcknowledge={() => acknowledge(unread)}
          />
        )}
        <Outlet />
      </ReportShownTableContext.Provider>
    </NewOrderTablesContext.Provider>
  )
}

/**
 * In the page's flow and stuck to the top, so it covers nothing at the bottom
 * and is under the sheets. Its height is published as --wa-h, which moves the
 * pages' own sticky bars below it (waiter.css).
 */
function AlertBar({
  orders,
  onView,
  onAcknowledge,
}: {
  orders: NewOrder[]
  onView: () => void
  onAcknowledge: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const shown = orders.length > 0

  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !shown) return
    const root = document.documentElement
    const publish = () => root.style.setProperty('--wa-h', `${el.offsetHeight}px`)
    publish()
    const observer = new ResizeObserver(publish)
    observer.observe(el)
    return () => {
      observer.disconnect()
      root.style.removeProperty('--wa-h')
    }
  }, [shown])

  // The live region is there before its content, so a screen reader hears it.
  return (
    <div ref={ref} className="wa" role="status">
      {shown && (
        <div className="wa-bar">
          <p className="wa-text">{alertText(orders)}</p>
          <div className="wa-actions">
            <button type="button" className="wa-btn wa-btn--primary" onClick={onView}>
              {T.viewNewOrder}
            </button>
            <button type="button" className="wa-btn" onClick={onAcknowledge}>
              {T.acknowledge}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
