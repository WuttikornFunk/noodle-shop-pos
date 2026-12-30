import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useLocation, useMatch, useNavigate, useParams } from 'react-router'
import { useAuth } from '../auth/auth-context'
import { browserStorage, staffScope, type StorageScope } from '../customer/cart-storage'
import { parseTableId } from './order'
import { NotFound, TableHeader } from './parts'
import { TableBill } from './TableBill'
import { TablesList } from './TablesList'
import { useWide } from './use-wide'
import { WaiterBillPage } from './WaiterBillPage'
import { parseBillId } from './bill'
import { WAITER_TEXT as T } from './texts'
import { WaiterOrderShell } from './WaiterOrderShell'
import { WaiterTakeawayShell } from './WaiterTakeawayShell'
import { WaiterNav, type WaiterNavProps } from './WaiterWide'
import { LabelDialog } from './LabelDialog'
import { changeTakeawayLabel, clearTakeawayDraft, draftDishCount, readTakeawayLabel, TAKEAWAY_ORDER_PATH } from './takeaway'
import '../customer/fonts'
import './waiter.css'

// The waiter screen (waiter or manager, StaffPage checks). T7.1:
//   /waiter                  the cards of the tables with an open bill
//   /waiter/table/:tableId   one table: rounds, dishes, cancel with a reason
// From 1080px both are one screen of three parts (WaiterNav, TablesList,
// TableBill; section 16).
// T7.5: /waiter/bill/:billId (WaiterBillPage), the bill after taking money.
// T7.2: "โต๊ะว่าง" on /waiter, "สั่งเพิ่ม" / "สั่งอาหาร" on the table page,
// and /waiter/table/:tableId/order/... (WaiterOrderShell), the order pages.
// Data only through rpc (waiter_get_tables, waiter_get_table,
// staff_cancel_order_item, staff_cancel_order); never select on orders /
// order_items / bills (T4.4). Money is shown as the database sent it (D3).
// Design: docs/design/waiter-ui.md.

/** Picks the page from the URL: /waiter, /waiter/table/:tableId or its /order pages. */
export function WaiterScreen(props: WaiterNavProps) {
  const { tableId, billId } = useParams()
  const wide = useWide()
  const billPage = useMatch('/waiter/bill/:billId') !== null
  const ordering = useMatch({ path: '/waiter/table/:tableId/order', end: false }) !== null
  const takeaway = useMatch({ path: '/waiter/takeaway/order', end: false }) !== null
  const nav = wide ? <WaiterNav {...props} /> : null
  if (ordering) return <WaiterOrderShell tableId={parseTableId(tableId)} nav={nav} />
  if (takeaway) return <WaiterTakeawayShell nav={nav} />
  if (billPage) {
    const id = parseBillId(billId)
    return <WaiterBillPage key={id ?? 'bad'} billId={id} nav={nav} />
  }
  return <Tables {...props} wide={wide} tableId={tableId === undefined ? null : (parseTableId(tableId) ?? 'bad')} />
}

/**
 * /waiter and /waiter/table/:tableId. Narrow: the cards or the bill. Wide:
 * both. Each part has its own place among the children (null when it is not
 * shown), so none is made again when another comes or goes.
 */
function Tables({ wide, tableId, ...nav }: WaiterNavProps & { wide: boolean; tableId: number | 'bad' | null }) {
  const openButton = useRef<HTMLButtonElement | null>(null)
  const opener = useTakeawayOpener(openButton)
  return (
    <div className="wt" data-page={tableId === null ? 'waiter-tables' : 'waiter-table'} data-wide={wide || undefined}>
      {wide && <WaiterNav {...nav} />}
      {(wide || tableId === null) && (
        <TablesList
          // the manager has them in the bar at the bottom
          nav={wide || nav.links.length > 0 ? null : nav}
          greet={wide ? nav.displayName : undefined}
          selected={typeof tableId === 'number' ? tableId : null}
          openButton={openButton}
          onOpenTakeaway={opener.open}
        />
      )}
      {typeof tableId === 'number' && <TableBill key={tableId} tableId={tableId} place={wide ? 'beside' : 'page'} />}
      {tableId === 'bad' && (
        <div className="wt-panel">
          <TableHeader title={null} live={null} beside={wide} />
          <NotFound as={wide ? 'div' : 'main'} />
        </div>
      )}
      {tableId === null && wide && (
        <div className="wt-panel">
          <div className="wt-center">
            <p className="wt-big wt-big--muted">{T.chooseTable}</p>
          </div>
        </div>
      )}
      {opener.dialog}
    </div>
  )
}

/**
 * T7.3 (10.1-10.2): "+ เปิดห่อกลับ" opens the name dialog (also when the
 * takeaway order pages sent us back without a name: location.state
 * openTakeaway). "เลือกอาหาร ›" saves the name (a new name clears the
 * pending request id) and goes to the order pages; nothing is written to the
 * database and no slot is held. "ทิ้งร่างแล้วเริ่มใหม่" removes the draft.
 */
type OpenerState = { initial: string; draftDishes: number }

function openerState(scope: StorageScope | null): OpenerState | null {
  if (!scope) return null
  const storage = browserStorage()
  const now = Date.now()
  return { initial: readTakeawayLabel(storage, now, scope) ?? '', draftDishes: draftDishCount(storage, now, scope) }
}

function useTakeawayOpener(button: RefObject<HTMLButtonElement | null>) {
  const { userId } = useAuth()
  const scope = useMemo(() => (userId ? staffScope(userId) : null), [userId])
  const location = useLocation()
  const navigate = useNavigate()
  const askedByState = isOpenTakeawayState(location.state)
  // Sent back by the takeaway order pages without a name: open at once.
  const [state, setState] = useState<OpenerState | null>(() => (askedByState ? openerState(scope) : null))

  // Forget that request in history, so a reload does not open it again.
  useEffect(() => {
    if (askedByState) navigate(location.pathname, { replace: true, state: null })
  }, [askedByState, location.pathname, navigate])

  const open = useCallback(() => setState(openerState(scope)), [scope])

  const close = useCallback(() => {
    setState(null)
    button.current?.focus()
  }, [button])

  const dialog =
    state && scope ? (
      <LabelDialog
        initial={state.initial}
        draftDishes={state.draftDishes}
        confirmText={T.chooseFood}
        onConfirm={(label) => {
          changeTakeawayLabel(browserStorage(), label, Date.now(), scope)
          setState(null)
          navigate(TAKEAWAY_ORDER_PATH)
        }}
        onClose={close}
        onDiscard={() => {
          clearTakeawayDraft(browserStorage(), scope)
          setState((s) => (s ? { initial: '', draftDishes: 0 } : s))
        }}
      />
    ) : null

  return { open, dialog }
}

function isOpenTakeawayState(state: unknown): boolean {
  return typeof state === 'object' && state !== null && (state as { openTakeaway?: unknown }).openTakeaway === true
}
