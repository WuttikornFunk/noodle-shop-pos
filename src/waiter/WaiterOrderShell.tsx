import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Dining } from '../customer/cart'
import { Link, Navigate, Outlet, useOutletContext } from 'react-router'
import { useAuth } from '../auth/auth-context'
import { staffScope, type StorageScope } from '../customer/cart-storage'
import { useOrder, type OrderHeader, type OrderSender, type SendUi } from '../customer/customer-context'
import { loadMenuData, type CustomerSession } from '../customer/load-menu'
import { OrderProvider } from '../customer/OrderProvider'
import type { SendView } from '../customer/use-send-order'
import { supabase } from '../lib/supabase'
import {
  afterSendBanner,
  dishCount,
  tablePath,
  waiterOrderPaths,
  waiterSendMessage,
  type AfterSend,
} from './order'
import { CartAside, OrderLayout } from './OrderLayout'
import { CannotConnect, Loading, NotFound } from './parts'
import { sendWaiterOrder } from './send-order'
import { parseTable } from './table'
import { WAITER_TEXT as T } from './texts'
import { rpcData } from './use-waiter-data'
import '../customer/customer.css'

// T7.2: the waiter orders for a table (design: docs/design/waiter-ui.md 9).
//   /waiter/table/:tableId/order              menu
//   /waiter/table/:tableId/order/item/:itemId choose options (?edit=<line key>)
//   /waiter/table/:tableId/order/cart         cart + "ส่งเข้าครัว"
//   /waiter/table/:tableId/order/sent         (no page) -> the table page with the bars
// The pages are the customer's (CustomerMenuScreen, DishPage, CartPage)
// through OrderProvider / useOrder (Q5ก): the cart, price_cart and the send
// guard are theirs, not written again here. This shell loads ONCE per
// visit: waiter_get_table (name, table_not_found, an open bill?) and the
// menu (loadMenuData, no token), then gives OrderProvider the waiter's
// paths, sender (waiter_place_order), header, send texts and localStorage
// scope (per user + table, Q6ก). No select on orders / order_items / bills.
// On a wide screen (nav given) OrderLayout puts the cart and the table's bill
// beside the pages (section 16.3).

type View =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'notFound' }
  | { kind: 'ready'; session: CustomerSession; hadOpenBill: boolean; defaultDining: Dining | undefined }

/** What the "sent" route needs from the shell. */
type OrderOutlet = { tableId: number; hadOpenBill: boolean }

const RETRY_MS = 5_000

async function loadOrderPage(tableId: number): Promise<View> {
  const table = rpcData('waiter_get_table', { p_table_id: tableId }).then(
    (data) => ({ ok: true as const, doc: parseTable(data, tableId) }),
    (e: { code?: string; message?: string }) => ({
      ok: false as const,
      notFound: e?.code === 'P0001' && e?.message === 'table_not_found',
    }),
  )
  const [t, menu] = await Promise.all([table, loadMenuData(supabase)])
  if (!t.ok) return t.notFound ? { kind: 'notFound' } : { kind: 'failed' }
  if (!t.doc || menu.kind !== 'ready') return { kind: 'failed' }
  // T7.3: "สั่งเพิ่ม" of a takeaway slot shows the customer's name and starts
  // each new dish as "ห่อกลับ" (Q9ข); dine-in tables are unchanged.
  const label = t.doc.bill?.customerLabel ?? null
  const tableName = label ? T.slotTitle(t.doc.table.name, label) : t.doc.table.name
  return {
    kind: 'ready',
    session: { tableId, tableName, sections: menu.menu.sections, dishes: menu.menu.dishes },
    hadOpenBill: t.doc.bill !== null,
    defaultDining: t.doc.table.kind === 'takeaway' ? 'takeaway' : undefined,
  }
}

function LoadHeader({ tableId }: { tableId: number }) {
  return (
    <header className="wt-header wt-header--table">
      <Link className="wt-back" to={tablePath(tableId)}>
        ‹ {T.goBack}
      </Link>
    </header>
  )
}

/** nav: the left part of the wide screen; null = narrow. */
export function WaiterOrderShell({ tableId, nav }: { tableId: number | null; nav: ReactNode }) {
  if (tableId === null) {
    return (
      <div className="wt" data-page="waiter-order" data-wide={nav ? true : undefined}>
        {nav}
        <div className="wt-rest">
          <header className="wt-header wt-header--table">
            <Link className="wt-back" to="/waiter">
              {T.back}
            </Link>
          </header>
          <NotFound />
        </div>
      </div>
    )
  }
  return <Loader key={tableId} tableId={tableId} nav={nav} />
}

