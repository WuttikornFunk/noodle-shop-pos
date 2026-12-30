import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { SHOP_MASCOT } from '../brand'
import { dishTitle, pressName, takeawayLabel, wholeOrderTakeaway, type KitchenItem, type KitchenOrder } from './board'
import { createChime } from './chime'
import { formatClock, waitMinutes } from './clock'
import { kitchenScreen } from './connection'
import type { DoneOrder } from './done-list'
import { lateOrders } from './late'
import { buttonsFor, type AnyKitchenStatus, type StatusAction } from './status'
import { KITCHEN_TEXT as T } from './texts'
import { undoText } from './undo'
import { useKitchenBoard, type KitchenBoardState, type KitchenTab } from './use-kitchen-board'
import { useStatusPress, type StatusPress } from './use-status-press'
import { keepScreenOn } from './wake-lock'
import '../customer/fonts'
import './kitchen.css'

// The kitchen screen /kitchen (kitchen or manager, StaffPage checks).
// T6.1: the live board. T6.2: status buttons, the undo bar and the
// "เสร็จแล้ววันนี้" tab. No price anywhere on it.
// Design: docs/design/kitchen-ui.md.

type Props = {
  /** who is signed in, and sign out; null: they are in the menu around this screen (the manager) */
  account: { displayName: string | null; onSignOut: () => void; signingOut: boolean } | null
}

type Press = (order: { orderId: number; tableName: string }, current: AnyKitchenStatus, action: StatusAction) => void

export function KitchenScreen(props: Props) {
  const chime = useMemo(() => createChime(), [])
  const [started, setStarted] = useState(false)
  const [tab, setTab] = useState<KitchenTab>('board')
  const board = useKitchenBoard(
    started,
    useCallback(() => chime.play(), [chime]),
    tab,
  )
  const status = useStatusPress(board.reload, board.updatedAt)

  // Keep the screen on while the board runs.
  useEffect(() => {
    if (!started) return
    return keepScreenOn()
  }, [started])

  async function start() {
    await chime.unlock()
    setStarted(true)
  }

  if (!started) {
    return (
      <div className="kb">
        <KitchenHeader {...props} live={null} />
        <main className="kb-center">
          <button type="button" className="kb-start" onClick={() => void start()}>
            {T.start}
          </button>
          <p className="kb-hint">{T.startHint}</p>
        </main>
      </div>
    )
  }

  const screen = kitchenScreen(board.connection)
  const orders = board.connection.board?.orders ?? []
  const late = lateOrders(orders, board.now, board.offset)
  const live = screen.kind === 'board' ? !screen.stale : screen.kind === 'connecting' ? null : false

  return (
    <div className="kb" data-chimes={board.chimes}>
      <KitchenHeader {...props} live={live}>
        {screen.kind === 'board' && (
          <>
            <Tabs tab={tab} onTab={setTab} count={orders.length} />
            {late.length > 0 && <p className="kb-late">{T.lateCount(late.length)}</p>}
          </>
        )}
      </KitchenHeader>
      {screen.kind === 'board' && screen.stale && (
        <div className="kb-banner" role="alert">
          <p className="kb-banner-text">{T.dropped}</p>
          {board.updatedAt !== null && <p className="kb-banner-time">{T.lastUpdated(formatClock(board.updatedAt))}</p>}
        </div>
      )}
      {screen.kind === 'connecting' && (
        <main className="kb-center">
          <p className="kb-big kb-big--muted" role="status">
            {T.connecting}
          </p>
        </main>
      )}
      {screen.kind === 'cannotConnect' && <CannotConnect onRetry={board.reload} />}
      {screen.kind === 'board' && board.connection.board && tab === 'board' && (
        <main
          id="kb-panel-board"
          role="tabpanel"
          aria-labelledby="kb-tab-board"
          className={screen.stale ? 'kb-main kb-main--stale' : 'kb-main'}
          aria-busy={screen.stale}
        >
          <BoardCards
            orders={orders}
            late={late}
            board={board}
            status={status}
          />
        </main>
      )}
      {screen.kind === 'board' && tab === 'done' && (
        <main
          id="kb-panel-done"
          role="tabpanel"
          aria-labelledby="kb-tab-done"
          className={screen.stale ? 'kb-main kb-main--stale' : 'kb-main'}
        >
          {board.done === null ? (
            <p className="kb-big kb-big--muted kb-empty" role="status">
              {T.doneLoading}
            </p>
          ) : board.done.orders.length === 0 ? (
            <Empty text={T.doneEmpty} />
          ) : (
            <div className="kb-grid">
              {board.done.orders.map((o) => (
                <DoneCard key={o.orderId} order={o} busy={status.isBusy(o.orderId)} onPress={status.press} />
              ))}
            </div>
          )}
        </main>
      )}
      <Notices status={status} />
    </div>
  )
}

/** The shake of kitchen.css: 0.45s of waiting, then 0.7s twice. */
const SHAKE_MS = 1_900
const NONE: ReadonlySet<number> = new Set()

