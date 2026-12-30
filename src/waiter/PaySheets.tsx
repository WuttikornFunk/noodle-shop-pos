// T7.6 part 4b: the method step after "เก็บเงิน {n} บาท" (docs/design/waiter-ui.md
// 13.4) and the loader of the transfer sheet (decision (ก), 6 Dec 2026).
//
// The app ships as one chunk that the customer's pages load too. The
// transfer sheet is the only way to promptpay.ts, uqr and PromptPayQr, so it
// is loaded here with import() when "โอน (พร้อมเพย์)" is pressed: none of
// that code is in the chunk the customer loads. This file imports only its
// TYPE statically. While it loads: "กำลังสร้าง QR…" (no number); if it
// cannot load: "สร้าง QR ไม่ได้ ตรวจสอบอินเทอร์เน็ตแล้วกดลองใหม่" + "ลองใหม่".

import { useCallback, useEffect, useRef, useState, type ComponentType, type KeyboardEvent } from 'react'
import { WAITER_TEXT as T } from './texts'
import type { TransferSheetProps } from './TransferSheet'

/** "เลือกวิธีรับเงิน · {table}": cash or transfer, two 64px buttons. */
export function MethodSheet({
  title,
  onCash,
  onTransfer,
  onClose,
}: {
  title: string
  onCash: () => void
  onTransfer: () => void
  onClose: () => void
}) {
  const first = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    first.current?.focus()
  }, [])
  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onClose()
    }
  }
  return (
    <div className="wt-overlay">
      <div className="wt-sheet wt-method" role="dialog" aria-modal="true" aria-labelledby="wt-method-title" onKeyDown={onKeyDown}>
        <h2 id="wt-method-title" className="wt-sheet-title">
          {T.methodTitle(title)}
        </h2>
        <div className="wt-method-row">
          <button ref={first} type="button" className="wt-method-btn" onClick={onCash}>
            {T.methodCash}
          </button>
          <button type="button" className="wt-method-btn" onClick={onTransfer}>
            {T.methodTransfer}
          </button>
        </div>
        <div className="wt-sheet-actions wt-sheet-actions--one">
          <button type="button" className="wt-btn" onClick={onClose}>
            {T.goBack}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Dishes in this table's cart: the money is for what was sent only (16.4). */
export function UnsentSheet({
  pieces,
  maybeSent,
  onSendFirst,
  onPayOnlySent,
  onClose,
}: {
  pieces: number
  /** an order of this table was sent and its result is not known */
  maybeSent: boolean
  onSendFirst: () => void
  onPayOnlySent: () => void
  onClose: () => void
}) {
  const first = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    first.current?.focus()
  }, [])
  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onClose()
    }
  }
  return (
    <div className="wt-overlay">
      <div className="wt-sheet wt-unsent" role="dialog" aria-modal="true" aria-labelledby="wt-unsent-title" onKeyDown={onKeyDown}>
        <h2 id="wt-unsent-title" className="wt-sheet-title">
          {T.unsentWarning(pieces)}
        </h2>
        {maybeSent && (
          <p className="wt-warn">
            <span aria-hidden="true">⚠ </span>
            {T.unsentMaybeSent}
          </p>
        )}
        <div className="wt-warn">
          <p>{T.unsentWarningHint}</p>
          <p>{T.unsentDeleted}</p>
        </div>
        <div className="wt-sheet-actions">
          <button type="button" className="wt-btn" onClick={onPayOnlySent}>
            {T.payOnlySent}
          </button>
          <button ref={first} type="button" className="wt-btn wt-btn--primary" onClick={onSendFirst}>
            {T.sendFirst}
          </button>
        </div>
      </div>
    </div>
  )
}

type Loaded = { status: 'loading' } | { status: 'failed' } | { status: 'ok'; Sheet: ComponentType<TransferSheetProps> }

/**
 * Loads TransferSheet on demand, then shows it.
 *
 * "ลองใหม่" after a failed load: the browser remembers a failed import() of
 * a module (checked in Chromium: a second import() makes no request), so it
 * tries once more and, if that fails again while the device is online, asks
 * the table page to reload itself and reopen this sheet (onReloadRetry).
 * Offline it keeps the message (a reload would show the browser's error
 * page).
 */
export function TransferLoader({
  onReloadRetry,
  ...props
}: TransferSheetProps & { onReloadRetry: () => void }) {
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' })
  const alive = useRef(true)

  // The import itself; the state starts as "loading", so the first call
  // (from the effect) sets nothing until the answer comes.
  const startImport = useCallback(() => {
    import('./TransferSheet').then(
      (m) => alive.current && setLoaded({ status: 'ok', Sheet: m.default }),
      () => alive.current && setLoaded({ status: 'failed' }),
    )
  }, [])
  const retry = () => {
    setLoaded({ status: 'loading' })
    import('./TransferSheet').then(
      (m) => alive.current && setLoaded({ status: 'ok', Sheet: m.default }),
      () => {
        if (!alive.current) return
        if (navigator.onLine) onReloadRetry()
        else setLoaded({ status: 'failed' })
      },
    )
  }

  useEffect(() => {
    const live = alive
    live.current = true
    startImport()
    return () => {
      live.current = false
    }
  }, [startImport])

  if (loaded.status === 'ok') return <loaded.Sheet {...props} />

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation()
      props.onClose()
    }
  }
  return (
    <div className="wt-overlay">
      <div className="wt-sheet wt-transfer" role="dialog" aria-modal="true" aria-labelledby="wt-transfer-title" onKeyDown={onKeyDown}>
        <h2 id="wt-transfer-title" className="wt-sheet-title" tabIndex={-1}>
          {T.transferTitle(props.title)}
        </h2>
        {loaded.status === 'loading' ? (
          <>
            <p className="wt-transfer-loading" role="status">
              {T.transferLoading}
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
              <p>{T.transferQrFailed}</p>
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
