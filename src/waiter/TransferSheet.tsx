// T7.6 part 4b: the transfer sheet (docs/design/waiter-ui.md 13.5-13.6), a
// bottom sheet like the cash sheet. LOADED ON DEMAND (PaySheets.tsx
// imports it with import()): it is the only way to promptpay.ts, uqr and
// PromptPayQr, so the chunk the customer's pages load holds none of them.
//
// Every amount on it is the database's (waiter_preview_transfer's
// amount_due); the QR text is made from that amount in this render and
// never kept. Two steps (Q5ข): "ได้รับเงินแล้ว" (bottom right) swaps the QR
// for a confirm box whose confirm button is at the top, and "ยังไม่ได้รับ
// กลับไปที่ QR" takes the first button's place.

import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { DemoLabel } from '../demo/DemoLabel'
import { appMode } from '../demo/mode'
import { DEMO_TEXT } from '../demo/texts'
import { promptPayPayload } from '../lib/promptpay'
import { PromptPayQr } from './PromptPayQr'
import { WAITER_TEXT as T } from './texts'
import { canClose, canConfirm, canPressReceived, type BlockReason, type TransferPreview } from './transfer'
import { useTransfer } from './use-transfer'

export type TransferSheetProps = {
  billId: number
  /** the table's title, for the heading */
  title: string
  /** the table page is offline or stale */
  offline: boolean
  onClose: () => void
  /** "ไปเงินสด": close this sheet and open the cash sheet */
  onCash: () => void
  onPaid: (billId: number, arrived: 'paid' | 'checked') => void
  /** the bill is known to be paid; also when this sheet is gone by then */
  onRecorded?: () => void
  reload: () => void
}

const BLOCKED_TEXT: Record<BlockReason, string> = {
  zero: T.transferZero,
  too_large: T.transferTooLarge,
  not_configured: T.transferNotConfigured,
  bad_recipient: T.transferBadRecipient,
  not_allowed: T.payNotAllowed,
  cancelled: T.transferCancelled,
}
/** Where "ไปเงินสด" helps: the money can still be taken in cash. */
const CASH_INSTEAD: BlockReason[] = ['zero', 'too_large', 'not_configured', 'bad_recipient']

