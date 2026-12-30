// T8.1 / T7.7 part 2: the receipt sheet (docs/design/waiter-ui.md 14), a bottom
// sheet like the transfer sheet. LOADED ON DEMAND (ReceiptSheets.tsx imports
// it with import()): it is the only way to uqr here, so the chunk the
// customer's pages load holds no QR code. The link is asked for when the
// sheet opens; the token lives in useReceiptLink's state only.

import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { copyText } from './copy-text'
import { ReceiptQr } from './ReceiptQr'
import { receiptUrl } from './receipt-link'
import { WAITER_TEXT as T } from './texts'
import { useReceiptLink } from './use-receipt-link'

export type ReceiptSheetProps = { billId: number; onClose: () => void }

export default function ReceiptSheet({ billId, onClose }: ReceiptSheetProps) {
  const { state, retry } = useReceiptLink(billId)
  const heading = useRef<HTMLHeadingElement | null>(null)
  const [copied, setCopied] = useState<'none' | 'ok' | 'failed'>('none')
  const outcome = state.phase === 'done' ? state.outcome : null

  useEffect(() => {
    heading.current?.focus()
  }, [])

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onClose()
    }
  }

  const link = outcome?.kind === 'ok' ? receiptUrl(window.location.origin, outcome.token) : null
  async function copy() {
    if (link === null) return
    setCopied((await copyText(link)) ? 'ok' : 'failed')
  }

  const back = (
    <button type="button" className="wt-btn" onClick={onClose}>
      {T.goBack}
    </button>
  )

  return (
    <div className="wt-overlay">
      <div className="wt-sheet wt-receipt" role="dialog" aria-modal="true" aria-labelledby="wt-receipt-title" onKeyDown={onKeyDown}>
        <h2 id="wt-receipt-title" className="wt-sheet-title" tabIndex={-1} ref={heading}>
          {T.receiptButton}
        </h2>

        {state.phase === 'loading' && (
          <>
            <p className="wt-transfer-loading" role="status">
              {T.receiptCreating}
            </p>
            <div className="wt-sheet-actions wt-sheet-actions--one">{back}</div>
          </>
        )}

        {link !== null && (
          <>
            <div className="wt-qr-frame">
              <ReceiptQr text={link} />
            </div>
            <p className="wt-transfer-hint">{T.receiptScanHint}</p>
            {copied === 'ok' && (
              <p className="wt-transfer-notice" role="status">
                {T.receiptCopied}
              </p>
            )}
            {copied === 'failed' && (
              <p className="wt-transfer-notice" role="alert">
                {T.receiptCopyFailed}
              </p>
            )}
            <div className="wt-sheet-actions">
              {back}
              <button type="button" className="wt-btn wt-btn--primary" onClick={copy}>
                {T.receiptCopy}
              </button>
            </div>
          </>
        )}

        {outcome !== null && outcome.kind !== 'ok' && (
          <>
            <div className="wt-transfer-failed" role="alert">
              <p>
                {outcome.kind === 'notFound' ? T.receiptNone : outcome.kind === 'notAllowed' ? T.receiptNotAllowed : T.receiptNetwork}
              </p>
            </div>
            <div className="wt-sheet-actions">
              {back}
              {outcome.kind === 'failed' && (
                <button type="button" className="wt-btn wt-btn--primary" onClick={retry}>
                  {T.retry}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
