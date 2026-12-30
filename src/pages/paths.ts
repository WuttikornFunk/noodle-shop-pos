import type { Page } from '../auth/access'

export const PAGE_TITLE: Record<Page, string> = {
  kitchen: 'หน้าครัว',
  waiter: 'หน้าเด็กเสิร์ฟ',
  manager: 'หน้าผู้จัดการ',
}

export function pathFor(page: Page): string {
  return `/${page}`
}

/** T2.4: the menu screen under the manager page (same guard as /manager). */
export const MANAGER_MENU = { path: '/manager/menu', label: 'จัดการเมนู' }

/** T9.4: the CSV export screen, same guard. */
export const MANAGER_EXPORT = { path: '/manager/export', label: 'ส่งออก (CSV)' }
