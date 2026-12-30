import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, Navigate, Outlet, useOutletContext } from 'react-router'
import { useAuth } from '../auth/auth-context'
import { browserStorage, staffScope, type StorageScope } from '../customer/cart-storage'
import { useOrder, type OrderHeader, type OrderSender, type SendUi } from '../customer/customer-context'
import { loadMenuData, type CustomerSession } from '../customer/load-menu'
import { OrderProvider } from '../customer/OrderProvider'
import type { SendView } from '../customer/use-send-order'
import { supabase } from '../lib/supabase'
import { LabelDialog } from './LabelDialog'
import { dishCount, tablePath } from './order'
import { CartAside, OrderLayout } from './OrderLayout'
import { CannotConnect, Loading } from './parts'
import {
  afterTakeawayBanner,
  changeTakeawayLabel,
  clearTakeawayLabel,
  readTakeawayLabel,
  TAKEAWAY_DRAFT_TABLE,
  takeawayPaths,
  takeawaySendMessage,
} from './takeaway'
import { sendTakeawayOpen, type TakeawayOpened } from './takeaway-send'
import { WAITER_TEXT as T } from './texts'
import '../customer/customer.css'

// T7.3 part 2: the order pages of a NEW takeaway (design: docs/design/waiter-ui.md
// 10.3-10.5, 10.10).
//   /waiter/takeaway/order              menu
//   /waiter/takeaway/order/item/:itemId choose options
//   /waiter/takeaway/order/cart         cart + "ส่งเข้าครัว"
//   /waiter/takeaway/order/sent         (no page) -> the chosen slot's table page
// The name was typed in the dialog on /waiter and saved in this user's
// localStorage (takeaway-label); without one, back to /waiter with the
// dialog open. The pages are the customer's through OrderProvider: the cart
// and its request id are kept under the draft table id 0 (localStorage keys
// only: 0 is never sent and never in a URL), each new dish starts as
// "ห่อกลับ" (Q9ข), and the sender is waiter_open_takeaway (name, lines,
// request id). The answer (slot id, slot name, saved name) is kept by
// order_id for the "sent" route. Data: rpc only; no select on any table.

type TakeawayOutlet = { opened: (orderId: number) => TakeawayOpened | null }

const RETRY_MS = 5_000

type Menu = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; session: Omit<CustomerSession, 'tableName'> }

/** nav: the left part of the wide screen; null = narrow (section 16). */
export function WaiterTakeawayShell({ nav }: { nav: ReactNode }) {
  const { userId } = useAuth()
  const scope = useMemo(() => (userId ? staffScope(userId) : null), [userId])
  if (scope === null) {
    // No user id yet (or none): nothing can be read or saved.
    return (
      <div className="wt" data-page="waiter-takeaway" data-wide={nav ? true : undefined}>
        {nav}
        <div className="wt-rest">
          <BackHeader />
          <Loading />
        </div>
      </div>
    )
  }
  return <WithScope key={userId} scope={scope} nav={nav} />
}

function BackHeader() {
  return (
    <header className="wt-header wt-header--table">
      <Link className="wt-back" to="/waiter">
        {T.back}
      </Link>
    </header>
  )
}

function WithScope({ scope, nav }: { scope: StorageScope; nav: ReactNode }) {
  const [label, setLabel] = useState<string | null>(() => readTakeawayLabel(browserStorage(), Date.now(), scope))
  const [menu, setMenu] = useState<Menu>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    void loadMenuData(supabase).then((m) => {
      if (cancelled) return
      setMenu(
        m.kind === 'ready'
          ? { kind: 'ready', session: { tableId: TAKEAWAY_DRAFT_TABLE, sections: m.menu.sections, dishes: m.menu.dishes } }
          : { kind: 'failed' },
      )
    })
    return () => {
      cancelled = true
    }
  }, [attempt])

  const retry = useCallback(() => {
    setMenu({ kind: 'loading' })
    setAttempt((n) => n + 1)
  }, [])

  // "ยังเชื่อมต่อไม่ได้" tries again every 5 s and when back online (section 5).
  const failed = menu.kind === 'failed'
  useEffect(() => {
    if (!failed) return
    const t = setInterval(retry, RETRY_MS)
    window.addEventListener('online', retry)
    return () => {
      clearInterval(t)
      window.removeEventListener('online', retry)
    }
  }, [failed, retry])

  if (label === null) {
    return (
      <div className="wt" data-page="waiter-takeaway">
        <Navigate to="/waiter" replace state={{ openTakeaway: true }} />
      </div>
    )
  }
  if (menu.kind === 'ready') {
    return <Ready scope={scope} label={label} setLabel={setLabel} base={menu.session} nav={nav} />
  }
  return (
    <div className="wt" data-page="waiter-takeaway" data-wide={nav ? true : undefined}>
      {nav}
      <div className="wt-rest">
        <BackHeader />
        {menu.kind === 'loading' && <Loading />}
        {failed && <CannotConnect onRetry={retry} />}
      </div>
    </div>
  )
}

