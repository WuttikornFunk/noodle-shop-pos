// T8.1 / T7.7 part 2: the "ใบเสร็จของลูกค้า" button of the paid bill page and the
// loader of its sheet. Like TransferLoader (PaySheets.tsx), the sheet is
// loaded with import() when the button is pressed: uqr stays out of the
// chunk the customer's pages load. This file imports only the sheet's TYPE
// statically. The link is NOT asked for here: the sheet asks when it opens.

import { useEffect, useRef, useState, type ComponentType, type KeyboardEvent } from 'react'
import type { ReceiptSheetProps } from './ReceiptSheet'
import { WAITER_TEXT as T } from './texts'

export function ReceiptButton({ billId }: { billId: number }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement | null>(null)
  const close = () => {
    setOpen(false)
    button.current?.focus()
  }
  return (
    <>
      <button ref={button} type="button" className="wt-btn wt-receipt-btn" onClick={() => setOpen(true)}>
        {T.receiptButton}
      </button>
      {open && <ReceiptLoader billId={billId} onClose={close} />}
    </>
  )
}

type Loaded = { status: 'loading' } | { status: 'failed' } | { status: 'ok'; Sheet: ComponentType<ReceiptSheetProps> }

function ReceiptLoader(props: ReceiptSheetProps) {
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' })
  const alive = useRef(true)

  const load = (onFail: () => void) => {
    import('./ReceiptSheet').then(
      (m) => alive.current && setLoaded({ status: 'ok', Sheet: m.default }),
      () => alive.current && onFail(),
    )
  }
  useEffect(() => {
    alive.current = true
    load(() => setLoaded({ status: 'failed' }))
    return () => {
      alive.current = false
    }
  }, [])

  // A failed import() is remembered by the browser: try again once; if it
  // fails again while online, reload the page (the button is one press away).
  const retry = () => {
    setLoaded({ status: 'loading' })
    load(() => {
      if (navigator.onLine) window.location.reload()
      else setLoaded({ status: 'failed' })
    })
  }

  if (loaded.status === 'ok') return <loaded.Sheet {...props} />

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation()
      props.onClose()
    }
  }
  return (
    <div className="wt-overlay">
      <div className="wt-sheet wt-receipt" role="dialog" aria-modal="true" aria-labelledby="wt-receipt-title" onKeyDown={onKeyDown}>
        <h2 id="wt-receipt-title" className="wt-sheet-title" tabIndex={-1}>
          {T.receiptButton}
        </h2>
        {loaded.status === 'loading' ? (
          <>
            <p className="wt-transfer-loading" role="status">
              {T.receiptCreating}
            </p>
            <div className="wt-sheet-actions wt-sheet-actions--one">
              <button type="button" className="wt-btn" onClick={props.onClose}>
                {T.goBack}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="wt-transfer-failed" role="alert">
              <p>{T.receiptLoadFailed}</p>
            </div>
            <div className="wt-sheet-actions">
              <button type="button" className="wt-btn" onClick={props.onClose}>
                {T.goBack}
              </button>
              <button type="button" className="wt-btn wt-btn--primary" onClick={retry}>
                {T.retry}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
