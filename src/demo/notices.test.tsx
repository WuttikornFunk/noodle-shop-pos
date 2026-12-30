import type { ReactNode } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CustomerTokenContext, OrderContext, type OrderContextValue } from '../customer/customer-context'
import { NoteBox } from '../customer/DishPage'
import { Header } from '../customer/parts'
import { SentPage } from '../customer/SentPage'
import type { TransferState } from '../waiter/transfer'
import TransferSheet from '../waiter/TransferSheet'
import { DemoAbout, DemoFirstDishNotice } from './DemoNotices'
import { REAL_HOST } from './mode'
import { DEMO_TEXT as T } from './texts'

// The notices that took the place of the bar on every page: shown when the
// person does something, not all the time. What a press does, the 5 seconds
// and the place on the screen: tests/e2e/demo-mode.e2e.ts.

const shown = vi.hoisted(() => ({ transfer: null as unknown }))
vi.mock('../lib/supabase', () => ({ supabase: {} }))
vi.mock('../waiter/use-transfer', () => ({
  useTransfer: () => ({ state: shown.transfer, payloadInvalid: () => {} }),
}))

const URLS = { demo: 'https://demo.example', real: `https://${REAL_HOST}`, local: 'http://localhost:54321' }
const use = (mode: keyof typeof URLS) => vi.stubEnv('VITE_SUPABASE_URL', URLS[mode])
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const order = {
  session: { tableName: 'โต๊ะ 2', dishes: new Map() },
  cart: [],
  paths: { menu: '/t/x' },
  sent: { rows: [], orderTotal: 60, shownTotal: 60 },
} as unknown as OrderContextValue

const page = (node: ReactNode) =>
  renderToString(
    <MemoryRouter>
      <CustomerTokenContext value="x">
        <OrderContext value={order}>{node}</OrderContext>
      </CustomerTokenContext>
    </MemoryRouter>,
  )

function transfer(state: TransferState): string {
  shown.transfer = state
  return page(
    <TransferSheet billId={1} title="โต๊ะ 1" offline={false} onClose={() => {}} onCash={() => {}} onPaid={() => {}} reload={() => {}} />,
  )
}
const QR: TransferState = {
  phase: 'qr',
  preview: { amountDue: 205, recipient: { kind: 'mobile', value: '0000000000' } },
  notice: null,
}
const header = <Header tableName="โต๊ะ 2" action={<DemoAbout />} />
const note = (value: string) => page(<NoteBox value={value} onChange={() => {}} />)

describe('the texts', () => {
  it('are the agreed ones', () => {
    expect(T).toMatchObject({
      about: 'ร้านตัวอย่าง ลองสั่งได้เต็มที่ ไม่มีอาหารและไม่เก็บเงินจริง',
      sent: 'ร้านตัวอย่าง จะไม่มีอาหารมาเสิร์ฟ',
      warnTitle: 'ห้ามโอนเงินจริง',
      warnText: 'ร้านตัวอย่าง QR นี้ใช้ดูขั้นตอนเท่านั้น',
      warnAccept: 'เข้าใจแล้ว ดู QR',
    })
  })
  it('none of them says "เดโม"', () => {
    expect(Object.values(T).filter((text) => text.includes('เดโม'))).toEqual([])
  })
})

describe('demo mode', () => {
  beforeEach(() => use('demo'))

  it('the menu header has a closed "i" button', () => {
    const html = page(header)
    expect(html).toMatch(/<button[^>]*aria-label="เกี่ยวกับร้านตัวอย่าง"/)
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain(T.about)
  })

  it('a header that is not given the button has none', () => {
    expect(page(<Header tableName="โต๊ะ 2" />)).not.toContain('<button')
  })

  it('the first-dish notice waits, empty, as a status', () => {
    const html = page(<DemoFirstDishNotice />)
    expect(html).toContain('role="status"')
    expect(html).not.toContain(T.about)
  })

  it('the sent page says that no food comes', () => {
    expect(page(<SentPage />)).toContain(T.sent)
  })

  it('the transfer sheet warns first: no QR, nothing to record the money with', () => {
    const html = transfer(QR)
    for (const text of [T.warnTitle, T.warnText, T.warnAccept, T.warnCancel]) expect(html).toContain(text)
    expect(html).not.toContain('<svg')
    expect(html).not.toContain('ได้รับเงินแล้ว')
  })

  it.each(['not_configured', 'zero', 'too_large', 'bad_recipient'] as const)('blocked (%s): the reason, no warning', (reason) => {
    const html = transfer({ phase: 'blocked', reason })
    expect(html).toContain('wt-transfer-blocked')
    expect(html).not.toContain(T.warnTitle)
  })

  it('the note: read out from the start, seen once there is a text', () => {
    for (const [value, className] of [['', 'cm-visually-hidden'], ['ไม่เผ็ด', 'demo-note']]) {
      const html = note(value)
      const id = new RegExp(`<p class="${className}" id="([^"]+)">${T.note}</p>`).exec(html)?.[1]
      expect(id, className).toBeTruthy()
      expect(/aria-describedby="([^"]+)"/.exec(html)?.[1].split(' ')).toContain(id)
    }
  })
})

describe.each(['real', 'local'] as const)('%s mode', (mode) => {
  it('shows none of it, and the QR at once', () => {
    use(mode)
    const html = [page(header), page(<DemoFirstDishNotice />), page(<SentPage />), transfer(QR), note(''), note('ไม่เผ็ด')]
    for (const text of Object.values(T)) expect(html.filter((h) => h.includes(text))).toEqual([])
    expect(html.join('')).not.toContain('demo')
    expect(html[0]).toBe(page(<Header tableName="โต๊ะ 2" />))
    expect(html[1]).toBe('')
    expect(html[3]).toContain('<svg class="wt-qr"')
    expect(html[3]).toContain('ได้รับเงินแล้ว')
  })
})

describe('once per tab', () => {
  /** A freshly loaded page (the module's own memory is new) in a tab. */
  async function load(storage: unknown) {
    vi.resetModules()
    if (storage === 'refused') {
      vi.stubGlobal('window', {
        get sessionStorage() {
          throw new Error('SecurityError')
        },
      })
    } else vi.stubGlobal('window', { sessionStorage: storage })
    return (await import('./first-dish')).claimFirstDishNotice
  }
  function tab() {
    const map = new Map<string, string>()
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) }
  }

  it('the first time only, also after a reload; another tab has its own', async () => {
    const one = tab()
    const claim = await load(one)
    expect([claim(), claim()]).toEqual([true, false])
    expect((await load(one))()).toBe(false)
    expect((await load(tab()))()).toBe(true)
  })

  it('storage that throws breaks nothing: once per page load', async () => {
    const claim = await load('refused')
    expect([claim(), claim()]).toEqual([true, false])
    const full = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError') } }
    const claimFull = await load(full)
    expect([claimFull(), claimFull()]).toEqual([true, false])
  })
})
