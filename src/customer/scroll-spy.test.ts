import { describe, expect, it } from 'vitest'
import { chipScrollLeft, shownActive } from './scroll-spy'

// Which category card is green, and where the row of cards scrolls to. The
// category being read comes from the pager (category-pager.test.ts).

describe('shownActive: no flicker while a tapped chip scrolls the page', () => {
  it('nothing tapped -> follows the scroll', () => {
    expect(shownActive(2, null)).toBe(2)
  })

  it('while the tapped scroll runs, the tapped category stays green even as others pass', () => {
    expect(shownActive(2, 5)).toBe(5)
    expect(shownActive(3, 5)).toBe(5)
    expect(shownActive(4, 5)).toBe(5)
  })
})

describe('chipScrollLeft: keep the active chip inside the bar (inline: nearest)', () => {
  const PAD = 16

  it('chip already fully visible -> no scroll (null)', () => {
    expect(chipScrollLeft({ scrollLeft: 0, width: 390 }, { left: 16, width: 120 }, PAD)).toBeNull()
  })

  it('chip cut off on the right -> scroll just enough to show it plus padding', () => {
    // chip spans 300..420 in the bar's content; visible window 0..390
    expect(chipScrollLeft({ scrollLeft: 0, width: 390 }, { left: 300, width: 120 }, PAD)).toBe(420 + PAD - 390)
  })

  it('chip cut off on the left -> scroll back to it minus padding', () => {
    expect(chipScrollLeft({ scrollLeft: 200, width: 390 }, { left: 150, width: 100 }, PAD)).toBe(150 - PAD)
  })

  it('never scrolls below 0', () => {
    expect(chipScrollLeft({ scrollLeft: 50, width: 390 }, { left: 8, width: 100 }, PAD)).toBe(0)
  })

  it('chip wider than the bar -> align its start', () => {
    expect(chipScrollLeft({ scrollLeft: 0, width: 100 }, { left: 300, width: 200 }, PAD)).toBe(300 - PAD)
  })
})
