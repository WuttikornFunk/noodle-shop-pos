import { useState } from 'react'
import { Link } from 'react-router'
import { SHOP_MASCOT, SHOP_NAME } from '../brand'
import { Icon, type RailIcon } from './icons'
import './staff-rail.css'

// The left part of a staff screen from 1080px: the shop, the links the page
// was given (it decides which ones this role has), who is signed in, and sign
// out. It knows no role and no address of its own.

export type RailItem = { to: string; label: string; icon: RailIcon }

export type StaffRailProps = {
  label: string
  items: RailItem[]
  /** the link of the page on screen */
  current: number
  /** 'true': a page under that link, not the link's own */
  currentKind: 'page' | 'true'
  displayName: string | null
  signOutLabel: string
  onSignOut: () => void
  signingOut: boolean
}

export function StaffRail(props: StaffRailProps) {
  const { items, current, displayName } = props
  // The highlight slides to the link under the pointer or the focus, and back.
  const [over, setOver] = useState<number | null>(null)
  const at = over ?? current
  return (
    <nav className="wv" aria-label={props.label}>
      <span className="wv-shop">
        <img src={SHOP_MASCOT} alt={SHOP_NAME} width={58} height={58} />
      </span>
      <ul className="wv-links" onPointerLeave={() => setOver(null)} onBlur={() => setOver(null)}>
        <li
          className="wv-slider"
          aria-hidden="true"
          style={{ transform: `translateY(calc(${at} * (100% + var(--wv-gap))))` }}
        />
        {items.map((item, i) => (
          <li key={item.to}>
            <Link
              className="wv-link"
              to={item.to}
              aria-current={i === current ? props.currentKind : undefined}
              data-on={i === at || undefined}
              onPointerEnter={() => setOver(i)}
              onFocus={() => setOver(i)}
            >
              <Icon name={item.icon} />
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
      <div className="wv-foot">
        {displayName && <span className="wv-user">{displayName}</span>}
        <button type="button" className="wv-out" onClick={props.onSignOut} disabled={props.signingOut}>
          <Icon name="signOut" />
          {props.signOutLabel}
        </button>
      </div>
    </nav>
  )
}