/**
 * The orders on the board. It is mounted when the board comes on screen: after
 * "เริ่มรับออเดอร์" and on coming back to the tab. Only the orders that are
 * late at that moment shake, once; one that becomes late while it is watched,
 * or a card that is drawn again, does not.
 */
function BoardCards({
  orders,
  late,
  board,
  status,
}: {
  orders: KitchenOrder[]
  late: readonly number[]
  board: KitchenBoardState
  status: StatusPress
}) {
  const [shaking, setShaking] = useState<ReadonlySet<number>>(() => new Set(late))
  useEffect(() => {
    const t = setTimeout(() => setShaking(NONE), SHAKE_MS)
    return () => clearTimeout(t)
  }, [])

  if (orders.length === 0) return <Empty text={T.empty} />
  return (
    <div className="kb-grid">
      {orders.map((o) => (
        <OrderCard
          key={o.orderId}
          order={o}
          minutes={waitMinutes(o.orderedAt, board.now, board.offset)}
          late={late.includes(o.orderId)}
          shaking={shaking.has(o.orderId)}
          flashing={board.flashing.has(o.orderId)}
          arrived={board.arrived.has(o.orderId)}
          busy={status.isBusy(o.orderId)}
          onPress={status.press}
        />
      ))}
    </div>
  )
}

function Empty({ text }: { text: string }) {
  return (
    <div className="kb-empty">
      <img src={SHOP_MASCOT} alt="" width={170} height={170} />
      <p className="kb-big">{text}</p>
    </div>
  )
}

function Tabs({ tab, onTab, count }: { tab: KitchenTab; onTab: (t: KitchenTab) => void; count: number }) {
  return (
    <div className="kb-tabs" role="tablist" data-tab={tab}>
      <span className="kb-slider" aria-hidden="true" />
      <button
        type="button"
        role="tab"
        id="kb-tab-board"
        aria-controls="kb-panel-board"
        aria-selected={tab === 'board'}
        className={tab === 'board' ? 'kb-tab kb-tab--on' : 'kb-tab'}
        onClick={() => onTab('board')}
      >
        {T.tabBoard(count)}
      </button>
      <button
        type="button"
        role="tab"
        id="kb-tab-done"
        aria-controls="kb-panel-done"
        aria-selected={tab === 'done'}
        className={tab === 'done' ? 'kb-tab kb-tab--on' : 'kb-tab'}
        onClick={() => onTab('done')}
      >
        {T.tabDone}
      </button>
    </div>
  )
}

/** The failure message and the "เสร็จ {โต๊ะ} · เลิกทำ" bar, fixed at the bottom. */
function Notices({ status }: { status: StatusPress }) {
  const { notice, undo } = status
  if (!notice && !undo) return null
  return (
    <div className="kb-notices">
      {notice && (
        <div className="kb-notice" role="alert">
          <p>{notice.text}</p>
          <button type="button" className="kb-notice-close" onClick={status.dismissNotice}>
            {T.dismiss}
          </button>
        </div>
      )}
      {undo && (
        <div className="kb-undo" role="status">
          <p>{undoText(undo)}</p>
          <button
            type="button"
            className="kb-undo-btn"
            disabled={status.isBusy(undo.orderId)}
            aria-busy={status.isBusy(undo.orderId)}
            onClick={() => status.press({ orderId: undo.orderId, tableName: undo.tableName }, 'done', 'reopen')}
          >
            {T.undo}
          </button>
        </div>
      )}
    </div>
  )
}

function KitchenHeader({ account, live, children }: Props & { live: boolean | null; children?: ReactNode }) {
  return (
    <header className="kb-header">
      <div className="kb-header-main">
        <Mascot />
        <h1 className="kb-title">{T.title}</h1>
        {live !== null && (
          <span className={live ? 'kb-live kb-live--on' : 'kb-live kb-live--off'}>
            <span className="kb-live-dot" aria-hidden="true" />
            {live ? T.live : T.offline}
          </span>
        )}
      </div>
      {children}
      {account && (
        <div className="kb-header-side">
          {account.displayName && <span className="kb-user">{account.displayName}</span>}
          <button type="button" className="kb-signout" onClick={account.onSignOut} disabled={account.signingOut}>
            {T.signOut}
          </button>
        </div>
      )}
    </header>
  )
}

function Mascot() {
  return <img className="kb-mascot" src={SHOP_MASCOT} alt="" width={64} height={64} />
}

/** Also used by StaffPage when the account itself cannot be loaded (no network). */
export function CannotConnect({ onRetry }: { onRetry: () => void }) {
  return (
    <main className="kb-center">
      <p className="kb-big" role="alert">
        {T.cannotConnect}
      </p>
      <p className="kb-hint">{T.cannotConnectHint}</p>
      <button type="button" className="kb-retry" onClick={onRetry}>
        {T.retry}
      </button>
    </main>
  )
}

