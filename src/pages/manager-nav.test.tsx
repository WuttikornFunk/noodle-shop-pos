// The manager's one list of pages, the bottom bar of a narrow screen, and that
// no other role has either (renderToString: narrow, no effects). The browser
// part is tests/e2e/manager-nav.e2e.ts.
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { AppRoutes } from '../AppRoutes'
import type { AuthState, Role } from '../auth/access'
import { AuthContext, type AuthContextValue } from '../auth/auth-context'
import { managerNav } from './manager-nav'

vi.mock('../lib/supabase', () => ({ supabase: {} }))

function render(path: string, role: Role | null, loadError = false): string {
  const state: AuthState = { kind: 'signedIn', role }
  const auth: AuthContextValue = {
    state,
    userId: null,
    displayName: 'คนทดสอบ',
    notice: null,
    loadError,
    retry: () => {},
    signOut: async () => {},
    clearNotice: () => {},
  } as AuthContextValue
  return renderToString(
    <AuthContext.Provider value={auth}>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
      </MemoryRouter>
    </AuthContext.Provider>,
  ).replace(/<!-- -->/g, '')
}

const bar = (html: string) => /<nav class="nb"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? null
const words = (html: string) => html.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|')
const MAIN = ['/manager', '/manager/menu', '/manager/export', '/kitchen', '/waiter']

describe('the list', () => {
  it('manager: five pages in this order', () => {
    expect(managerNav('manager')!.map((i) => [i.to, i.label])).toEqual([
      ['/manager', 'ภาพรวม'],
      ['/manager/menu', 'จัดการเมนู'],
      ['/manager/export', 'ส่งออก (CSV)'],
      ['/kitchen', 'หน้าครัว'],
      ['/waiter', 'หน้าเด็กเสิร์ฟ'],
    ])
  })
  it.each(['kitchen', 'waiter', null] as const)('%s: none', (role) => {
    expect(managerNav(role)).toBeNull()
  })
})

describe('the bottom bar', () => {
  it.each(MAIN)('is on %s for the manager, with its own page marked', (path) => {
    const nav = bar(render(path, 'manager'))!
    expect(words(nav)).toBe('|ภาพรวม|เมนู|ครัว|โต๊ะ|เพิ่มเติม|')
    expect([...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1])).toEqual(['/manager', '/manager/menu', '/kitchen', '/waiter'])
    const on = nav.match(/<(?:a|button)[^>]*data-on[\s\S]*?<\/(?:a|button)>/g)!
    expect(on).toHaveLength(1)
    expect(on[0]).toContain('aria-current')
    expect(words(on[0])).toBe({ '/manager': '|ภาพรวม|', '/manager/menu': '|เมนู|', '/manager/export': '|เพิ่มเติม|', '/kitchen': '|ครัว|', '/waiter': '|โต๊ะ|' }[path])
  })

  it.each(['/waiter/table/2', '/waiter/bill/9', '/waiter/table/2/order', '/waiter/table/2/order/cart', '/waiter/takeaway/order'])(
    'is not on %s: money and orders are at the bottom there',
    (path) => expect(bar(render(path, 'manager'))).toBeNull(),
  )

  it('is nowhere for the kitchen and the waiter, and they keep their own header', () => {
    for (const [path, role] of [['/kitchen', 'kitchen'], ['/waiter', 'waiter']] as const) {
      const html = render(path, role)
      expect(bar(html)).toBeNull()
      expect(html).not.toContain('<nav')
      expect(html).not.toContain('<a ')
      expect(html).toContain('คนทดสอบ')
      expect(html).toContain('ออกจากระบบ')
    }
    expect(bar(render('/manager', 'waiter'))).toBeNull()
  })

  it('is not there while the account could not be loaded', () => {
    expect(bar(render('/manager', 'manager', true))).toBeNull()
  })

  it('replaces the name, the links and sign out in the header', () => {
    for (const path of MAIN) {
      const html = render(path, 'manager')
      expect(html, path).not.toContain('ออกจากระบบ')
      expect(html, path).not.toContain('คนทดสอบ')
      expect(html, path).not.toContain('mw-links')
    }
  })
})
