import { describe, expect, it } from 'vitest'
import { canAccess, guardPage, guardRoot, homePageFor, parseRole } from './access'

// Page access is UX only. The real security boundary is RLS in the database
// (T1.3). Table from the T1.4 issue (owner decision):
//   kitchen -> kitchen page only
//   waiter  -> waiter page only
//   manager -> every page (kitchen, waiter, manager)

describe('canAccess: every role x page pair', () => {
  it.each([
    ['kitchen', 'kitchen', true],
    ['kitchen', 'waiter', false],
    ['kitchen', 'manager', false],
    ['waiter', 'kitchen', false],
    ['waiter', 'waiter', true],
    ['waiter', 'manager', false],
    ['manager', 'kitchen', true],
    ['manager', 'waiter', true],
    ['manager', 'manager', true],
  ] as const)('%s on %s page -> %s', (role, page, expected) => {
    expect(canAccess(role, page)).toBe(expected)
  })
})

describe('canAccess: no role (not staff / inactive)', () => {
  it.each(['kitchen', 'waiter', 'manager'] as const)('null role is denied the %s page', (page) => {
    expect(canAccess(null, page)).toBe(false)
  })
})

describe('homePageFor', () => {
  it('sends kitchen to the kitchen page', () => {
    expect(homePageFor('kitchen')).toBe('kitchen')
  })

  it('sends waiter to the waiter page', () => {
    expect(homePageFor('waiter')).toBe('waiter')
  })

  it('sends manager to the manager page', () => {
    expect(homePageFor('manager')).toBe('manager')
  })
})

describe('guardPage: what a staff page shows for the current auth state', () => {
  it('waits while the session or role is still loading', () => {
    expect(guardPage({ kind: 'loading' }, 'kitchen')).toEqual({ kind: 'loading' })
  })

  it('sends a logged-out visitor to /login', () => {
    expect(guardPage({ kind: 'signedOut' }, 'kitchen')).toEqual({ kind: 'toLogin' })
  })

  it('shows "no access to the system" when logged in but my_role() is null', () => {
    expect(guardPage({ kind: 'signedIn', role: null }, 'kitchen')).toEqual({ kind: 'noRole' })
  })

  it('shows "no access to this page" with the way home when the role cannot open the page', () => {
    expect(guardPage({ kind: 'signedIn', role: 'kitchen' }, 'waiter')).toEqual({
      kind: 'forbidden',
      home: 'kitchen',
    })
  })

  it('shows the page when the role may open it', () => {
    expect(guardPage({ kind: 'signedIn', role: 'manager' }, 'kitchen')).toEqual({ kind: 'allowed' })
  })
})

describe('guardRoot: where "/" goes', () => {
  it('waits while loading', () => {
    expect(guardRoot({ kind: 'loading' })).toEqual({ kind: 'loading' })
  })

  it('sends a logged-out visitor to /login', () => {
    expect(guardRoot({ kind: 'signedOut' })).toEqual({ kind: 'toLogin' })
  })

  it('shows "no access to the system" for a null role', () => {
    expect(guardRoot({ kind: 'signedIn', role: null })).toEqual({ kind: 'noRole' })
  })

  it.each([
    ['kitchen', 'kitchen'],
    ['waiter', 'waiter'],
    ['manager', 'manager'],
  ] as const)('sends %s to the %s page', (role, home) => {
    expect(guardRoot({ kind: 'signedIn', role })).toEqual({ kind: 'toHome', home })
  })
})

describe('parseRole: value returned by rpc my_role()', () => {
  it.each(['kitchen', 'waiter', 'manager'] as const)('accepts %s', (value) => {
    expect(parseRole(value)).toBe(value)
  })

  it.each([null, undefined, '', 'admin', 'Manager', 1, {}])('treats %j as no role', (value) => {
    expect(parseRole(value)).toBeNull()
  })
})
