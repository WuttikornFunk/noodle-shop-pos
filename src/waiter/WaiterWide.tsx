import { useMatch } from 'react-router'
import type { NavItem } from '../pages/manager-nav'
import { StaffRail, type RailItem } from '../staff-ui/StaffRail'
import { WAITER_TEXT as T } from './texts'

// The left part of the wide screen (docs/design/waiter-ui.md 16.1): the pages
// StaffPage gives for this role, who is signed in, and sign out.

export type WaiterNavProps = {
  displayName: string | null
  /** the manager's list (manager-nav.ts); empty: only the tables, as the waiter has */
  links: NavItem[]
  onSignOut: () => void
  signingOut: boolean
}

const TABLES: RailItem[] = [{ to: '/waiter', label: T.navTables, icon: 'tables' }]

export function WaiterNav({ displayName, links, onSignOut, signingOut }: WaiterNavProps) {
  const home = useMatch('/waiter') !== null
  const items = links.length > 0 ? links : TABLES
  return (
    <StaffRail
      label={T.navLabel}
      items={items}
      current={items.findIndex((i) => i.to === '/waiter')}
      currentKind={home ? 'page' : 'true'}
      displayName={displayName}
      signOutLabel={T.signOut}
      onSignOut={onSignOut}
      signingOut={signingOut}
    />
  )
}
