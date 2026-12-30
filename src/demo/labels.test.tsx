import type { ReactNode } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { AuthContext, type AuthContextValue } from '../auth/auth-context'
import { ReceiptPage } from '../customer/ReceiptPage'
import { LoginPage } from '../pages/LoginPage'
import type { TransferState } from '../waiter/transfer'
import { promptPayPayload } from '../lib/promptpay'
import TransferSheet, { QrStep } from '../waiter/TransferSheet'
import { REAL_HOST } from './mode'
import { DEMO_TEXT as T } from './texts'

// Demo P3: the labels of the demo, page by page, and that neither the real
// shop nor a developer's own computer shows any of them. The dish page's
// label, what a press opens and the whole app in a browser:
// tests/e2e/demo-mode.e2e.ts. The notices without a label: notices.test.tsx.

const shown = vi.hoisted(() => ({ transfer: null as unknown, fictional: true }))

vi.mock('../lib/supabase', () => ({ supabase: {} }))
vi.mock('../auth/AuthProvider', () => ({ AuthProvider: ({ children }: { children: ReactNode }) => children }))
vi.mock('../AppRoutes', () => ({ AppRoutes: () => 'THE-PAGES' }))
vi.mock('react-router', async (original) => ({
  ...(await original<typeof import('react-router')>()),
  BrowserRouter: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('../brand', async (original) => ({
  ...(await original<typeof import('../brand')>()),
  get SHOP_IS_FICTIONAL() {
    return shown.fictional
  },
}))
vi.mock('../waiter/use-transfer', () => ({
  useTransfer: () => ({ state: shown.transfer, payloadInvalid: () => {} }),
}))
vi.mock('../customer/use-receipt', () => ({
  useReceipt: () => ({
    state: {
      phase: 'ready',
      receipt: { paidAt: '2026-12-06T07:32:00+00:00', method: 'cash', total: 205, items: [] },
    },
    retry: () => {},
  }),
}))

const URLS = { demo: 'https://demo.example', real: `https://${REAL_HOST}`, local: 'http://localhost:54321' }
type Mode = keyof typeof URLS
const use = (mode: Mode) => vi.stubEnv('VITE_SUPABASE_URL', URLS[mode])
afterEach(() => {
  vi.unstubAllEnvs()
  shown.fictional = true
})

const auth: AuthContextValue = {
  state: { kind: 'signedOut' },
  displayName: null,
  notice: null,
  loadError: false,
  retry: () => {},
  signOut: async () => {},
  clearNotice: () => {},
}
const page = (node: ReactNode) =>
  renderToString(
    <AuthContext.Provider value={auth}>
      <MemoryRouter>{node}</MemoryRouter>
    </AuthContext.Provider>,
  )

function transfer(state: TransferState, offline = false): string {
  shown.transfer = state
  return page(
    <TransferSheet billId={1} title="โต๊ะ 1" offline={offline} onClose={() => {}} onCash={() => {}} onPaid={() => {}} reload={() => {}} />,
  )
}

const preview = { amountDue: 205, recipient: { kind: 'mobile', value: '0000000000' } } as const
const QR: [string, TransferState, boolean][] = [
  ['the QR', { phase: 'qr', preview, notice: null }, false],
  ['the QR after "ตรวจสอบ"', { phase: 'qr', preview, notice: 'checked_open' }, false],
  ['the QR while offline', { phase: 'qr', preview, notice: null }, true],
]
/** The QR as it is once the warning in front of it was accepted. */
function qrStep(state: TransferState, offline: boolean): string {
  if (state.phase !== 'qr') throw new Error('not a QR state')
  const qr = promptPayPayload(state.preview.recipient, state.preview.amountDue)
  if (!qr.ok) throw new Error('no payload')
  return page(
    <QrStep payload={qr.payload} preview={state.preview} notice={state.notice} offline={offline} onClose={() => {}} onReceived={() => {}} />,
  )
}
const CONFIRM: TransferState[] = [
  { phase: 'confirming', preview },
  { phase: 'saving', preview },
]

describe('the texts', () => {
  it('are the agreed ones', () => {
    expect(T).toMatchObject({
      qr: 'QR ตัวอย่าง ห้ามโอน',
      confirm: 'ร้านตัวอย่าง ไม่มีการตรวจเงินเข้า',
      receipt: 'ตัวอย่าง ไม่ใช่หลักฐานการชำระเงิน',
      note: 'อย่าใส่ข้อมูลส่วนตัว ผู้อื่นเห็นได้',
      login: 'ขอบัญชีทดลองได้จากเจ้าของผลงาน',
      noFakeNumber: 'ยังไม่ได้ตั้งเลขพร้อมเพย์ตัวอย่าง จึงไม่แสดง QR',
    })
  })
})

describe('demo mode', () => {
  it('nothing is put around the pages', () => {
    use('demo')
    expect(renderToString(<App />)).toBe('THE-PAGES')
  })

  it.each(QR)('%s: the label is in the QR frame, right before the QR', (_label, state, offline) => {
    use('demo')
    const html = qrStep(state, offline)
    expect(html).toMatch(new RegExp(`<div class="wt-qr-frame[^"]*"><p class="[^"]*">${T.qr}</p><svg class="wt-qr"`))
  })

  it.each(CONFIRM.map((s) => [s.phase, s] as const))('%s: says that no money is checked', (_label, state) => {
    use('demo')
    expect(transfer(state)).toContain(T.confirm)
  })

  it('no fake number is set: says so, without a QR', () => {
    use('demo')
    const html = transfer({ phase: 'blocked', reason: 'not_configured' })
    expect(html).toContain(T.noFakeNumber)
    expect(html).not.toContain('<svg')
  })

  it('the receipt and the login page', () => {
    use('demo')
    expect(page(<ReceiptPage />)).toContain(T.receipt)
    expect(page(<LoginPage />)).toContain(T.login)
  })
})

describe.each(['real', 'local'] as const)('%s mode shows no demo label', (mode) => {
  it('on any page', () => {
    use(mode)
    shown.fictional = mode === 'local'
    const html = [
      renderToString(<App />),
      ...QR.map(([, state, offline]) => transfer(state, offline)),
      ...CONFIRM.map((state) => transfer(state)),
      transfer({ phase: 'blocked', reason: 'not_configured' }),
      page(<ReceiptPage />),
      page(<LoginPage />),
    ]
    expect(html[0]).toContain('THE-PAGES')
    for (const text of Object.values(T)) expect(html.filter((h) => h.includes(text))).toEqual([])
    expect(html.join('')).not.toContain('demo-')
  })
})

describe('the third guard: the real database with the invented brand', () => {
  it('the app stops at an error page', () => {
    use('real')
    const html = renderToString(<App />)
    expect(html).not.toContain('THE-PAGES')
    expect(html).toContain('role="alert"')
    expect(html).not.toContain(REAL_HOST)
  })
  it('with the real brand the app opens', () => {
    use('real')
    shown.fictional = false
    expect(renderToString(<App />)).toContain('THE-PAGES')
  })
})
