import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { useAuth } from '../auth/auth-context'
import { totalDishes } from '../customer/cart'
import { browserStorage, clearSavedCart, readSavedCart, staffScope } from '../customer/cart-storage'
import { clearPending, readPending } from '../customer/pending-request'
import { formatClock } from '../kitchen/clock'
import { NOTE_MAX, formatCancelReason, noteLabel, REASON_CHOICES } from './cancel-reason'
import { parseTable, voidedBox, type TableBillDetail, type TableDoc } from './table'
import { orderPath, parseAfterSend, waiterOrderPaths, type AfterSend } from './order'
import { CannotConnect, Dropped, LiveBadge, Loading, NotFound, TableHeader } from './parts'
import { liveOf, useRetryWhileCannotConnect } from './live'
import { Round } from './rounds'
import { billPath } from './bill'
import { CashSheet } from './CashSheet'
import { MethodSheet, TransferLoader, UnsentSheet } from './PaySheets'
import { useCash } from './use-cash'
import { WAITER_TEXT as T } from './texts'
import { useCancel, type DialogState, type Toast } from './use-cancel'
import { rpcData, useWaiterData, type Fetched } from './use-waiter-data'
import { shownTable } from './new-orders'
import { useReportShownTable } from './new-orders-context'

// One table's bill: its rounds, the cancel sheet and taking money. It is
//   the page  /waiter/table/:tableId (place "page", narrow)
//   the right part of that page on a wide screen (place "beside")
//   "ส่งแล้ว" beside the menu, wide only (place "order", section 16.3)
// The state (the open sheet, what is typed, a payment on its way) lives here
// and the sheets are beside the panel, not in it: hiding the panel or changing
// its place does not touch them. Use key={tableId}: another table starts
// empty, and a late answer about the table before has nowhere to go.

function ToastBar({ toast, onClose }: { toast: Toast | null; onClose: () => void }) {
  if (!toast) return null
  return (
    <div className="wt-toasts">
      <div className={toast.tone === 'ok' ? 'wt-toast' : 'wt-toast wt-toast--warn'} role="status">
        <p>{toast.text}</p>
        <button type="button" className="wt-toast-close" onClick={onClose}>
          {T.close}
        </button>
      </div>
    </div>
  )
}

export type BillPlace = 'page' | 'beside' | 'order'

type TableBillProps = {
  tableId: number
  place: BillPlace
  /** false: only the sheets are on screen (the screen got narrow beside the menu) */
  shown?: boolean
  /** a sheet or its last message is open: keep this mounted */
  onBusy?: (busy: boolean) => void
  /** dishes in the cart on this screen that are not sent yet; omitted = no cart on screen, look at the saved one */
  unsent?: number
  /** the bill is paid: empty the cart on this screen too */
  onForget?: () => void
  /** the cart is being sent now: the total is about to change */
  sending?: boolean
}

