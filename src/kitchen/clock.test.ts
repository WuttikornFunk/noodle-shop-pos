import { describe, expect, it } from 'vitest'
import { formatClock, serverOffset, waitMinutes } from './clock'

const MIN = 60_000

describe('serverOffset', () => {
  it('is server time minus the local time the answer arrived', () => {
    expect(serverOffset(1_000_000, 1_000_000)).toBe(0)
    // the phone's clock is 5 minutes slow
    expect(serverOffset(1_000_000 + 5 * MIN, 1_000_000)).toBe(5 * MIN)
    // the phone's clock is 3 minutes fast
    expect(serverOffset(1_000_000, 1_000_000 + 3 * MIN)).toBe(-3 * MIN)
  })
})

describe('waitMinutes', () => {
  const ordered = Date.parse('2026-11-22T07:18:00Z')

  it('counts whole minutes on the server clock', () => {
    const local = ordered + 12 * MIN + 59_000
    expect(waitMinutes(ordered, local, 0)).toBe(12)
  })

  it('uses the offset, not the phone clock directly', () => {
    // The phone is 10 minutes slow: by its own clock the order is 2 minutes
    // old, by the server's 12.
    const offset = 10 * MIN
    const localNow = ordered + 2 * MIN
    expect(waitMinutes(ordered, localNow, offset)).toBe(12)
    // The phone is 10 minutes fast.
    expect(waitMinutes(ordered, ordered + 22 * MIN, -10 * MIN)).toBe(12)
  })

  it('never shows a negative wait', () => {
    expect(waitMinutes(ordered, ordered - 5 * MIN, 0)).toBe(0)
  })

  it('advances as local time passes after the last answer', () => {
    const offset = serverOffset(ordered + 4 * MIN, 500_000)
    expect(waitMinutes(ordered, 500_000, offset)).toBe(4)
    expect(waitMinutes(ordered, 500_000 + 30_000, offset)).toBe(4)
    expect(waitMinutes(ordered, 500_000 + 60_000, offset)).toBe(5)
  })
})

describe('formatClock', () => {
  it('shows the Bangkok time as HH:MM, 24 hours', () => {
    expect(formatClock(Date.parse('2026-11-22T07:05:00Z'))).toBe('14:05')
    expect(formatClock(Date.parse('2026-11-22T17:30:00Z'))).toBe('00:30')
  })
})
