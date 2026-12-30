// T7.1 / T7.4: one round of a bill and its dishes, moved from
// WaiterScreen.tsx in T7.5 so the bill page (/waiter/bill/:billId) shows
// the same rounds read only. With onCancel (the table page) every active
// dish has "ยกเลิก" and a round with 2+ active dishes "ยกเลิกทั้งรอบ";
// without it (the bill page) there are no buttons.

import { formatClock } from '../kitchen/clock'
import { activeItems, canCancelRound, itemTitle, kitchenStarted, roundFullyCancelled, roundHeading, type WaiterItem, type WaiterRound } from './table'
import { WAITER_TEXT as T } from './texts'
import type { CancelTarget } from './use-cancel'

const STATUS_TEXT = { pending: T.pending, cooking: T.cooking, done: T.done } as const

/** One round; without onCancel it is read only (the bill page: no cancel buttons). */
export function Round({
  round,
  onCancel,
}: {
  round: WaiterRound
  onCancel?: (t: CancelTarget, opener: HTMLElement | null) => void
}) {
  const allCancelled = roundFullyCancelled(round)
  const started = kitchenStarted(round)
  return (
    <section className="wt-round" aria-label={`รอบที่ ${round.round}`} data-order-id={round.orderId}>
      <header className="wt-round-head">
        <h2 className="wt-round-title">{roundHeading(round)}</h2>
        <span className={`wt-status wt-status--${round.kitchenStatus}`}>{STATUS_TEXT[round.kitchenStatus]}</span>
        {allCancelled && <span className="wt-tag wt-tag--cancelled">{T.roundCancelled}</span>}
      </header>
      <ul className={onCancel ? 'wt-items wt-items--cancel' : 'wt-items'}>
        {round.items.map((item) => (
          <Item
            key={item.orderItemId}
            item={item}
            onCancel={
              onCancel
                ? (opener) =>
                    onCancel(
                      {
                        kind: 'item',
                        orderItemId: item.orderItemId,
                        title: itemTitle(item),
                        quantity: item.quantity,
                        kitchenStarted: started,
                      },
                      opener,
                    )
                : undefined
            }
          />
        ))}
      </ul>
      {onCancel && canCancelRound(round) && (
        <div className="wt-round-actions">
          <button
            type="button"
            className="wt-btn wt-btn--danger-outline"
            onClick={(e) =>
              onCancel(
                {
                  kind: 'order',
                  orderId: round.orderId,
                  round: round.round,
                  titles: activeItems(round).map((i) => `${itemTitle(i)} × ${i.quantity}`),
                  kitchenStarted: started,
                },
                e.currentTarget,
              )
            }
          >
            {T.cancelRound}
          </button>
        </div>
      )}
    </section>
  )
}

function Item({ item, onCancel }: { item: WaiterItem; onCancel?: (opener: HTMLElement) => void }) {
  const c = item.cancelled
  return (
    <li className={c ? 'wt-item wt-item--cancelled' : 'wt-item'} data-item-id={item.orderItemId}>
      <span className="wt-qty">× {item.quantity}</span>
      <div className="wt-dish">
        <p className="wt-dish-line">
          <span className="wt-dish-name">{itemTitle(item)}</span>
          {c && <span className="wt-tag wt-tag--cancelled">{T.cancelledTag}</span>}
          {item.dining === 'takeaway' && <span className="wt-tag wt-tag--takeaway">{T.takeaway}</span>}
        </p>
        {item.options.length > 0 && <p className="wt-options">{item.options.join(' · ')}</p>}
        {item.note && (
          <p className="wt-note">
            {T.note}: {item.note}
          </p>
        )}
        {c && (
          <div className="wt-cancel-info">
            <p className="wt-cancel-reason">{T.cancelledReason(c.reason)}</p>
            <p className="wt-cancel-by">{T.cancelledBy(c.byName, formatClock(c.at))}</p>
            {c.afterCooking && <span className="wt-tag wt-tag--after">{T.afterCooking}</span>}
          </div>
        )}
      </div>
      <div className="wt-item-side">
        <span className="wt-line-total">{item.lineTotal}</span>
        {!c && onCancel && (
          <button type="button" className="wt-btn wt-btn--small wt-btn--danger-soft" onClick={(e) => onCancel(e.currentTarget)}>
            {T.cancel}
          </button>
        )}
      </div>
    </li>
  )
}