function Ready({
  scope,
  label,
  setLabel,
  base,
  nav,
}: {
  scope: StorageScope
  label: string
  setLabel: (label: string) => void
  base: Omit<CustomerSession, 'tableName'>
  nav: ReactNode
}) {
  const wide = nav !== null
  const [editing, setEditing] = useState(false)
  const labelRef = useRef(label)
  useEffect(() => {
    labelRef.current = label
  }, [label])
  const opened = useRef(new Map<number, TakeawayOpened>())

  const session = useMemo<CustomerSession>(() => ({ ...base, tableName: label }), [base, label])
  const paths = useMemo(() => takeawayPaths(), [])

  const sender = useCallback<OrderSender>(
    async ({ lines, requestId }) => {
      const outcome = await sendTakeawayOpen(supabase, { label: labelRef.current, lines, requestId })
      if (outcome.kind === 'sent') {
        opened.current.set(outcome.order.orderId, outcome.order)
        // 10.10 ข้อ 2: the name goes with the cart and the request id (useSendOrder removes those two).
        clearTakeawayLabel(browserStorage(), scope)
      }
      return outcome
    },
    [scope],
  )

  const header = useMemo<OrderHeader>(
    () => ({
      menu: () => (
        <header className="cm-header wo-header">
          <div className="cm-header-inner wo-header-inner">
            <Link className="wo-back" to="/waiter">
              {T.back}
            </Link>
            <p className="wo-title">{T.takeawayNewTitle(label)}</p>
            <button type="button" className="wo-edit-label" onClick={() => setEditing(true)}>
              {T.editLabel}
            </button>
          </div>
        </header>
      ),
      cartSeat: () => (
        <p className="cm-seat wo-seat">
          <span className="cm-seat-name">{label}</span>
        </p>
      ),
      aside: wide ? <CartAside /> : undefined,
    }),
    [label, wide],
  )

  const sendUi = useMemo<SendUi>(
    () => ({
      send: T.sendToKitchen,
      sending: T.sendingOrder,
      resend: T.resend,
      hint: T.cartHint,
      message: (view) => <TakeawaySendMessage view={view} onEditLabel={() => setEditing(true)} />,
    }),
    [],
  )

  const outlet: TakeawayOutlet = useMemo(() => ({ opened: (id: number) => opened.current.get(id) ?? null }), [])

  return (
    <div className="cm" data-page="waiter-takeaway" data-wide={wide || undefined}>
      <OrderProvider
        session={session}
        paths={paths}
        sender={sender}
        header={header}
        storageScope={scope}
        sendUi={sendUi}
        defaultDining="takeaway"
      >
        <OrderLayout wide={wide} nav={nav} tableId={null}>
          <Outlet context={outlet} />
        </OrderLayout>
      </OrderProvider>
      {editing && (
        <LabelDialog
          initial={label}
          draftDishes={0}
          confirmText={T.chooseFood}
          onConfirm={(next) => {
            changeTakeawayLabel(browserStorage(), next, Date.now(), scope)
            setLabel(next)
            setEditing(false)
          }}
          onClose={() => setEditing(false)}
          onDiscard={null}
        />
      )}
    </div>
  )
}

function TakeawaySendMessage({ view, onEditLabel }: { view: SendView; onEditLabel: () => void }) {
  const m = takeawaySendMessage(view.phase)
  if (!m) return null
  return (
    <div
      className={view.phase.kind === 'unsure' ? 'cc-send-msg wo-send-msg wo-send-msg--unsure' : 'cc-alert cc-send-msg wo-send-msg'}
      role="alert"
    >
      <p>
        <strong>{m.title}</strong>
        {m.text && <> {m.text}</>}
      </p>
      {m.backToTables && (
        <Link className="wo-send-link" to="/waiter">
          {T.backToTables}
        </Link>
      )}
      {m.editLabel && (
        <button type="button" className="wo-send-link wo-send-edit" onClick={onEditLabel}>
          {T.editLabel}
        </button>
      )}
    </div>
  )
}

/**
 * /waiter/takeaway/order/sent: no page. The takeaway was just opened
 * (useSendOrder replaced the cart with this path); go on to the chosen
 * slot's table page, replacing again, with the bar of 10.5. Opened any
 * other way: /waiter.
 */
export function TakeawaySent() {
  const { sent } = useOrder()
  const { opened } = useOutletContext<TakeawayOutlet>()
  const o = sent && sent.orderId !== undefined ? opened(sent.orderId) : null
  if (!sent || !o) return <Navigate to="/waiter" replace />
  const waiterSent = afterTakeawayBanner({
    orderId: o.orderId,
    tableName: o.tableName,
    label: o.customerLabel,
    dishes: dishCount(sent.rows),
    orderTotal: sent.orderTotal,
    shownTotal: sent.shownTotal,
  })
  return <Navigate to={tablePath(o.tableId)} replace state={{ waiterSent }} />
}
