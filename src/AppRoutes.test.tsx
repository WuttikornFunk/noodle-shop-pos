import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { AuthState } from './auth/access'
import { AuthContext, type AuthContextValue } from './auth/auth-context'
import { AppRoutes } from './AppRoutes'

// T5.2: /t/:token is the customer's page. It is public: it must render the
// same whether nobody is logged in or a staff member is still logged in on
// this browser, and never send the visitor to /login or a staff page.
//
// renderToString runs no effects, so the page shows its loading skeleton and
// <Navigate> does nothing; a redirecting route renders no menu skeleton.
// The Supabase client is replaced: no request is ever made here.
vi.mock('./lib/supabase', () => ({ supabase: {} }))

const TOKEN = '0123456789abcdef0123456789abcdef'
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

describe('/t/:token is public', () => {
  it.each<[string, AuthState]>([
    ['nobody logged in', { kind: 'signedOut' }],
    ['session still loading', { kind: 'loading' }],
    ['a manager logged in', { kind: 'signedIn', role: 'manager' }],
    ['a kitchen user logged in', { kind: 'signedIn', role: 'kitchen' }],
    ['a waiter logged in', { kind: 'signedIn', role: 'waiter' }],
    ['logged in without a role', { kind: 'signedIn', role: null }],
  ])('%s -> the customer menu page', (_label, state) => {
    const html = render(`/t/${TOKEN}`, state)
    expect(html).toContain(SKELETON)
  })

  it('never shows the token on the page', () => {
    expect(render(`/t/${TOKEN}`, { kind: 'signedOut' })).not.toContain(TOKEN)
  })

  it('control: a staff page with nobody logged in does not render the customer page', () => {
    expect(render('/kitchen', { kind: 'signedOut' })).not.toContain(SKELETON)
  })
})
