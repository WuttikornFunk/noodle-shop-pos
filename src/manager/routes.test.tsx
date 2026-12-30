// T2.4 part 2: /manager/menu behind the same guard as /manager, and the link to
// it. renderToString runs no effects (and shows the fallback of the lazy page).
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { AppRoutes } from '../AppRoutes'
import type { AuthState } from '../auth/access'
import { AuthContext, type AuthContextValue } from '../auth/auth-context'

vi.mock('../lib/supabase', () => ({ supabase: {} }))

const FORBIDDEN = 'ไม่มีสิทธิ์เข้าหน้านี้'

function render(path: string, role: 'manager' | 'waiter' | 'kitchen' | null): string {
  const state: AuthState = role === null ? { kind: 'signedOut' } : { kind: 'signedIn', role }
  const auth: AuthContextValue = {
    state,
    displayName: 'ผู้จัดการ 1',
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

describe('/manager', () => {
  it('keeps its page and links to "จัดการเมนู"', () => {
    const html = render('/manager', 'manager')
    expect(html).toContain('หน้าผู้จัดการ')
    expect(html).toContain('href="/manager/menu"')
    expect(html).toContain('จัดการเมนู')
  })
})

describe('/manager/menu', () => {
  it('manager -> the page is loading', () => {
    const html = render('/manager/menu', 'manager')
    expect(html).toContain('กำลังโหลด…')
    expect(html).not.toContain(FORBIDDEN)
    expect(html).not.toContain('ออกจากระบบ')
  })

  it.each(['waiter', 'kitchen'] as const)('%s -> "ไม่มีสิทธิ์"', (role) => {
    expect(render('/manager/menu', role)).toContain(FORBIDDEN)
  })

  it('signed out -> nothing of the page', () => {
    expect(render('/manager/menu', null)).not.toContain('จัดการเมนู')
  })
})
