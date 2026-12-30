// Pieces shared by the customer pages (T5.2 menu, T5.3b dish and cart).

import type { ReactNode } from 'react'
import { SHOP_LOGO, SHOP_NAME } from '../brand'
import { PRICE_TEXT } from './texts'
import type { PriceView } from './use-price'

export function Logo() {
  return <img className="cm-logo" src={SHOP_LOGO.src} alt={SHOP_NAME} width={SHOP_LOGO.width} height={SHOP_LOGO.height} />
}

/** The cream "คุณนั่ง" box; null = still loading (placeholder box). */
export function SeatBox({ tableName }: { tableName: string | null }) {
  if (tableName === null) return <div className="cm-bone-seat" />
  return (
    <p className="cm-seat">
      <span className="cm-seat-label">คุณนั่ง</span>
      <span className="cm-seat-name">{tableName}</span>
    </p>
  )
}

/** tableName: the name, null = still loading (placeholder box), undefined = no box (message screens). action: a small button beside the box. */
export function Header({ tableName, action }: { tableName: string | null | undefined; action?: ReactNode }) {
  return (
    <header className="cm-header">
      <div className="cm-header-inner">
        <Logo />
        {action}
        {tableName !== undefined && <SeatBox tableName={tableName} />}
      </div>
    </header>
  )
}

export function Message({
  text,
  onRetry,
  action,
}: {
  text: string
  onRetry?: () => void
  action?: ReactNode
}) {
  return (
    <>
      <Header tableName={undefined} />
      <main className="cm-page cm-message">
        <p className="cm-message-text" role="alert">
          {text}
        </p>
        {onRetry && (
          <button type="button" className="cm-button" onClick={onRetry}>
            ลองใหม่
          </button>
        )}
        {action}
      </main>
    </>
  )
}

export function BackIcon() {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
      <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Line icons (stroke, currentColor), drawn only: the button carries the label. */
export function PencilIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path
        d="M4 20h4L19 9a2.1 2.1 0 0 0-4-4L4 16v4zM13.5 6.5l4 4"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function TrashIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path
        d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * A money figure from price_cart (rule D3), or its state. `ready` gets the
 * price and returns the figure; while loading / failed no number is shown.
 */
export function PriceStatus({
  view,
  ready,
  className,
}: {
  view: PriceView
  ready: (view: Extract<PriceView, { status: 'ready' }>) => ReactNode
  className?: string
}) {
  switch (view.status) {
    case 'idle':
      return null
    case 'loading':
      return <span className={`cm-price-wait ${className ?? ''}`}>{PRICE_TEXT.loading}</span>
    case 'failed':
      return (
        <button type="button" className={`cm-price-retry ${className ?? ''}`} onClick={view.retry}>
          {PRICE_TEXT.failed}
        </button>
      )
    case 'ready':
      return <>{ready(view)}</>
  }
}
