import { Link } from 'react-router'
import { clockText, type ReceiptLink } from './bill'
import { BILL_TEXT } from './texts'

// T7.7 part 3 (C14): the bill was just paid. The receipt token goes into the
// link's href and nowhere else (no other attribute, no storage, no log).

export function PaidCard({ receipt }: { receipt: ReceiptLink }) {
  return (
    <section className="cs-card cb-paid">
      <p className="cb-paid-title" role="status">
        {BILL_TEXT.paid(clockText(receipt.paidAt))}
      </p>
      <Link className="cm-button cm-button-link" to={`/r/${receipt.token}`}>
        {BILL_TEXT.receipt}
      </Link>
    </section>
  )
}