export function TableBill({ tableId, place, shown = true, onBusy, unsent, onForget, sending = false }: TableBillProps) {
  const fetchTable = useCallback(async (): Promise<Fetched<TableDoc>> => {
    try {
      const doc = parseTable(await rpcData('waiter_get_table', { p_table_id: tableId }), tableId)
      return doc ? { ok: true, data: doc, notFound: false } : { ok: false }
    } catch (e) {
      const err = e as { code?: string; message?: string }
      if (err.code === 'P0001' && err.message === 'table_not_found') return { ok: true, data: null, notFound: true }
      return { ok: false }
    }
  }, [tableId])
  const live = useWaiterData('waiter-table', String(tableId), fetchTable)
  useRetryWhileCannotConnect(live.screen, live.reload)
  const cancel = useCancel({ reload: live.reload, onLoad: live.onLoad })
  const stale = live.screen.kind === 'board' && live.screen.stale
  const doc = live.data
  const navigate = useNavigate()
  // 16.4: this user's cart of this table on this device. Once the bill is known
  // to be paid it goes, with its request id: the next customers start empty.
  const { userId } = useAuth()
  const scope = useMemo(() => (userId ? staffScope(userId) : null), [userId])
  const forgetCart = useCallback(() => {
    onForget?.()
    if (!scope) return
    clearSavedCart(browserStorage(), tableId, scope)
    clearPending(browserStorage(), tableId, scope)
  }, [onForget, scope, tableId])
  function leftInCart(): { pieces: number; maybeSent: boolean } {
    if (!scope) return { pieces: unsent ?? 0, maybeSent: false }
    const now = Date.now()
    return {
      pieces: unsent ?? totalDishes(readSavedCart(browserStorage(), tableId, now, scope)),
      maybeSent: readPending(browserStorage(), tableId, now, scope) !== null,
    }
  }
  const onPaid = useCallback(
    (billId: number, arrived: 'paid' | 'checked') => {
      forgetCart()
      navigate(billPath(billId), { replace: true, state: { arrived } })
    },
    [forgetCart, navigate],
  )
  const cash = useCash({ onPaid, reload: live.reload })
  const offline = stale || live.screen.kind !== 'board'
  // T6.3 (Q4 ก): what the table page shows acknowledges its new orders. Beside
  // the menu it does not (owner, 29 Dec 2026): the waiter is reading the menu.
  const reportShown = useReportShownTable()
  const shownIds =
    place === 'order' ? undefined : shownTable(tableId, live.screen, live.notFound, doc?.bill ?? null)?.orderIds.join(',')
  useEffect(() => {
    if (shownIds === undefined) return
    reportShown({ tableId, orderIds: shownIds.split(',').filter(Boolean).map(Number) })
    return () => reportShown(null)
  }, [tableId, shownIds, reportShown])
  // T7.6 (13.4): "เก็บเงิน" -> the method step -> the cash sheet or the
  // transfer sheet (loaded on demand). The pay button gets the focus back.
  const [chosenPay, setPay] = useState<{ step: 'unsent' | 'method' | 'transfer'; billId: number; title: string } | null>(null)
  // What the warning says: the cart as it was when "เก็บเงิน" was pressed.
  const [left, setLeft] = useState({ pieces: 0, maybeSent: false })
  const payOpener = useRef<HTMLElement | null>(null)
  // After a reload asked by the transfer loader ("ลองใหม่" when its code could
  // not load): reopen the transfer sheet on this table's open bill. History
  // keeps only the word 'transfer' (no number), and forgets it at once.
  const location = useLocation()
  const [reopenTransfer, setReopenTransfer] = useState(() => isReopenTransferState(location.state))
  // Forget the request the page was loaded with (once), so a later reload
  // does not reopen the sheet. Not the request made just before reloading.
  const askedOnLoad = useRef(reopenTransfer)
  useEffect(() => {
    if (!askedOnLoad.current) return
    askedOnLoad.current = false
    navigate(location.pathname, { replace: true, state: null })
  }, [location.pathname, navigate])
  const pay =
    chosenPay ??
    (reopenTransfer && doc?.bill && !offline
      ? { step: 'transfer' as const, billId: doc.bill.billId, title: tableTitle(doc) }
      : null)
  const closePay = useCallback(() => {
    setPay(null)
    setReopenTransfer(false)
    const opener = payOpener.current
    setTimeout(() => {
      if (opener && opener.isConnected) opener.focus()
    }, 0)
  }, [])
  function payByCash() {
    if (!pay) return
    setPay(null)
    setReopenTransfer(false)
    cash.open(pay.billId, pay.title, payOpener.current)
  }
  const reloadForTransfer = useCallback(() => {
    navigate(location.pathname, { replace: true, state: REOPEN_TRANSFER })
    setTimeout(() => window.location.reload(), 0)
  }, [location.pathname, navigate])
  const { sent, closeAlert, successText } = useAfterSend(doc)
  const busy = pay !== null || cancel.dialog !== null || cancel.toast !== null || cash.sheet !== null
  useEffect(() => onBusy?.(busy), [busy, onBusy])

  // A page has one <main>; beside the tables or the menu this is a part of it.
  const Main = place === 'page' ? 'main' : 'div'
  const head =
    place === 'order' ? (
      <header className="wt-part-head">
        <h2 className="wt-part-title">{T.sentHeading}</h2>
        <LiveBadge live={liveOf(live.screen)} />
      </header>
    ) : (
      <TableHeader title={doc ? tableTitle(doc) : null} live={liveOf(live.screen)} beside={place === 'beside'} />
    )
  // Beside another part: the name, the total and "เก็บเงิน" are one card on top.
  const headInCard = place !== 'page' && live.screen.kind === 'board' && !live.notFound && Boolean(doc?.bill)
  let body: ReactNode
  if (live.screen.kind === 'connecting') body = <Loading as={Main} />
  else if (live.screen.kind === 'cannotConnect') body = <CannotConnect as={Main} onRetry={live.reload} />
  else if (live.notFound || !doc) body = <NotFound as={Main} />
  else if (doc.bill === null && place === 'order') body = <p className="wt-nothing-sent">{T.nothingSent}</p>
  else if (doc.bill === null && doc.table.kind === 'takeaway') {
    // T7.3 (10.6): a free slot is opened by name from /waiter only.
    body = (
      <Main className="wt-center">
        <p className="wt-big">{T.slotFree}</p>
        <Link className="wt-retry" to="/waiter">
          {T.backToTables}
        </Link>
      </Main>
    )
  } else if (doc.bill === null) {
    body = (
      <Main className="wt-center">
        <p className="wt-big">{T.noBill}</p>
        <Link className="wt-order-go" to={orderPath(tableId)}>
          {T.orderFood}
        </Link>
        <Link className="wt-retry" to="/waiter">
          {T.backToTables}
        </Link>
      </Main>
    )
  } else {
    const bill = doc.bill
    const totalBox = (
      <div className="wt-totalbox">
        <span className="wt-opened">{T.openedAt(formatClock(bill.openedAt))}</span>
        <span className="wt-total">{T.total(bill.total)}</span>
      </div>
    )
    const payBar = (
      <div className="wt-orderbar wt-orderbar--pay">
        {offline && (
          <p className="wt-pay-dropped" role="status">
            {T.payDropped}
          </p>
        )}
        <div className="wt-orderbar-row">
          {place !== 'order' && (
            <Link className="wt-orderbar-go wt-orderbar-go--secondary" to={orderPath(tableId)}>
              {T.orderMore}
            </Link>
          )}
          <button
            type="button"
            className="wt-paybar-go"
            disabled={offline || sending}
            onClick={(e) => {
              payOpener.current = e.currentTarget
              const inCart = leftInCart()
              setLeft(inCart)
              setPay({ step: inCart.pieces > 0 ? 'unsent' : 'method', billId: bill.billId, title: tableTitle(doc) })
            }}
          >
            {T.payButton(bill.total)}
          </button>
        </div>
      </div>
    )
    body = (
      <Main className={stale ? 'wt-main wt-main--stale' : 'wt-main'} aria-busy={stale}>
        {place !== 'page' && (
          <div className="wt-billtop">
            <div className="wt-billcard">
              {head}
              {totalBox}
              {payBar}
            </div>
          </div>
        )}
        <AfterSendAlerts sent={sent} onClose={closeAlert} />
        {place === 'page' && totalBox}
        <VoidedPayments bill={bill} />
        {bill.rounds.map((r) => (
          <Round key={r.orderId} round={r} onCancel={cancel.open} />
        ))}
        {place === 'page' && payBar}
      </Main>
    )
  }

  return (
    <>
      <div className="wt-panel" hidden={!shown}>
        {!headInCard && head}
        {stale && <Dropped updatedAt={live.updatedAt} />}
        {body}
      </div>
      {cancel.dialog && (
        <CancelDialog
          dialog={cancel.dialog}
          stale={stale || live.screen.kind !== 'board'}
          onChoose={(choice) => cancel.update({ choice })}
          onNote={(note) => cancel.update({ note })}
          onConfirm={() => void cancel.confirm()}
          onDismiss={cancel.dismiss}
          onCheck={cancel.check}
        />
      )}
      {pay?.step === 'unsent' && (
        <UnsentSheet
          pieces={left.pieces}
          maybeSent={left.maybeSent}
          onSendFirst={() => {
            closePay()
            if (place !== 'order') navigate(waiterOrderPaths(tableId).cart)
            else setTimeout(() => document.querySelector<HTMLElement>('.wo-cart .cc-send')?.focus(), 0)
          }}
          onPayOnlySent={() => setPay({ ...pay, step: 'method' })}
          onClose={closePay}
        />
      )}
      {pay?.step === 'method' && (
        <MethodSheet
          title={pay.title}
          onCash={payByCash}
          onTransfer={() => setPay({ ...pay, step: 'transfer' })}
          onClose={closePay}
        />
      )}
      {pay?.step === 'transfer' && (
        <TransferLoader
          key={pay.billId}
          billId={pay.billId}
          title={pay.title}
          offline={offline}
          onClose={closePay}
          onCash={payByCash}
          onPaid={onPaid}
          onRecorded={forgetCart}
          reload={live.reload}
          onReloadRetry={reloadForTransfer}
        />
      )}
      {cash.sheet && (
        <CashSheet
          sheet={cash.sheet}
          canConfirm={cash.ready !== null}
          stale={offline}
          onText={cash.setText}
          onConfirm={cash.confirm}
          onClose={cash.close}
          onCheck={cash.check}
          onRetry={cash.retryPreview}
        />
      )}
      <ToastBar toast={cancel.toast} onClose={cancel.dismissToast} />
      {successText && !cancel.toast && (
        <div className="wt-toasts">
          <div className="wt-toast" role="status">
            <p>{successText}</p>
          </div>
        </div>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// T7.2: after a send from the order pages (design 9.5)
// ---------------------------------------------------------------------------

const SENT_TOAST_MS = 4_000

/** T7.3: "{slot} · {name}" for a named takeaway bill, else the table's name. */
function tableTitle(doc: TableDoc): string {
  const label = doc.bill?.customerLabel ?? null
  return label ? T.slotTitle(doc.table.name, label) : doc.table.name
}

/**
 * Reads the bars the order pages left in location.state (once: the state is
 * cleared from history, so a reload does not show them again), shows
 * "ส่งเข้าครัวแล้ว…" for 4 s, keeps the orange alerts until closed, and
 * scrolls to the new round once the table page has it.
 */
function useAfterSend(doc: TableDoc | null) {
  const location = useLocation()
  const navigate = useNavigate()
  const [sent, setSent] = useState<AfterSend | null>(() => parseAfterSend(location.state))
  const [successText, setSuccessText] = useState<string | null>(() => sent?.success ?? null)
  const scrolled = useRef(false)

  useEffect(() => {
    if (parseAfterSend(location.state)) navigate(location.pathname, { replace: true, state: null })
  }, [location.state, location.pathname, navigate])

  useEffect(() => {
    if (!successText) return
    const t = setTimeout(() => setSuccessText(null), SENT_TOAST_MS)
    return () => clearTimeout(t)
  }, [successText])

  const orderId = sent?.orderId ?? null
  const hasRound = orderId !== null && (doc?.bill?.rounds.some((r) => r.orderId === orderId) ?? false)
  useEffect(() => {
    if (!hasRound || scrolled.current) return
    scrolled.current = true
    document.querySelector(`section[data-order-id="${orderId}"]`)?.scrollIntoView({ block: 'start' })
  }, [hasRound, orderId])

  const closeAlert = useCallback((which: 'reopened' | 'price') => {
    setSent((s) => (s ? (which === 'reopened' ? { ...s, reopened: false } : { ...s, priceNote: null }) : s))
  }, [])

  return { sent, closeAlert, successText }
}

/** The orange alerts of 9.5 / Q7ก: they stay until "ปิด". */
function AfterSendAlerts({ sent, onClose }: { sent: AfterSend | null; onClose: (which: 'reopened' | 'price') => void }) {
  if (!sent || (!sent.reopened && !sent.priceNote)) return null
  return (
    <>
      {sent.reopened && (
        <div className="wt-alert wt-alert--strong" role="alert">
          <p>{T.billReopened}</p>
          <button type="button" className="wt-alert-close" onClick={() => onClose('reopened')}>
            {T.close}
          </button>
        </div>
      )}
      {sent.priceNote && (
        <div className="wt-alert" role="alert">
          <p>{sent.priceNote}</p>
          <button type="button" className="wt-alert-close" onClick={() => onClose('price')}>
            {T.close}
          </button>
        </div>
      )}
    </>
  )
}

/** T7.4 (11.1): the payments of the open bill that a manager voided; nothing when there are none. */
function VoidedPayments({ bill }: { bill: TableBillDetail }) {
  const box = voidedBox(bill)
  if (!box) return null
  return (
    <section className="wt-voided" aria-labelledby="wt-voided-h">
      <h2 id="wt-voided-h" className="wt-voided-title">
        {box.heading}
      </h2>
      <ul className="wt-voided-list">
        {box.rows.map((row, i) => (
          <li key={i} className="wt-voided-row">
            <span className="wt-tag wt-tag--cancelled">{row.tag}</span>
            <p className="wt-voided-amount">{row.amount}</p>
            <p className="wt-voided-by">{row.receivedBy}</p>
            <p className="wt-voided-reason">{row.reason}</p>
            <p className="wt-voided-by">{row.voidedBy}</p>
          </li>
        ))}
      </ul>
      <p className="wt-voided-footer">{box.footer}</p>
    </section>
  )
}

// ---------------------------------------------------------------------------
// The cancel dialog
// ---------------------------------------------------------------------------

function CancelDialog({
  dialog,
  stale,
  onChoose,
  onNote,
  onConfirm,
  onDismiss,
  onCheck,
}: {
  dialog: DialogState
  stale: boolean
  onChoose: (c: DialogState['choice']) => void
  onNote: (n: string) => void
  onConfirm: () => void
  onDismiss: () => void
  onCheck: () => void
}) {
  const firstRadio = useRef<HTMLButtonElement | null>(null)
  const noteRef = useRef<HTMLInputElement | null>(null)
  const t = dialog.target
  const busy = dialog.phase === 'sending' || dialog.phase === 'waiting' || dialog.phase === 'checking'
  const editing = dialog.phase === 'edit'
  const reason = formatCancelReason(dialog.choice, dialog.note)
  const canConfirm = editing && reason.ok && !stale
  const title = t.kind === 'item' ? T.dialogItem(t.title, t.quantity) : T.dialogRound(t.round, t.titles.length)

  useEffect(() => {
    firstRadio.current?.focus()
  }, [])

  useEffect(() => {
    if (dialog.choice === 'other') noteRef.current?.focus()
  }, [dialog.choice])

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onDismiss()
    }
  }

  let hint: string | null = null
  if (editing && !stale && !reason.ok) hint = reason.hint === 'choose' ? T.hintChoose : reason.hint === 'type' ? T.hintType : null

  return (
    <div className="wt-overlay">
      <div
        className="wt-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wt-dialog-title"
        aria-busy={busy}
        onKeyDown={onKeyDown}
      >
        <h2 id="wt-dialog-title" className="wt-sheet-title">
          {title}
        </h2>
        {t.kind === 'order' && (
          <ul className="wt-sheet-list">
            {t.titles.map((name, i) => (
              <li key={i}>{name}</li>
            ))}
          </ul>
        )}
        {t.kitchenStarted && (
          <p className="wt-warn">
            <span aria-hidden="true">⚠ </span>
            {T.warnC2}
          </p>
        )}

        <p id="wt-reason-label" className="wt-sheet-label">
          {T.reasonHeading}
        </p>
        <div className="wt-reasons" role="radiogroup" aria-labelledby="wt-reason-label">
          {REASON_CHOICES.map((c, i) => (
            <button
              key={c.choice}
              ref={i === 0 ? firstRadio : undefined}
              type="button"
              role="radio"
              aria-checked={dialog.choice === c.choice}
              className={dialog.choice === c.choice ? 'wt-reason wt-reason--on' : 'wt-reason'}
              disabled={!editing}
              onClick={() => onChoose(c.choice)}
            >
              {c.label}
            </button>
          ))}
        </div>

        <label className="wt-sheet-label" htmlFor="wt-note">
          {noteLabel(dialog.choice)}
        </label>
        <div className="wt-note-row">
          <input
            ref={noteRef}
            id="wt-note"
            className="wt-note-input"
            type="text"
            maxLength={NOTE_MAX}
            value={dialog.note}
            disabled={!editing}
            aria-required={dialog.choice === 'other'}
            onChange={(e) => onNote(e.target.value)}
          />
          <span className="wt-note-count" aria-hidden="true">
            {T.noteCount(dialog.note.trim().length)}
          </span>
        </div>

        {dialog.error && (
          <p className="wt-sheet-error" role="alert">
            {dialog.error}
          </p>
        )}
        {(dialog.phase === 'unsure' || dialog.phase === 'checking') && (
          <div className="wt-unsure" role="alert">
            <p className="wt-unsure-title">{T.unsure}</p>
            <p>{T.unsureHint}</p>
            <div className="wt-sheet-actions">
              <button type="button" className="wt-btn" onClick={onDismiss} disabled={dialog.phase === 'checking'}>
                {T.close}
              </button>
              <button
                type="button"
                className="wt-btn wt-btn--primary"
                onClick={onCheck}
                disabled={dialog.phase === 'checking'}
                aria-busy={dialog.phase === 'checking'}
              >
                {T.check}
              </button>
            </div>
          </div>
        )}
        {stale && editing && (
          <p className="wt-sheet-error" role="alert">
            {T.droppedNoCancel}
          </p>
        )}

        {(editing || dialog.phase === 'sending' || dialog.phase === 'waiting') && (
          <div className="wt-sheet-actions">
            <button type="button" className="wt-btn" onClick={onDismiss} disabled={busy}>
              {T.goBack}
            </button>
            <button
              type="button"
              className="wt-btn wt-btn--danger"
              onClick={onConfirm}
              disabled={!canConfirm}
              aria-busy={busy}
            >
              {busy ? T.sending : T.confirm}
            </button>
          </div>
        )}
        {hint && <p className="wt-sheet-hint">{hint}</p>}
      </div>
    </div>
  )
}

// T7.6: history state that asks the table page to reopen the transfer sheet
// after a reload (see TransferLoader). Only this word, never a number.
const REOPEN_TRANSFER = { reopenPay: 'transfer' } as const

function isReopenTransferState(state: unknown): boolean {
  return typeof state === 'object' && state !== null && (state as { reopenPay?: unknown }).reopenPay === 'transfer'
}
