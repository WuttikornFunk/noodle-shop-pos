import { canAccess, type Page, type Role } from '../auth/access'
import type { RailIcon } from '../staff-ui/icons'
import { MANAGER_EXPORT, MANAGER_MENU, PAGE_TITLE, pathFor } from './paths'

// The one list of the manager's pages: the rail of every page from 1080px
// (StaffRail) and the bar at the bottom below that (ManagerBar) both read it.

export type NavItem = {
  to: string
  label: string
  icon: RailIcon
  /** the name in the bar; null: it is behind "เพิ่มเติม" there */
  short: string | null
}

const ITEMS: (NavItem & { page: Page })[] = [
  { page: 'manager', to: pathFor('manager'), label: 'ภาพรวม', short: 'ภาพรวม', icon: 'report' },
  { page: 'manager', to: MANAGER_MENU.path, label: MANAGER_MENU.label, short: 'เมนู', icon: 'menu' },
  { page: 'manager', to: MANAGER_EXPORT.path, label: MANAGER_EXPORT.label, short: null, icon: 'export' },
  { page: 'kitchen', to: pathFor('kitchen'), label: PAGE_TITLE.kitchen, short: 'ครัว', icon: 'kitchen' },
  { page: 'waiter', to: pathFor('waiter'), label: PAGE_TITLE.waiter, short: 'โต๊ะ', icon: 'tables' },
]

/** null: this role has only its own page, and no menu. Which pages: canAccess only. */
export function managerNav(role: Role | null): NavItem[] | null {
  return canAccess(role, 'manager') ? ITEMS.filter((i) => canAccess(role, i.page)) : null
}
