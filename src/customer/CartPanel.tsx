import { useLayoutEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import { MAX_LINE_QUANTITY, setLineQuantity, totalDishes, type CartLine } from './cart'
import { lineName, removeForUndo, restoreRemoved, type Removed } from './cart-undo'
import { useOrder, type SendUi } from './customer-context'
import { canOrderDish } from './dish-model'
import { Stepper } from './DishPage'
import { lineDetails } from './line-details'
import { PencilIcon, PriceStatus, TrashIcon } from './parts'
import type { PricedLine } from './price-cart'
import { reasonText, refusedText } from './reason-text'
import { PRICE_TEXT, SEND_TEXT } from './texts'
import type { PriceView } from './use-price'
import type { SendView } from './use-send-order'

// The cart itself: the lines, the total and the send button. The cart page
// (CartPage) and the cart beside the menu (header.aside) are both this.
//
// Rule D3: each line's price and the total are price_cart's (one request
// for the whole cart, shared with the menu's cart bar). Lines price_cart
// refuses are marked, with the reason in Thai.
// T5.4b: "ส่งออเดอร์" sends the cart (use-send-order.ts, called by whoever
// shows this); its messages sit just above the button.

export function CartPanel({
  sender,
  onEdit,
  onMore,
}: {
  sender: SendView
  onEdit: (line: CartLine) => void
  /** "+ สั่งอย่างอื่นเพิ่ม"; omitted = the menu is on the same screen, and has the page's <main> */
  onMore?: () => void
}) {
  const { session, cart, cartPrice, updateCart, announce, sendUi } = useOrder()
  const { pathname } = useLocation()
  const ui = sendUi ?? CUSTOMER_SEND_UI
  const Main = onMore ? 'main' : 'div'

  // Remove, then offer "เลิกทำ" for about 5 seconds. Each removal replaces
  // the offer, so undo only brings back the latest one (cart-undo.ts).
  const remove = (key: string) => {
    let removed: Removed | null = null
    updateCart((c) => {
      const result = removeForUndo(c, key)
      removed = result.removed
      return result.cart
    })
    const gone = removed as Removed | null
    if (!gone) return
    announce(`ลบ${lineName(gone.line.display)}แล้ว`, pathname, {
      label: 'เลิกทำ',
      run: () => updateCart((c) => restoreRemoved(c, gone)),
    })
  }

  const priced = cartPrice.status === 'ready' ? cartPrice.price.lines : null
  const bad = priced ? priced.filter((l) => !l.ok).length : 0
  const sending = sender.phase.kind === 'sending'

  // Room under the last line for the fixed bottom bar, which grows with a
  // send message.
  const bar = useRef<HTMLDivElement>(null)
  const [barHeight, setBarHeight] = useState<number | null>(null)
  useLayoutEffect(() => {
    if (bar.current) setBarHeight(bar.current.offsetHeight)
  }, [sender.phase, cart.length])

  return (
    <>
      {/* While sending, the lines cannot be changed (the cart sent is the cart shown). */}
      <Main className="cm-page cc-page" inert={sending} aria-busy={sending || undefined}>
        {bad > 0 && (
          <p className="cc-alert" role="alert">
            มี {bad} รายการที่สั่งไม่ได้ ลบหรือแก้ก่อนส่งออเดอร์
          </p>
        )}
        <ul className="cc-lines">
          {cart.map((line, i) => (
            <li key={line.key}>
              <Line
                line={line}
                priced={priced ? priced[i] : null}
                view={cartPrice}
                canEdit={canEdit(session.dishes.get(line.item_id))}
                onEdit={() => onEdit(line)}
                onQuantity={(q) => updateCart((c) => setLineQuantity(c, line.key, q))}
                onRemove={() => remove(line.key)}
              />
            </li>
          ))}
        </ul>
        {onMore && (
          <button type="button" className="cc-more" onClick={onMore}>
            + สั่งอย่างอื่นเพิ่ม
          </button>
        )}
      </Main>
      <div
        className="cm-bottom-space cc-bottom-space"
        style={barHeight !== null ? { height: barHeight } : undefined}
      />
      <div className="cm-bottombar" ref={bar}>
        <div className="cm-bottombar-inner cc-bar">
          <div className="cc-sum">
            <span className="cc-count">รวม {totalDishes(cart)} ชิ้น</span>
            <PriceStatus
              view={cartPrice}
              className="cc-total-status"
              ready={({ price }) => <span className="cc-total">{price.total} บาท</span>}
            />
          </div>
          {ui.message ? ui.message(sender) : <SendMessage sender={sender} />}
          <p className="cc-hint">{ui.hint}</p>
          <button
            type="button"
            className="cm-button cc-send"
            disabled={!sender.canPress}
            aria-busy={sending || undefined}
            onClick={sender.send}
          >
            {sending ? ui.sending : sender.phase.kind === 'unsure' ? ui.resend : ui.send}
          </button>
        </div>
      </div>
    </>
  )
}

/** T7.2: the customer's send texts (the waiter passes its own through useOrder). */
const CUSTOMER_SEND_UI: SendUi = {
  send: SEND_TEXT.send,
  sending: SEND_TEXT.sending,
  resend: SEND_TEXT.send,
  hint: 'ส่งแล้วเข้าครัวทันที · ชำระเงินกับพนักงานเมื่อทานเสร็จ',
  message: null,
}

/** The result of the last press. Errors: the red bar (role alert); the wait: role status. */
function SendMessage({ sender }: { sender: SendView }) {
  const { phase } = sender
  switch (phase.kind) {
    case 'refused':
      return (
        <p className="cc-alert cc-send-msg" role="alert">
          <strong>{SEND_TEXT.refused}</strong> {refusedText(phase.code)}
        </p>
      )
    case 'unsure':
      return (
        <p className="cc-alert cc-send-msg" role="alert">
          {SEND_TEXT.unsure}
        </p>
      )
    case 'table_blocked':
      return (
        <p className="cc-alert cc-send-msg" role="alert">
          {SEND_TEXT.tableBlocked}
        </p>
      )
    case 'too_soon':
      // Read out once (the first figure), not again every second.
      return (
        <p className="cc-wait cc-send-msg" role="status">
          <span aria-hidden="true">{SEND_TEXT.wait(sender.waitSeconds)}</span>
          <span className="cm-visually-hidden">{SEND_TEXT.wait(phase.seconds)}</span>
        </p>
      )
    default:
      return null
  }
}

function canEdit(dish: Parameters<typeof canOrderDish>[0] | undefined): boolean {
  return dish !== undefined && canOrderDish(dish)
}

function Line({
  line,
  priced,
  view,
  canEdit,
  onEdit,
  onQuantity,
  onRemove,
}: {
  line: CartLine
  priced: PricedLine | null
  view: PriceView
  canEdit: boolean
  onEdit: () => void
  onQuantity: (q: number) => void
  onRemove: () => void
}) {
  const name = lineName(line.display)
  const refused = priced !== null && !priced.ok
  const d = line.display
  return (
    <article className="cc-line" data-refused={refused ? 'true' : undefined}>
      <div className="cc-line-top">
        <h2 className="cc-name">
          <span className="cc-item">{d.itemName}</span>
          {d.variantName && <span className="cc-variant"> {d.variantName}</span>}
        </h2>
        <LinePrice view={view} priced={priced} />
      </div>
      {refused && <p className="cc-reason">{reasonText(priced.reason)}</p>}
      {d.options.length > 0 && (
        <ul className="cc-options">
          {lineDetails(d.options).map((row, i) => (
            <li key={i} className="cc-option">
              <span>{row.text}</span>
              {row.price && <span className="cc-option-price">{row.price}</span>}
            </li>
          ))}
        </ul>
      )}
      {line.note && <p className="cc-note">“{line.note}”</p>}
      <p>
        <span className="cc-dining" data-dining={line.dining}>
          {line.dining === 'takeaway' ? 'ห่อกลับ' : 'ทานที่ร้าน'}
        </span>
      </p>
      <div className="cc-line-actions">
        {refused ? (
          <span className="cc-qty-text">{line.quantity} ชิ้น</span>
        ) : (
          <Stepper value={line.quantity} min={1} max={MAX_LINE_QUANTITY} label="จำนวน" small onChange={onQuantity} />
        )}
        <span className="cc-links">
          {canEdit && (
            <button type="button" className="cc-icon" aria-label={`แก้ไข ${name}`} onClick={onEdit}>
              <PencilIcon />
            </button>
          )}
          <button type="button" className="cc-icon cc-icon-remove" aria-label={`ลบ ${name}`} onClick={onRemove}>
            <TrashIcon />
          </button>
        </span>
      </div>
    </article>
  )
}

function LinePrice({ view, priced }: { view: PriceView; priced: PricedLine | null }) {
  if (view.status === 'loading') return <span className="cc-line-wait">{PRICE_TEXT.loading}</span>
  if (view.status === 'failed') return <span className="cc-line-wait">คำนวณไม่สำเร็จ</span>
  if (priced && priced.ok) return <span className="cc-line-price">{priced.lineTotal} บาท</span>
  return null
}