function Loader({ tableId, nav }: { tableId: number; nav: ReactNode }) {
  const { userId } = useAuth()
  const scope = useMemo(() => (userId ? staffScope(userId) : null), [userId])
  const [view, setView] = useState<View>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    void loadOrderPage(tableId).then((v) => {
      if (!cancelled) setView(v)
    })
    return () => {
      cancelled = true
    }
  }, [tableId, attempt])

  const retry = useCallback(() => {
    setView({ kind: 'loading' })
    setAttempt((n) => n + 1)
  }, [])

  // Section 5: "ยังเชื่อมต่อไม่ได้" tries again by itself every 5 s and when back online.
  const failed = view.kind === 'failed' || (view.kind === 'ready' && scope === null)
  useEffect(() => {
    if (!failed) return
    const t = setInterval(retry, RETRY_MS)
    window.addEventListener('online', retry)
    return () => {
      clearInterval(t)
      window.removeEventListener('online', retry)
    }
  }, [failed, retry])

  if (view.kind === 'ready' && scope !== null) {
    return (
      <Ready
        tableId={tableId}
        session={view.session}
        hadOpenBill={view.hadOpenBill}
        defaultDining={view.defaultDining}
        scope={scope}
        nav={nav}
      />
    )
  }
  return (
    <div className="wt" data-page="waiter-order" data-wide={nav ? true : undefined}>
      {nav}
      <div className="wt-rest">
        <LoadHeader tableId={tableId} />
        {view.kind === 'loading' && <Loading />}
        {failed && <CannotConnect onRetry={retry} />}
        {view.kind === 'notFound' && <NotFound />}
      </div>
    </div>
  )
}

function WaiterSendMessage({ view }: { view: SendView }) {
  const m = waiterSendMessage(view.phase)
  if (!m) return null
  return (
    // Unsure is the orange bar of 9.5 (the order may be in the kitchen); the rest are the cart's red bar.
    <div className={view.phase.kind === 'unsure' ? 'cc-send-msg wo-send-msg wo-send-msg--unsure' : 'cc-alert cc-send-msg wo-send-msg'} role="alert">
      <p>
        <strong>{m.title}</strong>
        {m.text && <> {m.text}</>}
      </p>
      {m.backToTables && (
        <Link className="wo-send-link" to="/waiter">
          {T.backToTables}
        </Link>
      )}
    </div>
  )
}

const WAITER_SEND_UI: SendUi = {
  send: T.sendToKitchen,
  sending: T.sendingOrder,
  resend: T.resend,
  hint: T.cartHint,
  message: (view) => <WaiterSendMessage view={view} />,
}

function Ready({
  tableId,
  session,
  hadOpenBill,
  defaultDining,
  scope,
  nav,
}: {
  tableId: number
  session: CustomerSession
  hadOpenBill: boolean
  defaultDining: Dining | undefined
  scope: StorageScope
  nav: ReactNode
}) {
  const paths = useMemo(() => waiterOrderPaths(tableId), [tableId])
  const wide = nav !== null
  const sender = useCallback<OrderSender>(
    ({ lines, requestId }) => sendWaiterOrder(supabase, { tableId, lines, requestId }),
    [tableId],
  )
  const header = useMemo<OrderHeader>(
    () => ({
      menu: (name) => (
        <header className="cm-header wo-header">
          <div className="cm-header-inner wo-header-inner">
            <Link className="wo-back" to={tablePath(tableId)}>
              {T.orderBack(name)}
            </Link>
            <p className="wo-title">{T.orderTitle(name)}</p>
          </div>
        </header>
      ),
      cartSeat: (name) => (
        <p className="cm-seat wo-seat">
          <span className="cm-seat-name">{name}</span>
        </p>
      ),
      aside: wide ? <CartAside /> : undefined,
    }),
    [tableId, wide],
  )
  const outlet: OrderOutlet = useMemo(() => ({ tableId, hadOpenBill }), [tableId, hadOpenBill])

  return (
    <div className="cm" data-page="waiter-order" data-wide={wide || undefined}>
      <OrderProvider
        session={session}
        paths={paths}
        sender={sender}
        header={header}
        storageScope={scope}
        sendUi={WAITER_SEND_UI}
        {...(defaultDining ? { defaultDining } : {})}
      >
        <OrderLayout wide={wide} nav={nav} tableId={tableId}>
          <Outlet context={outlet} />
        </OrderLayout>
      </OrderProvider>
    </div>
  )
}

/**
 * /order/sent: no page. The cart was just sent (useSendOrder replaced the
 * cart with this path); go on to the table page, replacing again, with the
 * bars of 9.5 in location.state. Opened any other way: just the table page.
 */
export function WaiterSent() {
  const { sent } = useOrder()
  const { tableId, hadOpenBill } = useOutletContext<OrderOutlet>()
  if (!sent || sent.orderId === undefined) return <Navigate to={tablePath(tableId)} replace />
  const waiterSent: AfterSend = afterSendBanner({
    orderId: sent.orderId,
    dishes: dishCount(sent.rows),
    billOpened: sent.billOpened === true,
    hadOpenBill,
    orderTotal: sent.orderTotal,
    shownTotal: sent.shownTotal,
  })
  return <Navigate to={tablePath(tableId)} replace state={{ waiterSent }} />
}