/**
 * The kitchen page while the account cannot be loaded (e.g. opened without a
 * network): "ยังเชื่อมต่อไม่ได้", trying again by itself every few seconds
 * and when the phone is back online (nobody stands at a kitchen screen to
 * press a button). T7.1 (Q8): the waiter pages use it too, with their own
 * title.
 */
export function KitchenAccountOffline({ retry, title = T.title }: { retry: () => void; title?: string }) {
  const retryRef = useRef(retry)
  useEffect(() => {
    retryRef.current = retry
  }, [retry])
  useEffect(() => {
    const again = () => retryRef.current()
    const t = setInterval(again, 5_000)
    window.addEventListener('online', again)
    return () => {
      clearInterval(t)
      window.removeEventListener('online', again)
    }
  }, [])
  return (
    <div className="kb">
      <header className="kb-header">
        <div className="kb-header-main">
          <Mascot />
          <h1 className="kb-title">{title}</h1>
        </div>
      </header>
      <CannotConnect onRetry={retry} />
    </div>
  )
}

function OrderCard({
  order,
  minutes,
  late,
  shaking,
  flashing,
  arrived,
  busy,
  onPress,
}: {
  order: KitchenOrder
  minutes: number
  /** waited LONG_WAIT_MINUTES or more */
  late: boolean
  shaking: boolean
  flashing: boolean
  arrived: boolean
  /** a press of this card is on its way (or the board has not caught up) */
  busy: boolean
  onPress: Press
}) {
  const whole = wholeOrderTakeaway(order)
  const label = takeawayLabel(order)
  const classes = ['kb-card']
  if (late) classes.push('kb-card--late')
  if (shaking) classes.push('kb-card--shake')
  if (flashing) classes.push('kb-card--flash')
  if (arrived) classes.push('kb-card--new')
  return (
    <article className={classes.join(' ')} aria-label={order.tableName} data-order-id={order.orderId}>
      <header className="kb-card-head">
        <h2 className="kb-table">{order.tableName}</h2>
        <div className="kb-card-tags">
          {whole && <span className="kb-tag kb-tag--takeaway">{T.takeaway}</span>}
          <span className={`kb-status kb-status--${order.kitchenStatus}`}>
            {order.kitchenStatus === 'pending' ? T.pending : T.cooking}
          </span>
        </div>
      </header>
      {label && <p className="kb-label">{label}</p>}
      <p className="kb-time">
        <span>{T.orderedAt(formatClock(order.orderedAt))}</span>
        <strong className={late ? 'kb-wait kb-wait--long' : 'kb-wait'}>{T.waiting(minutes)}</strong>
      </p>
      <ul className="kb-items">
        {order.items.map((item, i) => (
          <Dish key={i} item={item} />
        ))}
      </ul>
      <div className="kb-actions">
        {buttonsFor(order.kitchenStatus).map((b) => (
          <button
            key={b.action}
            type="button"
            className={b.primary ? 'kb-btn kb-btn--primary' : 'kb-btn'}
            disabled={busy}
            aria-busy={busy}
            onClick={() => onPress({ orderId: order.orderId, tableName: pressName(order) }, order.kitchenStatus, b.action)}
          >
            {b.label}
          </button>
        ))}
      </div>
    </article>
  )
}

function DoneCard({ order, busy, onPress }: { order: DoneOrder; busy: boolean; onPress: Press }) {
  const label = takeawayLabel(order)
  return (
    <article className="kb-card kb-card--done" aria-label={order.tableName} data-order-id={order.orderId}>
      <header className="kb-card-head">
        <h2 className="kb-table kb-table--small">{order.tableName}</h2>
        <span className="kb-done-at">{T.doneAt(formatClock(order.doneAt))}</span>
      </header>
      {label && <p className="kb-label kb-label--small">{label}</p>}
      <ul className="kb-items kb-items--compact">
        {order.items.map((item, i) => (
          <Dish key={i} item={item} />
        ))}
      </ul>
      <div className="kb-actions">
        <button
          type="button"
          className="kb-btn"
          disabled={busy}
          aria-busy={busy}
          onClick={() => onPress({ orderId: order.orderId, tableName: pressName(order) }, 'done', 'reopen')}
        >
          {T.reopen}
        </button>
      </div>
    </article>
  )
}

function Dish({ item }: { item: KitchenItem }) {
  return (
    <li className={item.cancelled ? 'kb-item kb-item--cancelled' : 'kb-item'}>
      <span className="kb-qty">× {item.quantity}</span>
      <div className="kb-dish">
        <p className="kb-dish-line">
          <span className="kb-dish-name">{dishTitle(item)}</span>
          {item.cancelled && <span className="kb-tag kb-tag--cancelled">{T.cancelled}</span>}
          {item.dining === 'takeaway' && <span className="kb-tag kb-tag--takeaway">{T.takeaway}</span>}
        </p>
        {item.options.length > 0 && <p className="kb-options">{item.options.join(' · ')}</p>}
        {item.note && (
          <p className="kb-note">
            <span className="kb-note-label">{T.note}:</span> {item.note}
          </p>
        )}
      </div>
    </li>
  )
}
