// T7.1 / T7.2: pieces shared by the waiter pages (the cards, the table
// page and the order pages): the header of a table page, the live badge,
// and the loading / "ยังเชื่อมต่อไม่ได้" / "ไม่พบโต๊ะนี้" screens (section 5).

import { Link } from 'react-router'
import { formatClock } from '../kitchen/clock'
import { WAITER_TEXT as T } from './texts'

export function LiveBadge({ live }: { live: boolean | null }) {
  if (live === null) return null
  return (
    <span className={live ? 'wt-live wt-live--on' : 'wt-live wt-live--off'}>
      <span className="wt-live-dot" aria-hidden="true" />
      {live ? T.live : T.offline}
    </span>
  )
}

/** 'div': beside another part, which has the page's <main>. */
type MainTag = 'main' | 'div'

export function Loading({ as: Main = 'main' }: { as?: MainTag } = {}) {
  return (
    <Main className="wt-center">
      <p className="wt-big wt-big--muted" role="status">
        {T.loading}
      </p>
    </Main>
  )
}

export function CannotConnect({ onRetry, as: Main = 'main' }: { onRetry: () => void; as?: MainTag }) {
  return (
    <Main className="wt-center">
      <p className="wt-big" role="alert">
        {T.cannotConnect}
      </p>
      <p className="wt-hint">{T.cannotConnectHint}</p>
      <button type="button" className="wt-retry" onClick={onRetry}>
        {T.retry}
      </button>
    </Main>
  )
}

export function NotFound({ text = T.tableNotFound, as: Main = 'main' }: { text?: string; as?: MainTag } = {}) {
  return (
    <Main className="wt-center">
      <p className="wt-big">{text}</p>
      <Link className="wt-retry" to="/waiter">
        {T.backToTables}
      </Link>
    </Main>
  )
}

/** beside: the tables are on the same screen: no way back, and not the page's h1. */
export function TableHeader({ title, live, beside = false }: { title: string | null; live: boolean | null; beside?: boolean }) {
  const Title = beside ? 'h2' : 'h1'
  return (
    <header className="wt-header wt-header--table">
      {!beside && (
        <Link className="wt-back" to="/waiter">
          {T.back}
        </Link>
      )}
      {title && <Title className="wt-title wt-title--table">{title}</Title>}
      <LiveBadge live={live} />
    </header>
  )
}

// Moved from WaiterScreen.tsx (T7.5): shared with the bill page (liveOf and
// the retry hook are in live.ts).
export function Dropped({ updatedAt }: { updatedAt: number | null }) {
  return (
    <div className="wt-banner" role="alert">
      <p className="wt-banner-text">{T.dropped}</p>
      {updatedAt !== null && <p className="wt-banner-time">{T.lastUpdated(formatClock(updatedAt))}</p>}
    </div>
  )
}
