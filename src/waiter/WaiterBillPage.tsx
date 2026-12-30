import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { arrivalBar, billView, paidByOtherAlert, parseArrival, parseBillDoc, type Arrival, type BillDoc } from './bill'
import { liveOf, useRetryWhileCannotConnect } from './live'
import { tablePath } from './order'
import { CannotConnect, Dropped, Loading, NotFound, TableHeader } from './parts'
import { ReceiptButton } from './ReceiptSheets'
import { Round } from './rounds'
import { WAITER_TEXT as T } from './texts'
import { rpcData, useWaiterData, type Fetched } from './use-waiter-data'

// T7.5: /waiter/bill/:billId, the bill page (docs/design/waiter-ui.md 12.5),
// for every status:
//   paid       "ชำระแล้ว", the change big (cash, only when WE received it:
//              received_by_me; someone else's payment gets the orange box
//              "{name} รับเงินโต๊ะนี้ไปแล้ว…" instead), the payment line, who
//              received it, a place for the receipt link (T7.7), payments
//              voided before (the box of 11.1), the rounds read only
//   open       "ไปหน้าโต๊ะเพื่อเก็บเงิน" (money is taken on the table page only)
//   cancelled  the red tag only, no reason (Q8ก)
//   not found  "ไม่พบบิลนี้" (also outside the scope of waiter_get_bill)
// Reached after taking money (location.state arrived = 'paid') or after
// "ตรวจสอบ" ('checked'): the bar at the top says so, from the database's row.
// Data only through rpc('waiter_get_bill'); live through the same signal as
// the other waiter pages (a void reopens the bill: the page follows).
// Every amount is shown as the database sent it (D3).

/** nav: the left part of the wide screen, else null (section 16). */
export function WaiterBillPage({ billId, nav }: { billId: number | null; nav: ReactNode }) {
  if (billId === null) {
    return (
      <div className="wt" data-page="waiter-bill" data-wide={nav ? true : undefined}>
        {nav}
        <div className="wt-rest">
          <TableHeader title={null} live={null} />
          <NotFound text={T.billNotFound} />
        </div>
      </div>
    )
  }
  return <BillLoader billId={billId} nav={nav} />
}

/** How the page was reached, read once; the state is then cleared from history. */
function useArrival(): Arrival | null {
  const location = useLocation()
  const navigate = useNavigate()
  const [arrived] = useState<Arrival | null>(() => parseArrival(location.state))
  useEffect(() => {
    if (parseArrival(location.state)) navigate(location.pathname, { replace: true, state: null })
  }, [location.state, location.pathname, navigate])
  return arrived
}

function billTitle(doc: BillDoc): string {
  const label = doc.table.kind === 'takeaway' ? doc.bill.customerLabel : null
  return label ? T.slotTitle(doc.table.name, label) : doc.table.name
}

function BillLoader({ billId, nav }: { billId: number; nav: ReactNode }) {
  const fetchBill = useCallback(async (): Promise<Fetched<BillDoc>> => {
    try {
      const doc = parseBillDoc(await rpcData('waiter_get_bill', { p_bill_id: billId }), billId)
      return doc ? { ok: true, data: doc, notFound: false } : { ok: false }
    } catch (e) {
      const err = e as { code?: string; message?: string }
      if (err.code === 'P0001' && err.message === 'bill_not_found') return { ok: true, data: null, notFound: true }
      return { ok: false }
    }
  }, [billId])
  const live = useWaiterData('waiter-bill', String(billId), fetchBill)
  useRetryWhileCannotConnect(live.screen, live.reload)
  const arrived = useArrival()
  const stale = live.screen.kind === 'board' && live.screen.stale
  const doc = live.data

  let body: ReactNode
  if (live.screen.kind === 'connecting') body = <Loading />
  else if (live.screen.kind === 'cannotConnect') body = <CannotConnect onRetry={live.reload} />
  else if (live.notFound || !doc) body = <NotFound text={T.billNotFound} />
  else body = <BillBody doc={doc} bar={arrivalBar(arrived, doc)} other={paidByOtherAlert(doc)} stale={stale} />

  return (
    <div className="wt" data-page="waiter-bill" data-wide={nav ? true : undefined}>
      {nav}
      <div className="wt-rest">
        <TableHeader title={doc ? billTitle(doc) : null} live={liveOf(live.screen)} />
        {stale && <Dropped updatedAt={live.updatedAt} />}
        {body}
      </div>
    </div>
  )
}

function BillBody({ doc, bar, other, stale }: { doc: BillDoc; bar: string | null; other: string | null; stale: boolean }) {
  const v = billView(doc)
  return (
    <main className={stale ? 'wt-main wt-main--stale' : 'wt-main'} aria-busy={stale} data-bill-status={v.status}>
      {bar && (
        <p className="wt-paid-bar" role="status">
          {bar}
        </p>
      )}
      {other && (
        <p className="wt-paid-other" role="alert">
          {other}
        </p>
      )}
      <div className="wt-billhead">
        <span className={`wt-tag wt-tag--bill-${v.status}`}>{v.tag}</span>
        {v.closed && <span className="wt-bill-closed">{v.closed}</span>}
      </div>
      {v.change !== null && (
        <div className="wt-change wt-change--paid">
          <p className="wt-change-label">{T.changeHeading}</p>
          <p className="wt-change-value">{v.change}</p>
        </div>
      )}
      {v.amount && <p className="wt-bill-amount">{v.amount}</p>}
      {v.receivedBy && <p className="wt-bill-by">{v.receivedBy}</p>}
      {/* T8.1: the receipt link for the customer (a sheet; asked for when pressed). */}
      {v.status === 'paid' && (
        <div className="wt-receipt-slot" data-receipt-slot="">
          <ReceiptButton billId={doc.bill.billId} />
        </div>
      )}
      {v.status === 'open' && (
        <Link className="wt-order-go" to={tablePath(doc.table.tableId)}>
          {T.goPay}
        </Link>
      )}
      {v.voided.length > 0 && (
        <section className="wt-voided" aria-labelledby="wt-voided-h">
          <h2 id="wt-voided-h" className="wt-voided-title">
            {T.voidedHeading}
          </h2>
          <ul className="wt-voided-list">
            {v.voided.map((row, i) => (
              <li key={i} className="wt-voided-row">
                <span className="wt-tag wt-tag--cancelled">{row.tag}</span>
                <p className="wt-voided-amount">{row.amount}</p>
                <p className="wt-voided-by">{row.receivedBy}</p>
                <p className="wt-voided-reason">{row.reason}</p>
                <p className="wt-voided-by">{row.voidedBy}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
      {doc.bill.rounds.map((r) => (
        <Round key={r.orderId} round={r} />
      ))}
      <Link className="wt-retry wt-bill-back" to="/waiter">
        {T.backToTables}
      </Link>
    </main>
  )
}
