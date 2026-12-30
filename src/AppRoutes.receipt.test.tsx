import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { AuthState } from './auth/access'
import { AuthContext, type AuthContextValue } from './auth/auth-context'
import { AppRoutes } from './AppRoutes'

// (T5.2 header, copied) /t/:token is the customer's page. It is public: it must render the
// same whether nobody is logged in or a staff member is still logged in on
// this browser, and never send the visitor to /login or a staff page.
//
// renderToString runs no effects, so the page shows its loading skeleton and
// <Navigate> does nothing; a redirecting route renders no menu skeleton.
// The Supabase client is replaced: no request is ever made here.
vi.mock('./lib/supabase', () => ({ supabase: {} }))

const SKELETON = 'กำลังโหลดเมนู'

function render(path: string, state: AuthState): string {
  const auth: AuthContextValue = {
    state,
    displayName: null,
    notice: null,
    loadError: false,
    retry: () => {},
    signOut: async () => {},
    clearNotice: () => {},
  }
  return renderToString(
    <AuthContext.Provider value={auth}>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
      </MemoryRouter>
    </AuthContext.Provider>,
  )
}


// T8.1: /r/:token is the receipt page. Public like /t/:token: the same page
// whoever is (or is not) logged in; never the login page or a staff page.
// renderToString runs no effects: the page shows its first state, and a
// malformed token never reaches any request (the client is an empty object).
describe('/r/:token is public', () => {
  const RECEIPT_TOKEN = 'fedcba9876543210fedcba9876543210'

  it.each<[string, AuthState]>([
    ['nobody logged in', { kind: 'signedOut' }],
    ['session still loading', { kind: 'loading' }],
    ['a manager logged in', { kind: 'signedIn', role: 'manager' }],
    ['a kitchen user logged in', { kind: 'signedIn', role: 'kitchen' }],
    ['a waiter logged in', { kind: 'signedIn', role: 'waiter' }],
  ])('%s -> the receipt page (loading)', (_label, state) => {
    const html = render(`/r/${RECEIPT_TOKEN}`, state)
    expect(html).toContain('กำลังโหลด')
    expect(html).not.toContain(SKELETON)
  })

  it('never shows the token on the page', () => {
    expect(render(`/r/${RECEIPT_TOKEN}`, { kind: 'signedOut' })).not.toContain(RECEIPT_TOKEN)
  })

  it('a malformed token is "not found" at once, without a request', () => {
    const html = render('/r/NOT-A-TOKEN', { kind: 'signedOut' })
    expect(html).toContain('ไม่พบใบเสร็จ')
    expect(html).not.toContain('NOT-A-TOKEN')
  })
})
