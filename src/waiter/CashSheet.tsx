import { useEffect, useRef, type KeyboardEvent } from 'react'
import { CASH_MAX_DIGITS, QUICK_CASH, cashDigits, parseCash } from './cash'
import { WAITER_TEXT as T } from './texts'
import type { CashSheet as Sheet } from './use-cash'

// T7.5 part 2: the cash sheet (docs/design/waiter-ui.md 12.2-12.4), a bottom
// sheet like the cancel dialog. Every amount on it is the database's
// (waiter_preview_cash); the box is read as a whole number, "พอดี" copies
// amount_due into it, 100 / 500 / 1000 put that amount in it (never added).

export function CashSheet({
  sheet,
  canConfirm,
  stale,
  onText,
  onConfirm,
  onClose,
  onCheck,
  onRetry,
}: {
  sheet: Sheet
  /** the newest preview is for the amount in the box and it is enough */
  canConfirm: boolean
  stale: boolean
  onText: (text: string) => void
  onConfirm: () => void
  onClose: () => void
  onCheck: () => void
  onRetry: () => void
}) {
  const input = useRef<HTMLInputElement | null>(null)
  const editing = sheet.phase === 'edit'
  const busy = sheet.phase === 'saving' || sheet.phase === 'checking'
  const cash = parseCash(sheet.text)
  const p = sheet.preview
  const current = p.forText === sheet.text
  const due = sheet.amountDue

  useEffect(() => {
    input.current?.focus()
  }, [])

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onClose()
    }
  }

  let change: { kind: 'empty' | 'loading' | 'failed' | 'change' | 'short'; text: string }
  if (sheet.text === '') change = { kind: 'empty', text: '—' }
  else if (!current || p.status === 'loading') change = { kind: 'loading', text: T.calculating }
  else if (p.status === 'failed') change = { kind: 'failed', text: T.previewFailed }
  else if (p.preview.enough) change = { kind: 'change', text: T.baht(p.preview.changeGiven) }
  else change = { kind: 'short', text: T.short(p.preview.shortBy) }

  const showUnsure = sheet.phase === 'unsure' || sheet.phase === 'checking'

  return (
    <div className="wt-overlay">
      <div
        className="wt-sheet wt-cash"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wt-cash-title"
        aria-busy={busy}
        onKeyDown={onKeyDown}
      >
        <h2 id="wt-cash-title" className="wt-sheet-title">
          {T.cashTitle(sheet.title)}
        </h2>
        <p className="wt-cash-due">
          <span>{T.amountDue}</span>
          <span className="wt-cash-due-value">{due === null ? T.calculating : T.baht(due)}</span>
        </p>

        {sheet.notice === 'total_changed' && p.status === 'ok' && current && (
          <p className="wt-cash-notice" role="alert">
            {T.totalChanged(p.preview.amountDue)}
          </p>
        )}
        {sheet.notice === 'checked_open' && editing && (
          <p className="wt-cash-notice wt-cash-notice--ok" role="status">
            {T.checkedOpen}
          </p>
        )}

        <label className="wt-sheet-label" htmlFor="wt-cash-input">
          {T.cashReceived}
        </label>
        <div className="wt-cash-row">
          <input
            ref={input}
            id="wt-cash-input"
            className="wt-cash-input"
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="off"
            maxLength={CASH_MAX_DIGITS}
            value={sheet.text}
            disabled={!editing}
            onChange={(e) => onText(cashDigits(e.target.value))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && canConfirm && !stale) onConfirm()
            }}
          />
          <span className="wt-cash-unit">{T.bahtUnit}</span>
        </div>
        <div className="wt-quick" role="group" aria-label={T.cashReceived}>
          <button
            type="button"
            className="wt-quick-btn"
            disabled={!editing || due === null}
            onClick={() => due !== null && onText(String(due))}
          >
            {T.exact}
          </button>
          {QUICK_CASH.map((n) => (
            <button key={n} type="button" className="wt-quick-btn" disabled={!editing} onClick={() => onText(String(n))}>
              {n}
            </button>
          ))}
        </div>

        <div
          className={change.kind === 'short' ? 'wt-change wt-change--short' : 'wt-change'}
          aria-live="polite"
          data-state={change.kind}
        >
          {change.kind === 'short' ? (
            <p className="wt-change-short">{change.text}</p>
          ) : (
            <>
              <p className="wt-change-label">{T.changeHeading}</p>
              <p className={change.kind === 'change' ? 'wt-change-value' : 'wt-change-wait'}>{change.text}</p>
            </>
          )}
          {change.kind === 'failed' && editing && (
            <button type="button" className="wt-btn wt-btn--small" onClick={onRetry}>
              {T.retry}
            </button>
          )}
        </div>

        {sheet.error === 'not_allowed' && (
          <p className="wt-sheet-error" role="alert">
            {T.payNotAllowed}
          </p>
        )}
        {stale && editing && (
          <p className="wt-sheet-error" role="alert">
            {T.payDropped}
          </p>
        )}

        {showUnsure && (
          <div className="wt-unsure" role="alert">
            <p className="wt-unsure-title">{T.payUnsure}</p>
            <p>{T.payUnsureHint}</p>
            <div className="wt-sheet-actions">
              <button type="button" className="wt-btn" onClick={onClose} disabled={sheet.phase === 'checking'}>
                {T.goBack}
              </button>
              <button
                type="button"
                className="wt-btn wt-btn--primary"
                onClick={onCheck}
                disabled={sheet.phase === 'checking'}
                aria-busy={sheet.phase === 'checking'}
              >
                {T.check}
              </button>
            </div>
          </div>
        )}

        {sheet.phase === 'cancelled' && (
          <>
            <p className="wt-sheet-error" role="alert">
              {T.checkedCancelled}
            </p>
            <div className="wt-sheet-actions wt-sheet-actions--one">
              <button type="button" className="wt-btn" onClick={onClose}>
                {T.goBack}
              </button>
            </div>
          </>
        )}

        {(editing || sheet.phase === 'saving') && (
          <div className="wt-sheet-actions">
            <button type="button" className="wt-btn" onClick={onClose} disabled={busy}>
              {T.goBack}
            </button>
            <button
              type="button"
              className="wt-btn wt-btn--primary"
              onClick={onConfirm}
              disabled={!editing || !canConfirm || stale}
              aria-busy={sheet.phase === 'saving'}
            >
              {sheet.phase === 'saving' ? T.saving : cash === null ? T.confirmPayEmpty : T.confirmPay(cash)}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