export default function TransferSheet(props: TransferSheetProps) {
  const { title, offline, onClose, onCash } = props
  const t = useTransfer(props)
  const s = t.state
  const demo = appMode() === 'demo'
  const heading = useRef<HTMLHeadingElement | null>(null)

  // The QR text, made here from the database's amount; never stored.
  const qr = s.phase === 'qr' ? promptPayPayload(s.preview.recipient, s.preview.amountDue) : null
  const qrBroken = qr !== null && !qr.ok
  // The demo warns once per opening, before the QR is in the page at all.
  const [warned, setWarned] = useState(false)
  const warning = demo && !warned && qr !== null && qr.ok
  useEffect(() => {
    if (qrBroken) t.payloadInvalid()
  }, [qrBroken, t])

  // Keep the focus inside the sheet as its content changes (Esc must still
  // reach it): the QR -> "ได้รับเงินแล้ว"; the confirm box -> "ยังไม่ได้รับ"
  // (never the confirm button: a stray Enter must not confirm); else the
  // heading. The demo's warning takes it on its title, so it is read out.
  const warnRef = useRef<HTMLHeadingElement | null>(null)
  const receivedRef = useRef<HTMLButtonElement | null>(null)
  const notYetRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    const target = warning
      ? warnRef.current
      : s.phase === 'qr' && receivedRef.current && !receivedRef.current.disabled
        ? receivedRef.current
        : s.phase === 'confirming'
          ? notYetRef.current
          : heading.current
    target?.focus()
  }, [s.phase, warning])

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation()
      if (canClose(s)) onClose()
    }
  }

  const amount = s.phase === 'qr' || s.phase === 'confirming' || s.phase === 'saving' ? s.preview.amountDue : null
  const back = (
    <button type="button" className="wt-btn" onClick={onClose} disabled={!canClose(s)}>
      {T.goBack}
    </button>
  )

  return (
    <div className="wt-overlay">
      <div
        className="wt-sheet wt-transfer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wt-transfer-title"
        aria-busy={s.phase === 'saving' || s.phase === 'checking'}
        onKeyDown={onKeyDown}
      >
        <h2 id="wt-transfer-title" className="wt-sheet-title" tabIndex={-1} ref={heading}>
          {T.transferTitle(title)}
        </h2>

        {amount !== null && (
          <p className="wt-transfer-due">
            <span>{T.amountDue}</span>
            <span className="wt-transfer-amount">{T.baht(amount)}</span>
          </p>
        )}

        {s.phase === 'loading' && (
          <>
            <p className="wt-transfer-loading" role="status">
              {T.transferLoading}
            </p>
            <div className="wt-sheet-actions wt-sheet-actions--one">{back}</div>
          </>
        )}

        {s.phase === 'failed' && (
          <>
            <div className="wt-transfer-failed" role="alert">
              <p>{T.transferQrFailed}</p>
            </div>
            <div className="wt-sheet-actions">
              {back}
              <button type="button" className="wt-btn wt-btn--primary" onClick={t.retry}>
                {T.retry}
              </button>
            </div>
          </>
        )}

        {warning && (
          <>
            <div className="demo-warn">
              <h3 className="demo-warn-title" tabIndex={-1} ref={warnRef}>
                {DEMO_TEXT.warnTitle}
              </h3>
              <p>{DEMO_TEXT.warnText}</p>
            </div>
            <div className="wt-sheet-actions">
              <button type="button" className="wt-btn" onClick={onClose}>
                {DEMO_TEXT.warnCancel}
              </button>
              <button type="button" className="wt-btn wt-btn--primary" onClick={() => setWarned(true)}>
                {DEMO_TEXT.warnAccept}
              </button>
            </div>
          </>
        )}

        {s.phase === 'qr' && qr?.ok && !warning && (
          <QrStep
            payload={qr.payload}
            preview={s.preview}
            notice={s.notice}
            offline={offline}
            onClose={onClose}
            onReceived={t.received}
            receivedRef={receivedRef}
          />
        )}

        {(s.phase === 'confirming' || s.phase === 'saving') && (
          <div className="wt-transfer-confirm">
            <p className="wt-transfer-confirm-title">{T.transferConfirmTitle}</p>
            <DemoLabel text="confirm" />
            <button
              type="button"
              className="wt-btn wt-btn--primary wt-transfer-confirm-go"
              onClick={t.confirm}
              disabled={!canConfirm(s, offline)}
              aria-busy={s.phase === 'saving'}
            >
              {s.phase === 'saving' ? T.saving : T.transferConfirmButton(s.preview.amountDue)}
            </button>
            <p className="wt-transfer-confirm-note">{T.transferConfirmNote(s.preview.amountDue)}</p>
            {offline && (
              <p className="wt-sheet-error wt-transfer-dropped" role="alert">
                {T.transferDropped}
              </p>
            )}
            <div className="wt-sheet-actions wt-sheet-actions--end">
              <button ref={notYetRef} type="button" className="wt-btn" onClick={t.notYet} disabled={s.phase === 'saving'}>
                {T.transferNotYet}
              </button>
            </div>
          </div>
        )}

        {s.phase === 'changed' && (
          <div className="wt-transfer-changed" role="alert">
            <p className="wt-transfer-changed-title">{T.transferChangedTitle}</p>
            <p className="wt-transfer-shown">{T.transferChangedShown(s.shown)}</p>
            {s.next ? (
              <p className="wt-transfer-now">{T.transferChangedNow(s.next.amountDue)}</p>
            ) : s.nextFailed ? (
              <p className="wt-transfer-now">{T.transferQrFailed}</p>
            ) : (
              <p className="wt-transfer-now">{T.calculating}</p>
            )}
            <p className="wt-transfer-changed-hint">{T.transferChangedHint}</p>
            <div className="wt-sheet-actions">
              {back}
              {s.nextFailed ? (
                <button type="button" className="wt-btn wt-btn--primary" onClick={t.retry}>
                  {T.retry}
                </button>
              ) : (
                <button type="button" className="wt-btn wt-btn--primary" onClick={t.showNewQr} disabled={!s.next}>
                  {s.next ? T.transferShowNewQr(s.next.amountDue) : T.calculating}
                </button>
              )}
            </div>
          </div>
        )}

        {s.phase === 'blocked' && (
          <>
            <p className="wt-sheet-error wt-transfer-blocked" role="alert">
              {demo && s.reason === 'not_configured' ? DEMO_TEXT.noFakeNumber : BLOCKED_TEXT[s.reason]}
            </p>
            <div className={CASH_INSTEAD.includes(s.reason) ? 'wt-sheet-actions' : 'wt-sheet-actions wt-sheet-actions--one'}>
              {back}
              {CASH_INSTEAD.includes(s.reason) && (
                <button type="button" className="wt-btn wt-btn--primary" onClick={onCash}>
                  {T.goCash}
                </button>
              )}
            </div>
          </>
        )}

        {(s.phase === 'unsure' || s.phase === 'checking') && (
          <div className="wt-unsure" role="alert">
            <p className="wt-unsure-title">{T.transferUnsure}</p>
            <p>{T.transferUnsureHint}</p>
            <div className="wt-sheet-actions">
              {back}
              <button
                type="button"
                className="wt-btn wt-btn--primary"
                onClick={t.check}
                disabled={s.phase === 'checking'}
                aria-busy={s.phase === 'checking'}
              >
                {T.check}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** The QR and "ได้รับเงินแล้ว" (in the demo: after the warning). */
export function QrStep({
  payload,
  preview,
  notice,
  offline,
  onClose,
  onReceived,
  receivedRef,
}: {
  payload: string
  preview: TransferPreview
  notice: 'checked_open' | null
  offline: boolean
  onClose: () => void
  onReceived: () => void
  receivedRef?: RefObject<HTMLButtonElement | null>
}) {
  const demo = appMode() === 'demo'
  return (
    <>
      {notice === 'checked_open' && (
        <p className="wt-transfer-notice" role="status">
          {T.checkedOpen}
        </p>
      )}
      <div className={demo ? 'wt-qr-frame demo-qr' : 'wt-qr-frame'}>
        <DemoLabel text="qr" className="demo-qr-label" />
        <PromptPayQr payload={payload} amount={preview.amountDue} />
      </div>
      <p className="wt-transfer-hint">{demo ? DEMO_TEXT.scanHint : T.transferScanHint}</p>
      <p className="wt-transfer-warn">{T.transferBankWarning(preview.amountDue)}</p>
      {offline && (
        <p className="wt-sheet-error wt-transfer-dropped" role="alert">
          {T.transferDropped}
        </p>
      )}
      <div className="wt-sheet-actions">
        <button type="button" className="wt-btn" onClick={onClose}>
          {T.goBack}
        </button>
        <button
          ref={receivedRef}
          type="button"
          className="wt-btn wt-btn--primary"
          onClick={onReceived}
          disabled={!canPressReceived({ phase: 'qr', preview, notice }, offline)}
        >
          {T.transferReceived}
        </button>
      </div>
    </>
  )
}
