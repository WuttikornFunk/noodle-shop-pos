import { useEffect, useRef } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router'
import { DemoLabel } from '../demo/DemoLabel'
import { billPath, cameFrom, menuPath, useCustomer, type FromState } from './customer-context'
import { Header } from './parts'
import { totalChanged } from './send-order'
import { BILL_TEXT, SEND_TEXT } from './texts'

// T5.4b: /t/:token/sent, "ส่งออเดอร์แล้ว". Design: docs/design/customer-ui.md.
//
// Money rule D3: every figure is customer_place_order's answer (line_total
// per row, order_total). The total the cart showed is only compared with
// it, never used. The order is kept in memory only: a reload of this page
// (nothing to show) goes to the menu.

export function SentPage() {
  const { token, session, sent } = useCustomer()
  const navigate = useNavigate()
  const location = useLocation()
  const title = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    window.scrollTo(0, 0)
    title.current?.focus()
  }, [])

  if (!sent) return <Navigate to={menuPath(token)} replace />

  const orderMore = () => {
    // The cart was opened from the menu: going back keeps the menu's place.
    if (cameFrom(location.state) === 'menu') navigate(-1)
    else navigate(menuPath(token), { replace: true })
  }

  return (
    <>
      <Header tableName={session.tableName} />
      <main className="cm-page cs-page">
        <div className="cs-done" role="status">
          <span className="cs-check" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="36" height="36" focusable="false">
              <path
                d="M5 12.5l4.5 4.5L19 7.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <h1 className="cs-title" ref={title} tabIndex={-1}>
            {SEND_TEXT.sentTitle}
          </h1>
          <p className="cs-body">{SEND_TEXT.sentBody}</p>
          <DemoLabel text="sent" />
        </div>

        <section className="cs-card" aria-label="รายการที่ส่ง">
          <ul className="cs-rows">
            {sent.rows.map((row, i) => (
              <li key={i} className="cs-row">
                <span className="cs-name">
                  <span className="cs-item">{row.itemName}</span>
                  {row.variantName && <span className="cs-variant"> {row.variantName}</span>}
                </span>
                <span className="cs-qty">× {row.quantity}</span>
                <span className="cs-price">{row.lineTotal} บาท</span>
              </li>
            ))}
          </ul>
          <p className="cs-total">
            <span>{SEND_TEXT.sentTotal}</span>
            <span className="cs-total-value">{sent.orderTotal} บาท</span>
          </p>
        </section>

        {totalChanged(sent.shownTotal, sent.orderTotal) && (
          <p className="cs-notice" role="status">
            {SEND_TEXT.priceAdjusted(sent.orderTotal)}
          </p>
        )}

        <button type="button" className="cm-button cs-more" onClick={orderMore}>
          {SEND_TEXT.orderMore}
        </button>
        <Link className="cm-button-secondary cs-bill" to={billPath(token)} state={{ from: 'sent' } satisfies FromState}>
          {BILL_TEXT.open}
        </Link>
      </main>
    </>
  )
}
