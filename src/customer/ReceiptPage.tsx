import { useParams } from 'react-router'
import { Logo } from './parts'
import { receiptView, type ReceiptView } from './receipt'
import { SHOP_NAME } from '../brand'
import { DemoLabel } from '../demo/DemoLabel'
import { RECEIPT_TEXT as T } from './texts'
import { useReceipt } from './use-receipt'
import './fonts'
import './customer.css'
import './receipt.css'

// T8.1: /r/:token, the customer's receipt. Public (no login, no table token,
// no cart, no menu). Read only, no link out. Design:
// docs/design/customer-ui.md ("ใบเสร็จ"). The token is never shown, stored or
// logged; money is the answer's own (rule D3).

export function ReceiptPage() {
  const { token } = useParams()
  // Keyed by the token: another receipt link starts from a clean state.
  return <ReceiptBody key={token} token={token} />
}

function ReceiptBody({ token }: { token: string | undefined }) {
  const { state, retry } = useReceipt(token)
  return (
    <div className="cm">
      <header className="cm-header">
        <div className="cm-header-inner">
          <Logo />
        </div>
      </header>
      <main className="cm-page rc-page" aria-busy={state.phase === 'loading'}>
        {state.phase === 'loading' && (
          <p className="cm-message-text" role="status">
            {T.loading}
          </p>
        )}
        {state.phase === 'notFound' && (
          <div className="rc-card rc-message" role="alert">
            <h1 className="rc-message-title">{T.notFound}</h1>
            <p>{T.notFoundHint}</p>
          </div>
        )}
        {state.phase === 'failed' && (
          <div className="rc-card rc-message" role="alert">
            <p>{T.failed}</p>
            <button type="button" className="cm-button" onClick={retry}>
              {T.retry}
            </button>
          </div>
        )}
        {state.phase === 'ready' && <ReceiptCard view={receiptView(state.receipt)} />}
      </main>
    </div>
  )
}

function ReceiptCard({ view }: { view: ReceiptView }) {
  return (
    <article className="rc-card">
      <p className="rc-shop">{SHOP_NAME}</p>
      <h1 className="rc-title">{T.heading}</h1>
      <p className="rc-paid">{T.paidAt(view.paidAt)}</p>
      {view.lines.length === 0 ? (
        <p className="rc-none">{T.noItems}</p>
      ) : (
        <ul className="rc-lines">
          {view.lines.map((line, i) => (
            <li key={i} className="rc-line">
              <div className="rc-line-text">
                <span className="rc-name">
                  {line.name}
                  {line.variant !== null && <span className="rc-variant"> {line.variant}</span>}
                </span>
                {line.options !== null && <span className="rc-options">{line.options}</span>}
                <span className="rc-qty">{T.quantity(line.quantity)}</span>
              </div>
              <span className="rc-price">{T.baht(line.price)}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="rc-total">{T.total(view.total)}</p>
      <p className="rc-method">{T.method(view.method)}</p>
      <p className="rc-note">{T.notTaxInvoice}</p>
      <DemoLabel text="receipt" />
    </article>
  )
}
