// T9.4 part 3: /manager/export behind the same guard as /manager, and the link to
// it. renderToString runs no effects (and shows the fallback of the lazy page).
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { AppRoutes } from '../AppRoutes'
import type { AuthState } from '../auth/access'
import { AuthContext, type AuthContextValue } from '../auth/auth-context'
import { managerNav } from '../pages/manager-nav'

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

describe('/manager links to the export', () => {
  it('"ส่งออก (CSV)" is behind "เพิ่มเติม" on a narrow screen, the menu link still there', () => {
    const html = render('/manager', 'manager')
    expect(html).toMatch(/<button[^>]*>(?:(?!<\/button>).)*เพิ่มเติม<\/button>/)
    expect(html).toContain('href="/manager/menu"')
    expect(managerNav('manager')).toContainEqual(
      expect.objectContaining({ to: '/manager/export', label: 'ส่งออก (CSV)', short: null }),
    )
  })
})

describe('/manager/export', () => {
  it('manager -> the page is loading', () => {
    const html = render('/manager/export', 'manager')
    expect(html).toContain('กำลังโหลด…')
    expect(html).not.toContain(FORBIDDEN)
    expect(html).not.toContain('ออกจากระบบ')
  })

  it.each(['waiter', 'kitchen'] as const)('%s -> "ไม่มีสิทธิ์"', (role) => {
    expect(render('/manager/export', role)).toContain(FORBIDDEN)
  })

  it('signed out -> nothing of the page', () => {
    expect(render('/manager/export', null)).not.toContain('ส่งออก')
  })
})
