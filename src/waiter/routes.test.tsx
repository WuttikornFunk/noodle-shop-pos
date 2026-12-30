import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { AuthState } from '../auth/access'
import { AuthContext, type AuthContextValue } from '../auth/auth-context'
import { AppRoutes } from '../AppRoutes'

// T7.1: /waiter (table cards) and /waiter/table/:tableId (one table).
// waiter and manager may open them; kitchen gets "ไม่มีสิทธิ์" (access.ts).
// Q8: when the account cannot be loaded (no network) the waiter pages show
// the same "ยังเชื่อมต่อไม่ได้" page as the kitchen, trying again by itself.
//
// renderToString runs no effects: no request is made (the Supabase client
// is replaced), the screens show their first state.
vi.mock('../lib/supabase', () => ({ supabase: {} }))

const FORBIDDEN = 'ไม่มีสิทธิ์เข้าหน้านี้'

function render(path: string, state: AuthState, loadError = false): string {
  const auth: AuthContextValue = {
    state,
    displayName: 'เด็กเสิร์ฟ 1',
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

const waiter: AuthState = { kind: 'signedIn', role: 'waiter' }
const manager: AuthState = { kind: 'signedIn', role: 'manager' }
const kitchen: AuthState = { kind: 'signedIn', role: 'kitchen' }

describe('/waiter: the table cards', () => {
  it.each([
    ['waiter', waiter],
    ['manager', manager],
  ])('%s -> the waiter screen (loading first)', (_l, state) => {
    const html = render('/waiter', state)
    expect(html).toContain('data-page="waiter-tables"')
    expect(html).toContain('เด็กเสิร์ฟ')
    expect(html).toContain('กำลังโหลด…')
    expect(html).not.toContain(FORBIDDEN)
  })

  it('kitchen -> "ไม่มีสิทธิ์"', () => {
    const html = render('/waiter', kitchen)
    expect(html).toContain(FORBIDDEN)
    expect(html).not.toContain('data-page="waiter-tables"')
  })

  it('signed out -> no waiter screen (sent to /login)', () => {
    expect(render('/waiter', { kind: 'signedOut' })).not.toContain('data-page')
  })
})

describe('/waiter/table/:tableId: one table', () => {
  it.each([
    ['waiter', waiter],
    ['manager', manager],
  ])('%s -> the table page (loading first) with a link back', (_l, state) => {
    const html = render('/waiter/table/5', state)
    expect(html).toContain('data-page="waiter-table"')
    expect(html).toContain('‹ ทุกโต๊ะ')
    expect(html).toContain('href="/waiter"')
    expect(html).toContain('กำลังโหลด…')
    expect(html).not.toContain(FORBIDDEN)
  })

  it('kitchen -> "ไม่มีสิทธิ์"', () => {
    const html = render('/waiter/table/5', kitchen)
    expect(html).toContain(FORBIDDEN)
    expect(html).not.toContain('data-page="waiter-table"')
  })

  it('signed out -> no table page', () => {
    expect(render('/waiter/table/5', { kind: 'signedOut' })).not.toContain('data-page')
  })

  it.each(['abc', '0', '-1', '1.5', '99999999999999999999'])('"%s" is not a table id -> "ไม่พบโต๊ะนี้" (no request)', (id) => {
    const html = render(`/waiter/table/${id}`, waiter)
    expect(html).toContain('data-page="waiter-table"')
    expect(html).toContain('ไม่พบโต๊ะนี้')
  })
})

describe('T7.2: /waiter/table/:tableId/order (menu, dish, cart)', () => {
  const PATHS = ['/waiter/table/5/order', '/waiter/table/5/order/item/3', '/waiter/table/5/order/cart']

  it.each(PATHS.flatMap((p) => [[p, 'waiter', waiter] as const, [p, 'manager', manager] as const]))(
    '%s as %s -> the order page (loading first, a link back)',
    (path, _l, state) => {
      const html = render(path, state)
      expect(html).toContain('data-page="waiter-order"')
      expect(html).toContain('กำลังโหลด…')
      expect(html).toContain('href="/waiter/table/5"')
      expect(html).not.toContain(FORBIDDEN)
      // never the customer's pages (no token, no QR texts)
      expect(html).not.toContain('QR')
    },
  )

  it.each(PATHS)('%s as kitchen -> "ไม่มีสิทธิ์"', (path) => {
    const html = render(path, kitchen)
    expect(html).toContain(FORBIDDEN)
    expect(html).not.toContain('data-page="waiter-order"')
  })

  it.each(PATHS)('%s signed out -> no order page', (path) => {
    expect(render(path, { kind: 'signedOut' })).not.toContain('data-page')
  })

  it.each(['abc', '0', '-1', '1.5', '99999999999999999999'])('"%s" is not a table id -> "ไม่พบโต๊ะนี้" (no request)', (id) => {
    const html = render(`/waiter/table/${id}/order`, waiter)
    expect(html).toContain('data-page="waiter-order"')
    expect(html).toContain('ไม่พบโต๊ะนี้')
    expect(html).toContain('href="/waiter"')
  })

  it('the account cannot be loaded -> the same "ยังเชื่อมต่อไม่ได้" page', () => {
    const html = render('/waiter/table/5/order', { kind: 'loading' }, true)
    expect(html).toContain('ยังเชื่อมต่อไม่ได้')
    expect(html).toContain('เด็กเสิร์ฟ')
  })
})

describe('the account cannot be loaded (Q8: the same page as the kitchen)', () => {
  it.each(['/waiter', '/waiter/table/5'])('%s -> "ยังเชื่อมต่อไม่ได้" with the waiter title, not the old error page', (path) => {
    const html = render(path, { kind: 'loading' }, true)
    expect(html).toContain('ยังเชื่อมต่อไม่ได้')
    expect(html).toContain('ตรวจสอบอินเทอร์เน็ตของเครื่องนี้ ระบบกำลังลองใหม่เอง')
    expect(html).toContain('เด็กเสิร์ฟ')
    expect(html).not.toContain('โหลดข้อมูลบัญชีไม่สำเร็จ')
  })

  it('control: the kitchen page keeps its own title', () => {
    const html = render('/kitchen', { kind: 'loading' }, true)
    expect(html).toContain('ยังเชื่อมต่อไม่ได้')
    expect(html).toContain('>ครัว<')
  })

  it('control: the manager page keeps the old error page', () => {
    expect(render('/manager', { kind: 'loading' }, true)).toContain('โหลดข้อมูลบัญชีไม่สำเร็จ')
  })
})

describe('T7.3: /waiter/takeaway/order (a new takeaway: menu, dish, cart)', () => {
  const PATHS = ['/waiter/takeaway/order', '/waiter/takeaway/order/item/3', '/waiter/takeaway/order/cart']

  it.each(PATHS.flatMap((p) => [[p, 'waiter', waiter] as const, [p, 'manager', manager] as const]))(
    '%s as %s -> the takeaway order shell, not "ไม่มีสิทธิ์" (no name yet: no customer page, no QR)',
    (path, _l, state) => {
      const html = render(path, state)
      expect(html).toContain('data-page="waiter-takeaway"')
      expect(html).not.toContain(FORBIDDEN)
      expect(html).not.toContain('QR')
      // never a table id 0 page
      expect(html).not.toContain('/waiter/table/0')
    },
  )

  it.each(PATHS)('%s as kitchen -> "ไม่มีสิทธิ์"', (path) => {
    const html = render(path, kitchen)
    expect(html).toContain(FORBIDDEN)
    expect(html).not.toContain('data-page="waiter-takeaway"')
  })

  it.each(PATHS)('%s signed out -> no page', (path) => {
    expect(render(path, { kind: 'signedOut' })).not.toContain('data-page')
  })

  it('/waiter/table/0 is still "ไม่พบโต๊ะนี้" (0 is never a table)', () => {
    expect(render('/waiter/table/0', waiter)).toContain('ไม่พบโต๊ะนี้')
  })
})

describe('T7.5: /waiter/bill/:billId (the bill page after taking money)', () => {
  it.each([
    ['waiter', waiter],
    ['manager', manager],
  ])('%s -> the bill page (loading first) with a link back', (_l, state) => {
    const html = render('/waiter/bill/9', state)
    expect(html).toContain('data-page="waiter-bill"')
    expect(html).toContain('‹ ทุกโต๊ะ')
    expect(html).toContain('href="/waiter"')
    expect(html).toContain('กำลังโหลด…')
    expect(html).not.toContain(FORBIDDEN)
  })

  it('kitchen -> "ไม่มีสิทธิ์"', () => {
    const html = render('/waiter/bill/9', kitchen)
    expect(html).toContain(FORBIDDEN)
    expect(html).not.toContain('data-page="waiter-bill"')
  })

  it('signed out -> no bill page', () => {
    expect(render('/waiter/bill/9', { kind: 'signedOut' })).not.toContain('data-page')
  })

  it.each(['abc', '0', '-1', '1.5', '01', '99999999999999999999'])('"%s" is not a bill id -> "ไม่พบบิลนี้" (no request)', (id) => {
    const html = render(`/waiter/bill/${id}`, waiter)
    expect(html).toContain('data-page="waiter-bill"')
    expect(html).toContain('ไม่พบบิลนี้')
    expect(html).toContain('href="/waiter"')
    expect(html).not.toContain('กำลังโหลด…')
  })

  it('the account cannot be loaded -> the same "ยังเชื่อมต่อไม่ได้" page', () => {
    const html = render('/waiter/bill/9', { kind: 'loading' }, true)
    expect(html).toContain('ยังเชื่อมต่อไม่ได้')
    expect(html).toContain('เด็กเสิร์ฟ')
  })
})
