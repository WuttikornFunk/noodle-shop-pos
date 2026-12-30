import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { classifyBillResult, parseBill, type BillState } from './bill'
import { BILL_POLL_MS, shouldPollBill, startBillPoll } from './bill-poll'
import { PaidCard } from './PaidCard'

// T7.7 part 3 (C14): the "receipt" key of customer_get_bill, the "ชำระแล้ว" card
// and the 20-second poll of the bill page (Q11ข).

const TOKEN = '0123456789abcdef0123456789abcdef'
const PAID_AT = '2026-12-07T07:32:00+00:00' // 14:32 in the shop
const RECEIPT = { token: TOKEN, paid_at: PAID_AT }

describe('parseBill: receipt', () => {
  it('no open bill, just paid', () => {
    expect(parseBill({ bill: null, receipt: RECEIPT })).toEqual({ bill: null, receipt: { token: TOKEN, paidAt: PAID_AT } })
  })

  const bad: [string, unknown][] = [
    ['the key is missing (an older database)', { bill: null }],
    ['undefined', { bill: null, receipt: undefined }],
    ['a string', { bill: null, receipt: TOKEN }],
    ['an array', { bill: null, receipt: [RECEIPT] }],
    ['false', { bill: null, receipt: false }],
    ['an empty object', { bill: null, receipt: {} }],
    ['no token', { bill: null, receipt: { paid_at: PAID_AT } }],
    ['no paid_at', { bill: null, receipt: { token: TOKEN } }],
    ['token 31 characters', { bill: null, receipt: { ...RECEIPT, token: TOKEN.slice(1) } }],
    ['token 33 characters', { bill: null, receipt: { ...RECEIPT, token: `${TOKEN}0` } }],
    ['token upper case', { bill: null, receipt: { ...RECEIPT, token: TOKEN.toUpperCase() } }],
    ['token not hex', { bill: null, receipt: { ...RECEIPT, token: 'g'.repeat(32) } }],
    ['token with a path', { bill: null, receipt: { ...RECEIPT, token: `../${TOKEN.slice(3)}` } }],
    ['token a number', { bill: null, receipt: { ...RECEIPT, token: 7 } }],
    ['paid_at not a time', { bill: null, receipt: { ...RECEIPT, paid_at: 'today' } }],
    ['paid_at a number', { bill: null, receipt: { ...RECEIPT, paid_at: 1 } }],
    ['one key more', { bill: null, receipt: { ...RECEIPT, total: 25 } }],
    ['a bad bill beside a good receipt', { bill: 'x', receipt: RECEIPT }],
  ]
  it.each(bad)('is not an answer, so no link: %s', (_name, data) => {
    expect(parseBill(data)).toBeNull()
    expect(classifyBillResult({ data, error: null })).toEqual({ kind: 'failed' })
  })
})

describe('PaidCard', () => {
  const render = (paidAt = PAID_AT) =>
    renderToString(
      <MemoryRouter>
        <PaidCard receipt={{ token: TOKEN, paidAt }} />
      </MemoryRouter>,
    )

  it('says "ชำระแล้ว · HH:MM" in the shop time', () => {
    expect(render()).toContain('ชำระแล้ว · 14:32')
  })

  it('"ดูใบเสร็จ" is a link inside the app to /r/:token', () => {
    expect(render()).toMatch(new RegExp(`<a [^>]*href="/r/${TOKEN}"[^>]*>ดูใบเสร็จ</a>`))
  })

  it('the token is nowhere but in that href', () => {
    expect(render().split(TOKEN)).toHaveLength(2)
  })
})

describe('shouldPollBill', () => {
  const ready = (receipt: { token: string; paidAt: string } | null): BillState => ({
    phase: 'ready',
    answer: { bill: null, receipt },
    updatedAt: 1,
    stale: false,
    refreshing: false,
  })

  it('polls while loading, after a failed load and with no receipt yet', () => {
    expect(shouldPollBill({ phase: 'loading' })).toBe(true)
    expect(shouldPollBill({ phase: 'failed' })).toBe(true)
    expect(shouldPollBill(ready(null))).toBe(true)
  })

  it('stops with a receipt, and with a QR that does not work', () => {
    expect(shouldPollBill(ready({ token: TOKEN, paidAt: PAID_AT }))).toBe(false)
    expect(shouldPollBill({ phase: 'invalid' })).toBe(false)
  })
})

describe('startBillPoll', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function fakeDoc(visibilityState = 'visible') {
    const listeners = new Set<() => void>()
    return {
      visibilityState,
      listeners,
      addEventListener: (_type: 'visibilitychange', fn: () => void) => void listeners.add(fn),
      removeEventListener: (_type: 'visibilitychange', fn: () => void) => void listeners.delete(fn),
      show(state: string) {
        this.visibilityState = state
        listeners.forEach((fn) => fn())
      },
    }
  }

  it('every 20 seconds while the tab is visible', () => {
    expect(BILL_POLL_MS).toBe(20_000)
    const refresh = vi.fn()
    startBillPoll(refresh, fakeDoc())
    vi.advanceTimersByTime(19_999)
    expect(refresh).toHaveBeenCalledTimes(0)
    vi.advanceTimersByTime(1)
    expect(refresh).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(40_000)
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it('not while the tab is hidden; at once when it comes back', () => {
    const refresh = vi.fn()
    const doc = fakeDoc()
    startBillPoll(refresh, doc)
    doc.show('hidden')
    vi.advanceTimersByTime(60_000)
    expect(refresh).toHaveBeenCalledTimes(0)
    doc.show('visible')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('stopped: no timer and no listener left', () => {
    const refresh = vi.fn()
    const doc = fakeDoc()
    const stop = startBillPoll(refresh, doc)
    stop()
    vi.advanceTimersByTime(60_000)
    doc.show('visible')
    expect(refresh).toHaveBeenCalledTimes(0)
    expect(doc.listeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
