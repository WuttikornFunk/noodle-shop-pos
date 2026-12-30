import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BILL_INITIAL, nextBillState, type BillAnswer, type BillOutcome, type BillState } from './bill'
import { createBillRequests, startBillPoll } from './bill-poll'

// T7.7 part 3: the 20-second poll asks quietly (no
// "กำลังอัปเดต…", no "กำลังโหลด…"). "อัปเดต" and coming back to the tab behave
// as before.

const EMPTY: BillAnswer = { bill: null, receipt: null }
const PAID: BillAnswer = { bill: null, receipt: { token: 'a'.repeat(32), paidAt: '2026-12-07T07:32:00+00:00' } }
const ok = (answer: BillAnswer): BillOutcome => ({ kind: 'ok', answer })
const failed: BillOutcome = { kind: 'failed' }

/** The page's requests over the real reducer; each answer is given by hand. */
function page(start: BillState = BILL_INITIAL) {
  const seen: BillState[] = []
  let state = start
  const waiting: ((outcome: BillOutcome) => void)[] = []
  const requests = createBillRequests(
    () => new Promise<BillOutcome>((resolve) => waiting.push(resolve)),
    (event) => {
      state = nextBillState(state, event)
      seen.push(state)
    },
  )
  return {
    requests,
    seen,
    state: () => state,
    sent: () => waiting.length,
    async answer(i: number, outcome: BillOutcome) {
      waiting[i](outcome)
      await Promise.resolve()
    },
  }
}

const ready = (answer: BillAnswer, stale = false): BillState => ({
  phase: 'ready',
  answer,
  updatedAt: 1,
  stale,
  refreshing: false,
})

describe('the poll is quiet', () => {
  it('on a bill: nothing changes until the answer, then the answer replaces it', async () => {
    const p = page(ready(EMPTY))
    p.requests.poll()
    expect(p.sent()).toBe(1)
    expect(p.seen).toEqual([])
    await p.answer(0, ok(PAID))
    expect(p.state()).toMatchObject({ phase: 'ready', answer: PAID, stale: false, refreshing: false })
    expect(p.seen).toHaveLength(1)
  })

  it('a failed poll on a bill keeps it, marked stale; a good one clears that', async () => {
    const p = page(ready(EMPTY))
    p.requests.poll()
    await p.answer(0, failed)
    expect(p.state()).toMatchObject({ phase: 'ready', answer: EMPTY, updatedAt: 1, stale: true, refreshing: false })
    p.requests.poll()
    expect(p.state()).toMatchObject({ stale: true, refreshing: false })
    await p.answer(1, ok(EMPTY))
    expect(p.state()).toMatchObject({ stale: false })
  })

  it('after a failed load: stays "failed" (never "loading"), then shows the answer', async () => {
    const p = page({ phase: 'failed' })
    p.requests.poll()
    expect(p.state()).toEqual({ phase: 'failed' })
    await p.answer(0, failed)
    p.requests.poll()
    await p.answer(1, ok(EMPTY))
    expect(p.seen.map((s) => s.phase)).toEqual(['failed', 'ready'])
  })

  it('does not overtake a request still waiting for its answer', async () => {
    const p = page(ready(EMPTY))
    p.requests.refresh()
    p.requests.poll()
    expect(p.sent()).toBe(1)
    await p.answer(0, ok(PAID))
    expect(p.state()).toMatchObject({ answer: PAID, refreshing: false })
    p.requests.poll()
    expect(p.sent()).toBe(2)
  })
})

describe('"อัปเดต" and the first load, as before', () => {
  it('says it is refreshing', () => {
    const p = page(ready(EMPTY))
    p.requests.refresh()
    expect(p.state()).toMatchObject({ phase: 'ready', refreshing: true })
  })

  it('from "failed" shows "loading"', () => {
    const p = page({ phase: 'failed' })
    p.requests.refresh()
    expect(p.state()).toEqual({ phase: 'loading' })
  })

  it('an answer of an older request is dropped', async () => {
    const p = page(ready(EMPTY))
    p.requests.poll()
    p.requests.refresh()
    await p.answer(1, ok(PAID))
    await p.answer(0, failed)
    expect(p.state()).toMatchObject({ answer: PAID, stale: false })
  })

  it('after the page is left, no answer is used', async () => {
    const p = page(ready(EMPTY))
    p.requests.poll()
    p.requests.drop()
    await p.answer(0, ok(PAID))
    expect(p.seen).toEqual([])
  })
})

describe('startBillPoll with a quiet request', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('the timer asks quietly; coming back to the tab asks as before', () => {
    const refresh = vi.fn()
    const poll = vi.fn()
    let onChange = () => {}
    startBillPoll(
      refresh,
      {
        visibilityState: 'visible',
        addEventListener: (_type, fn) => void (onChange = fn),
        removeEventListener: () => {},
      },
      poll,
    )
    vi.advanceTimersByTime(40_000)
    expect(poll).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(0)
    onChange()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(poll).toHaveBeenCalledTimes(2)
  })
})
