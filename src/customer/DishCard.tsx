import { useLayoutEffect, useRef } from 'react'
import { Link } from 'react-router'
import { MAX_LINE_QUANTITY } from './cart'
import { useOrder, type FromState } from './customer-context'
import type { Dish } from './dish-model'
import { Stepper } from './DishPage'
import type { MenuCard } from './menu-model'
import { newKey } from './new-key'
import { PlaceholderIcon } from './PlaceholderIcon'
import { canQuickAdd, quickAdd, quickLineOf, quickSet } from './quick-add'
import { ADD_TEXT } from './texts'

// One dish on the menu page (a category, or the search results). The picture,
// name and price are one link to the dish page. The "+" is drawn inside that
// link, except for a dish with nothing to choose (quick-add.ts), where it is
// a real button beside the link. Sold out: neither.

/** photo: 'none' = its category is far away, the picture is not loaded yet. */
export type PhotoLoad = 'eager' | 'lazy' | 'none'

export function DishCard({ card, photo, category }: { card: MenuCard; photo: PhotoLoad; category?: string }) {
  const { paths, session } = useOrder()
  if (card.soldOut) {
    return (
      <article className="cm-card" data-sold-out="true">
        <CardBody card={card} photo={photo} category={category} />
      </article>
    )
  }
  const from: FromState = { from: 'menu' }
  const dish = session.dishes.get(card.id)
  const quick = canQuickAdd(dish)
  return (
    <article className="cm-card" data-quick={quick ? 'true' : undefined}>
      <Link className="cm-card-link" to={paths.item(card.id)} state={from}>
        <CardBody card={card} photo={photo} category={category} />
        {!quick && (
          <span className="cm-add" aria-hidden="true">
            +
          </span>
        )}
      </Link>
      {quick && <QuickAdd dish={dish} />}
    </article>
  )
}

function CardBody({ card, photo, category }: { card: MenuCard; photo: PhotoLoad; category?: string }) {
  return (
    <>
      <div className="cm-photo">
        {card.imageUrl === null ? (
          <PlaceholderIcon kind={card.icon} />
        ) : (
          photo !== 'none' && (
            <img
              src={card.imageUrl}
              // inside the card link the name is already read out once
              alt={card.soldOut ? card.name : ''}
              width={640}
              height={640}
              loading={photo}
              decoding="async"
            />
          )
        )}
      </div>
      <div className="cm-card-body">
        <h3 className="cm-card-name">{card.name}</h3>
        {category !== undefined && <span className="cm-card-category">{category}</span>}
        <div className="cm-card-price">
          {card.soldOut || card.price === null ? (
            <span className="cm-badge cm-badge-soldout">หมดแล้ววันนี้</span>
          ) : (
            <>
              <span className="cm-price">{card.price.main}</span>
              {card.price.badge && <span className="cm-badge cm-badge-special">{card.price.badge}</span>}
            </>
          )}
        </div>
      </div>
    </>
  )
}

/** "+", then "− n +" once the dish is in the cart. The total is price_cart's (the cart bar). */
function QuickAdd({ dish }: { dish: Dish }) {
  const { cart, updateCart, announce, paths, defaultDining } = useOrder()
  const line = quickLineOf(cart, dish, defaultDining)
  const area = useRef<HTMLDivElement>(null)
  const pressed = useRef(false)
  const inCart = line !== undefined

  // "+" and the stepper replace each other: the focus goes along.
  useLayoutEffect(() => {
    if (!pressed.current) return
    pressed.current = false
    area.current?.querySelector<HTMLElement>('button:last-of-type')?.focus({ preventScroll: true })
  }, [inCart])

  const add = () => {
    let full = false
    updateCart((c) => {
      const next = quickAdd(c, dish, defaultDining, newKey())
      full = next.result === 'full'
      return next.cart
    })
    pressed.current = !full
    announce(full ? ADD_TEXT.full : ADD_TEXT.added, paths.menu)
  }

  return (
    <div className="cm-quick" ref={area}>
      {line ? (
        <Stepper
          value={line.quantity}
          min={0}
          max={MAX_LINE_QUANTITY}
          label={dish.name}
          onChange={(n) => {
            pressed.current = n <= 0
            updateCart((c) => quickSet(c, line.key, n))
          }}
        />
      ) : (
        <button type="button" className="cm-add" aria-label={`เพิ่ม${dish.name}`} onClick={add}>
          +
        </button>
      )}
    </div>
  )
}
