// Demo P3c: the look of the staff pages that had none (/manager, no permission,
// account not loaded, no role, loading). Only the look: the links, their names,
// the texts and who may open what are as before (manager/routes.test.tsx,
// waiter/routes.test.tsx). The browser part is tests/e2e/staff-pages.e2e.ts.
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { AppRoutes } from '../AppRoutes'
import type { AuthState } from '../auth/access'
import { AuthContext, NO_ROLE_MESSAGE, type AuthContextValue } from '../auth/auth-context'

vi.mock('../lib/supabase', () => ({ supabase: {} }))

function render(path: string, state: AuthState, loadError = false): string {
  const auth: AuthContextValue = {
    state,
    displayName: 'ผู้จัดการ 1',
    notice: null,
    loadError,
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

const manager: AuthState = { kind: 'signedIn', role: 'manager' }
const kitchen: AuthState = { kind: 'signedIn', role: 'kitchen' }
const links = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/g)].map((m) => [m[1], m[2].replace(/<span aria-hidden="true"[^>]*>.*?<\/span>/g, '').replace(/<[^>]+>/g, '')])

describe('every one of these pages wears the shop header and the staff colours', () => {
  it.each([
    ['no permission', '/manager', kitchen, false, 'ไม่มีสิทธิ์เข้าหน้านี้'],
    ['account not loaded', '/manager', { kind: 'loading' }, true, 'โหลดข้อมูลบัญชีไม่สำเร็จ'],
    ['account not loaded, on /', '/', { kind: 'loading' }, true, 'โหลดข้อมูลบัญชีไม่สำเร็จ'],
    ['no role', '/manager', { kind: 'signedIn', role: null }, false, NO_ROLE_MESSAGE],
    ['loading', '/manager', { kind: 'loading' }, false, 'กำลังโหลด…'],
    ['loading, on /', '/', { kind: 'loading' }, false, 'กำลังโหลด…'],
  ] as [string, string, AuthState, boolean, string][])('%s', (_name, path, state, loadError, text) => {
    const html = render(path, state, loadError)
    expect(html).toContain(text)
    expect(html).toContain('class="wt sp"')
    expect(html).toContain('wt-header')
    expect(html).toContain('/brand/mascot.svg')
  })
})

describe('what did not change', () => {
  it('/manager: the links of the bar at the bottom (export is in "เพิ่มเติม")', () => {
    expect(links(render('/manager', manager))).toEqual([
      ['/manager', 'ภาพรวม'],
      ['/manager/menu', 'เมนู'],
      ['/kitchen', 'ครัว'],
      ['/waiter', 'โต๊ะ'],
    ])
  })

  it('no permission: one way out, to the own page', () => {
    expect(links(render('/manager', kitchen))).toEqual([['/kitchen', 'กลับไปหน้าครัว']])
  })
})
