// Which staff page each role may open (T1.4).
//
// This is UX only: it decides what the web app shows. The real security
// boundary is RLS in the database (T1.3). The role passed in here must come
// from rpc('my_role') on every app load / login, never from user_metadata,
// localStorage or the URL.

export type Role = 'kitchen' | 'waiter' | 'manager'
export type Page = 'kitchen' | 'waiter' | 'manager'

export const PAGES: readonly Page[] = ['kitchen', 'waiter', 'manager']

const ALLOWED_PAGES: Record<Role, readonly Page[]> = {
  kitchen: ['kitchen'],
  waiter: ['waiter'],
  manager: ['kitchen', 'waiter', 'manager'],
}

const HOME_PAGE: Record<Role, Page> = {
  kitchen: 'kitchen',
  waiter: 'waiter',
  manager: 'manager',
}

export function canAccess(role: Role | null, page: Page): boolean {
  if (role === null) return false
  return ALLOWED_PAGES[role].includes(page)
}

export function homePageFor(role: Role): Page {
  return HOME_PAGE[role]
}

export type AuthState =
  | { kind: 'loading' }
  | { kind: 'signedOut' }
  | { kind: 'signedIn'; role: Role | null }

export type PageGuard =
  | { kind: 'loading' }
  | { kind: 'toLogin' }
  | { kind: 'noRole' }
  | { kind: 'forbidden'; home: Page }
  | { kind: 'allowed' }

export type RootGuard =
  | { kind: 'loading' }
  | { kind: 'toLogin' }
  | { kind: 'noRole' }
  | { kind: 'toHome'; home: Page }

export function guardPage(state: AuthState, page: Page): PageGuard {
  if (state.kind === 'loading') return { kind: 'loading' }
  if (state.kind === 'signedOut') return { kind: 'toLogin' }
  if (state.role === null) return { kind: 'noRole' }
  if (!canAccess(state.role, page)) return { kind: 'forbidden', home: homePageFor(state.role) }
  return { kind: 'allowed' }
}

export function guardRoot(state: AuthState): RootGuard {
  if (state.kind === 'loading') return { kind: 'loading' }
  if (state.kind === 'signedOut') return { kind: 'toLogin' }
  if (state.role === null) return { kind: 'noRole' }
  return { kind: 'toHome', home: homePageFor(state.role) }
}

/** Narrows the raw value from rpc('my_role') to a Role, or null for anything else. */
export function parseRole(value: unknown): Role | null {
  return value === 'kitchen' || value === 'waiter' || value === 'manager' ? value : null
}
