import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { Link, matchPath, Outlet, useLocation } from 'react-router'
import { useAuth } from '../auth/auth-context'
import { managerNav, type NavItem } from '../pages/manager-nav'
import { PAGE_TITLE } from '../pages/paths'
import { useWide } from '../waiter/use-wide'
import { Icon } from './icons'
import './manager-bar.css'

// The manager's menu below 1080px: a bar at the bottom of the main pages
// (from 1080px each page has the rail). A layout route around the staff pages
// (AppRoutes), so it stays while the pages change. The pages of one table, a
// bill and an order have none: money and "send" are at the bottom there.

export function ManagerBarLayout() {
  const { state, loadError } = useAuth()
  const { pathname } = useLocation()
  const wide = useWide()
  const items = state.kind === 'signedIn' && !loadError ? managerNav(state.role) : null
  const here = items?.findIndex((i) => matchPath(i.to, pathname)) ?? -1
  return (
    <>
      <Outlet />
      {items && here >= 0 && !wide && <ManagerBar items={items} here={here} />}
    </>
  )
}

function ManagerBar({ items, here }: { items: NavItem[]; here: number }) {
  const [open, setOpen] = useState(false)
  const scrollToTop = useScrollToTop()
  const tabs = items.filter((i) => i.short !== null)
  const more = tabs.length
  const tab = tabs.indexOf(items[here])
  const current = tab < 0 ? more : tab
  const at = open ? more : current
  return (
    <>
      <nav className="nb" aria-label={PAGE_TITLE.manager}>
        <ul className="nb-tabs">
          <li className="nb-slider" aria-hidden="true" style={{ transform: `translateX(${at * 100}%)` }} />
          {tabs.map((item, i) => (
            <li key={item.to}>
              <Link
                className="nb-tab"
                to={item.to}
                // the whole name, where the short one is a part of it
                aria-label={item.label.includes(item.short!) ? item.label : undefined}
                aria-current={i === current ? 'page' : undefined}
                data-on={i === at || undefined}
                onClick={scrollToTop}
              >
                <Icon name={item.icon} />
                {item.short}
              </Link>
            </li>
          ))}
          <li>
            <button
              type="button"
              className="nb-tab"
              aria-haspopup="dialog"
              aria-current={current === more ? 'true' : undefined}
              data-on={at === more || undefined}
              onClick={() => setOpen(true)}
            >
              <Icon name="more" />
              เพิ่มเติม
            </button>
          </li>
        </ul>
      </nav>
      {open && (
        <MoreSheet links={items.filter((i) => i.short === null)} here={items[here].to} onNavigate={scrollToTop} onClose={() => setOpen(false)} />
      )}
    </>
  )
}

/** A modal <dialog>: the browser keeps the focus inside, closes it on Esc and gives the focus back. */
function MoreSheet({
  links,
  here,
  onNavigate,
  onClose,
}: {
  links: NavItem[]
  here: string
  onNavigate: (e: MouseEvent) => void
  onClose: () => void
}) {
  const { displayName, signOut } = useAuth()
  const [signingOut, setSigningOut] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const close = () => dialog.current?.close()

  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal()
  }, [])

  return (
    <dialog
      ref={dialog}
      className="nb-sheet"
      aria-labelledby="nb-sheet-title"
      onClose={onClose}
      onClick={(e) => {
        // the dark part around the sheet
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="nb-sheet-body">
        <h2 id="nb-sheet-title">เพิ่มเติม</h2>
        <p>ผู้ใช้: {displayName ?? '-'}</p>
        {links.map((l) => (
          <Link
            key={l.to}
            className="nb-choice nb-choice--link"
            to={l.to}
            aria-current={l.to === here ? 'page' : undefined}
            onClick={(e) => {
              onNavigate(e)
              close()
            }}
          >
            {l.label}
          </Link>
        ))}
        <button
          type="button"
          className="nb-choice"
          disabled={signingOut}
          onClick={() => {
            setSigningOut(true)
            // Signed out: the guard goes to /login, and the bar with it.
            void signOut().then(() => setSigningOut(false))
          }}
        >
          ออกจากระบบ
        </button>
        <button type="button" className="nb-choice nb-choice--back" onClick={close}>
          กลับ
        </button>
      </div>
    </dialog>
  )
}

/**
 * The bar can be pressed far down a long page; the page it opens starts at its
 * top. Only for its own links: back and forward keep the browser's place.
 */
function useScrollToTop() {
  const { key } = useLocation()
  const pressed = useRef(false)
  useEffect(() => {
    if (pressed.current) window.scrollTo(0, 0)
    pressed.current = false
  }, [key])
  return (e: MouseEvent) => {
    // not when it opens in another tab
    pressed.current = !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
  }
}
