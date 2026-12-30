import type { RefObject } from 'react'
import { Link } from 'react-router'
import { SHOP_MASCOT } from '../brand'
import { liveOf, useRetryWhileCannotConnect } from './live'
import { useNewOrderTables } from './new-orders-context'
import { freeTables, orderPath } from './order'
import { CannotConnect, Dropped, LiveBadge, Loading } from './parts'
import { parseTables, tableCards, type TablesDoc } from './tables'
import { takeawaySection } from './takeaway'
import { WAITER_TEXT as T } from './texts'
import { rpcData, useWaiterData, type Fetched } from './use-waiter-data'
import type { WaiterNavProps } from './WaiterWide'

// The table cards, "+ เปิดห่อกลับ" and "โต๊ะว่าง": the page /waiter, and on a
// wide screen the middle part of /waiter and /waiter/table/:tableId.

async function fetchTables(): Promise<Fetched<TablesDoc>> {
  const doc = parseTables(await rpcData('waiter_get_tables'))
  return doc ? { ok: true, data: doc, notFound: false } : { ok: false }
}

export function TablesList({
  nav,
  greet,
  selected,
  openButton,
  onOpenTakeaway,
}: {
  /** the user and sign out in the header; null = they are in the menu around the page */
  nav: WaiterNavProps | null
  /** who to greet over the cards; undefined = no greeting (narrow) */
  greet?: string | null
  /** the table whose bill is beside the cards */
  selected: number | null
  openButton: RefObject<HTMLButtonElement | null>
  onOpenTakeaway: () => void
}) {
  const live = useWaiterData('waiter-tables', 'all', fetchTables)
  useRetryWhileCannotConnect(live.screen, live.reload)
  const stale = live.screen.kind === 'board' && live.screen.stale
  const cards = live.data ? tableCards(live.data) : []
  const free = live.data ? freeTables(live.data) : []
  const takeaway = live.data ? takeawaySection(live.data) : null
  const withNewOrder = useNewOrderTables()

  return (
    <div className="wt-tables">
      <header className="wt-header">
        <div className="wt-header-main">
          {/* the wide screen has the cartoon in the rail and the greeting */}
          {greet === undefined && <img className="wt-mascot" src={SHOP_MASCOT} alt="" width={46} height={46} />}
          <h1 className="wt-title">{T.title}</h1>
          <LiveBadge live={liveOf(live.screen)} />
        </div>
        {nav && (
          <div className="wt-header-side">
            {nav.displayName && <span className="wt-user">{nav.displayName}</span>}
            <button type="button" className="wt-signout" onClick={nav.onSignOut} disabled={nav.signingOut}>
              {T.signOut}
            </button>
          </div>
        )}
      </header>
      {/* The bill beside the cards has the same banner: said once. */}
      {stale && selected === null && <Dropped updatedAt={live.updatedAt} />}
      {live.screen.kind === 'connecting' && <Loading />}
      {live.screen.kind === 'cannotConnect' && <CannotConnect onRetry={live.reload} />}
      {live.screen.kind === 'board' && live.data && (
        <main className={stale ? 'wt-main wt-main--stale' : 'wt-main'} aria-busy={stale}>
          {greet !== undefined && (
            <div className="wt-hello">
              <span className="wt-hello-shapes" aria-hidden="true" />
              <img className="wt-hello-mascot" src={SHOP_MASCOT} alt="" width={150} height={150} />
              <p>
                <strong>{T.greeting(greet)}</strong>
                <span>{T.greetingCount(cards.length)}</span>
              </p>
            </div>
          )}
          <h2 className="wt-heading">{T.tablesHeading(cards.length)}</h2>
          {cards.length === 0 ? (
            <p className="wt-empty">{T.noTables}</p>
          ) : (
            <ul className="wt-cards">
              {cards.map((c) => (
                <li key={c.tableId}>
                  <Link
                    className={withNewOrder.has(c.tableId) ? 'wt-card wt-card--new' : 'wt-card'}
                    to={`/waiter/table/${c.tableId}`}
                    aria-label={c.name}
                    aria-describedby={withNewOrder.has(c.tableId) ? `wt-new-${c.tableId}` : undefined}
                    aria-current={c.tableId === selected ? 'page' : undefined}
                    data-table-id={c.tableId}
                  >
                    <span className="wt-card-head">
                      <span className="wt-card-name">{c.name}</span>
                      {c.takeawayTag && <span className="wt-tag wt-tag--takeaway">{T.takeaway}</span>}
                      <span className="wt-card-total">{c.totalText}</span>
                    </span>
                    <span className="wt-card-mid">
                      <span className="wt-card-what">
                        {c.label && (
                          <>
                            <span className="wt-card-label">{c.label}</span>
                            {' · '}
                          </>
                        )}
                        <span className="wt-card-dishes">
                          {c.dishesText}
                          {c.cancelledText && <span className="wt-card-cancelled"> · {c.cancelledText}</span>}
                        </span>
                      </span>
                      {c.chips.length > 0 && (
                        <span className="wt-chips">
                          {c.chips.map((chip) => (
                            <span key={chip.status} className={`wt-chip wt-chip--${chip.status}`}>
                              {chip.text}
                            </span>
                          ))}
                        </span>
                      )}
                    </span>
                    <span className="wt-card-time">
                      {c.timeText}
                      <span className="wt-card-arrow" aria-hidden="true">
                        ›
                      </span>
                    </span>
                    {withNewOrder.has(c.tableId) && (
                      <span id={`wt-new-${c.tableId}`} className="wt-tag wt-tag--new">
                        {T.newOrderTag}
                      </span>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {free.length > 0 && (
            <section className="wt-free" aria-labelledby="wt-free-h">
              {/* Not .wt-heading: the T7.1 e2e reads that one heading. */}
              <h2 id="wt-free-h" className="wt-subheading">
                {T.freeHeading(free.length)}
              </h2>
              <ul className="wt-free-grid">
                {free.map((t) => (
                  <li key={t.tableId}>
                    {/* The label is never the bare table name (T7.1 e2e: a free table has no link with that name). */}
                    <Link className="wt-free-btn" to={orderPath(t.tableId)} aria-label={T.freeAria(t.name)}>
                      <span className="wt-free-name">{t.name}</span>
                      <span className="wt-free-go">
                        {T.orderFood} <span aria-hidden="true">›</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {takeaway && (
            <section className="wt-takeaway" aria-labelledby="wt-takeaway-h">
              {/* Not .wt-subheading: the T7.2 e2e reads that one heading (10.10 ข้อ 5). */}
              <h2 id="wt-takeaway-h" className="wt-takeaway-heading">
                {T.takeawayHeading(takeaway.free, takeaway.total)}
              </h2>
              <button
                type="button"
                ref={openButton}
                className="wt-takeaway-open"
                aria-label={T.openTakeawayAria}
                disabled={takeaway.free === 0}
                onClick={onOpenTakeaway}
              >
                {T.openTakeaway}
              </button>
              {takeaway.free === 0 && <p className="wt-takeaway-full">{T.takeawayFullHint(takeaway.total)}</p>}
            </section>
          )}
        </main>
      )}
    </div>
  )
}
