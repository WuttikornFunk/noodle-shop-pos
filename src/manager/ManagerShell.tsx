import type { ReactNode } from 'react'
import type { NavItem } from '../pages/manager-nav'
import { PAGE_TITLE } from '../pages/paths'
import { StaffRail } from '../staff-ui/StaffRail'
import './shell.css'

// What is around the manager's pages and the manager's kitchen. From 1080px:
// the white frame of the waiter screen with the rail on the left. Narrow:
// nothing (the menu is ManagerBar, at the bottom). The page stays mounted when
// a tablet is turned: nothing typed is lost, and the kitchen goes on.
// Part of the main bundle: no data and no figures here.

export function ManagerShell({
  wide,
  here,
  items,
  kitchen = false,
  displayName,
  onSignOut,
  signingOut,
  children,
}: {
  wide: boolean
  /** the path of the page on screen */
  here: string
  items: NavItem[]
  /** the kitchen screen has its own styles (.kb), not the staff ones (.wt) */
  kitchen?: boolean
  displayName: string | null
  onSignOut: () => void
  signingOut: boolean
  children: ReactNode
}) {
  return (
    <div className={kitchen ? 'mw' : 'wt mw'} data-wide={wide || undefined}>
      {wide && (
        <StaffRail
          label={PAGE_TITLE.manager}
          items={items}
          current={items.findIndex((i) => i.to === here)}
          currentKind="page"
          displayName={displayName}
          signOutLabel="ออกจากระบบ"
          onSignOut={onSignOut}
          signingOut={signingOut}
        />
      )}
      <div key={here} className="mw-page">
        {children}
      </div>
    </div>
  )
}
