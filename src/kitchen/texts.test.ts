// How long an order has waited, in words. The counting is clock.test.ts and
// late.test.ts: neither changes from 60 minutes on.
import { describe, expect, it } from 'vitest'
import { KITCHEN_TEXT, LONG_WAIT_MINUTES } from './texts'

describe('waiting', () => {
  it.each([
    [0, 'รอ 0 นาที'],
    [15, 'รอ 15 นาที'],
    [59, 'รอ 59 นาที'],
    [60, 'รอ 1 ชม.'],
    [61, 'รอ 1 ชม. 1 นาที'],
    [65, 'รอ 1 ชม. 5 นาที'],
    [119, 'รอ 1 ชม. 59 นาที'],
    [120, 'รอ 2 ชม.'],
    [754, 'รอ 12 ชม. 34 นาที'],
  ])('%i minutes: %s', (minutes, text) => {
    expect(KITCHEN_TEXT.waiting(minutes)).toBe(text)
  })

  it('is still red from 15 minutes', () => {
    expect(LONG_WAIT_MINUTES).toBe(15)
  })
})
