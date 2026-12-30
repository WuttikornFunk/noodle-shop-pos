import { useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { billRoundsView, clockText, type Bill, type BillLine } from './bill'
import { cameFrom, menuPath, useCustomer } from './customer-context'
import { SCREEN_TEXT } from './load-menu'
import { PaidCard } from './PaidCard'
import { BackIcon, Message } from './parts'
import { BILL_TEXT } from './texts'
import { useBill } from './use-bill'

// T5.6: /t/:token/bill, the customer's bill, read only. Design:
// docs/design/customer-ui.md ("ดูบิล").
//
// Money rule D3: every figure is customer_get_bill's (line_total per dish,
// total). Nothing is added here; a cancelled dish is struck through and its
// price is shown but not counted (the total is the answer's).
// No realtime for the customer: the bill is loaded when the page opens, on
// "อัปเดต" and by the 20-second poll (bill-poll.ts). An update that fails keeps
// the old bill under a clear warning: an old total is never shown as if it
// were current.
// T7.7 (C14): just after payment (no open bill, "receipt" in the answer) the
// page shows "ชำระแล้ว" and the link to the receipt.

export function BillPage() {
  const { token, session } = useCustomer()
  const navigate = useNavigate()
  const location = useLocation()
  const { state, refresh } = useBill(token)

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [])

  const toMenu = () => {
    if (cameFrom(location.state) === 'menu') navigate(-1)
    else navigate(menuPath(token), { replace: true })
  }

  // Same text as the menu page when the QR stopped working.
  if (state.phase === 'invalid') return <Message text={SCREEN_TEXT.invalid} />

  return (
    <>
      <header className="cm-header">
        <div className="cm-header-inner cc-head">
          <button type="button" className="cc-back" onClick={toMenu} aria-label={BILL_TEXT.back}>
            <BackIcon />
          </button>
          <h1 className="cc-title">{BILL_TEXT.title(session.tableName)}</h1>
        </div>
      </header>

      {state.phase === 'loading' && (
        <main className="cm-page cm-message" aria-busy="true">
          <p className="cm-message-text" role="status">
            {BILL_TEXT.loading}
          </p>
        </main>
      )}

      {state.phase === 'failed' && (
        <main className="cm-page cm-message">
          <button type="button" className="cb-retry" onClick={refresh}>
            {BILL_TEXT.failed}
          </button>
        </main>
      )}

      {state.phase === 'ready' && (state.answer.bill === null || state.answer.bill.rounds.length === 0) && (
        <main className="cm-page cm-message">
          {state.answer.bill === null && state.answer.receipt !== null ? (
            <PaidCard receipt={state.answer.receipt} />
          ) : (
            <p className="cm-message-text">{BILL_TEXT.empty}</p>
          )}
          {/* with the "ชำระแล้ว" card, "ดูใบเสร็จ" is the main button */}
          <button
            type="button"
            className={state.answer.bill === null && state.answer.receipt !== null ? 'cb-to-menu' : 'cm-button'}
            onClick={toMenu}
          >
            {BILL_TEXT.toMenu}
          </button>
          <UpdateRow updatedAt={state.updatedAt} refreshing={state.refreshing} onRefresh={refresh} />
          {state.stale && <StaleWarning />}
        </main>
      )}

      {state.phase === 'ready' && state.answer.bill !== null && state.answer.bill.rounds.length > 0 && (
        <BillBody
          bill={state.answer.bill}
          updatedAt={state.updatedAt}
          stale={state.stale}
          refreshing={state.refreshing}
          onRefresh={refresh}
        />
      )}
    </>
  )
}

function StaleWarning() {
  return (
    <p className="cb-stale" role="alert">
      {BILL_TEXT.stale}
    </p>
  )
}

function UpdateRow({ updatedAt, refreshing, onRefresh }: { updatedAt: number; refreshing: boolean; onRefresh: () => void }) {
  return (
    <div className="cb-update">
      <span className="cb-updated">{BILL_TEXT.updatedAt(clockText(updatedAt))}</span>
      <button type="button" className="cb-refresh" onClick={onRefresh} disabled={refreshing}>
        {refreshing ? BILL_TEXT.refreshing : BILL_TEXT.refresh}
      </button>
    </div>
  )
}

function BillBody({
  bill,
  updatedAt,
  stale,
  refreshing,
  onRefresh,
}: {
  bill: Bill
  updatedAt: number
  stale: boolean
  refreshing: boolean
  onRefresh: () => void
}) {
  const rounds = billRoundsView(bill)
  return (
    <>
      <main className="cm-page cb-page">
        {stale && <StaleWarning />}
        <UpdateRow updatedAt={updatedAt} refreshing={refreshing} onRefresh={onRefresh} />
        {rounds.map((r) => (
          <section key={r.round} className="cs-card cb-round" aria-labelledby={`cb-round-${r.round}`}>
            <h2 className="cb-round-title" id={`cb-round-${r.round}`}>
              {BILL_TEXT.round(r.round, r.time)}
            </h2>
            <ul className="cs-rows">
              {r.lines.map((line, i) => (
                <Line key={i} line={line} />
              ))}
            </ul>
          </section>
        ))}
      </main>
      <div className="cm-bottom-space cb-space" />
      <div className="cm-bottombar">
        <div className="cm-bottombar-inner cb-total">
          <p className="cb-total-line">
            <span className="cb-total-label">{BILL_TEXT.totalLabel}</span>
            <span className="cb-total-value">{BILL_TEXT.baht(bill.total)}</span>
          </p>
          <p className="cb-pay">{BILL_TEXT.payNote}</p>
        </div>
      </div>
    </>
  )
}

function Line({ line }: { line: BillLine }) {
  return (
    <li className="cs-row cb-row" data-cancelled={line.cancelled ? 'true' : undefined}>
      <span className="cs-name">
        {/* name and variant on one line (as on the sent page); wraps only when too long */}
        <span className="cb-dish">
          <span className="cs-item cb-struck">{line.name}</span>
          {line.variant !== null && <span className="cs-variant cb-struck"> {line.variant}</span>}
        </span>
        {line.cancelled && <span className="cb-badge">{BILL_TEXT.cancelled}</span>}
        {line.options.length > 0 && <span className="cb-detail">{line.options.join(' · ')}</span>}
        {line.note !== null && <span className="cb-detail">{BILL_TEXT.note(line.note)}</span>}
        <span className="cb-tag">{line.dining === 'takeaway' ? BILL_TEXT.takeaway : BILL_TEXT.dineIn}</span>
      </span>
      <span className="cs-qty">{BILL_TEXT.quantity(line.quantity)}</span>
      <span className="cs-price cb-struck">{BILL_TEXT.baht(line.price)}</span>
    </li>
  )
}
